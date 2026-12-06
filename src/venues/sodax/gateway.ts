// Thin seam over @sodax/sdk (v2.3.x). Everything the adapter needs from SODAX goes through this interface so it can be mocked, and so
// that nothing in this repo can submit an intent by accident: the default gateway reads quotes and status only; submission needs a
// wallet-bound gateway (a `walletProvider`, built only for mainnet with LIVE_TX=1 by `defaultSodaxGateway`, and LIVE_TX checked again in
// the adapter).
import type { IEvmWalletProvider } from "@sodax/sdk";
import type { Env } from "../../config/env.js";
import type { Logger } from "../../lib/log.js";
import type { IntentStatus } from "../../shared/ports.js";
import type { BuildTxRequest, TxRequest } from "../../shared/schemas.js";
import { VenueError } from "../common.js";
import { receiptSucceeded } from "./wallet.js";

/** SODAX spoke chain key for Hedera mainnet (ChainKeys.HEDERA_MAINNET). */
export const SODAX_HEDERA_CHAIN = "hedera";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
/**
 * Prefix of an intent id keyed on the source (spoke) transaction instead of the hub intent tx: used when the deposit landed but the relay
 * had not delivered it to the hub before `swap()` gave up. `status()` resolves it through `swaps.getDetailedStatus`.
 */
export const SPOKE_INTENT_PREFIX = "spoke:";
/** Default plain-swap deadline: seconds after the hub's latest block (the SDK default is 5 min; the Hedera relay leg needs headroom). */
export const DEFAULT_SWAP_DEADLINE_SECONDS = 15 * 60;

export interface SodaxSwapQuoteInput {
  srcChain: string;
  dstChain: string;
  /** Token address on the source spoke chain (zero address = native HBAR on Hedera). */
  srcToken: string;
  dstToken: string;
  /** Source token base units. */
  amount: bigint;
}

export interface SodaxGateway {
  /** Net output in destination-token base units (the SDK deducts partner fee before quoting; solver fee is 0.1%). */
  getSwapQuote(input: SodaxSwapQuoteInput): Promise<bigint>;
  /** Unsigned spoke-chain transaction for a step, when the gateway can produce one (SDK `raw: true` mode). Optional. */
  buildRawTx?(request: BuildTxRequest): Promise<TxRequest>;
  /** Submits an intent. Wallet-bound; the default gateway has none. Only ever called when LIVE_TX=1. */
  submit(request: BuildTxRequest): Promise<{ intentId: string }>;
  /** Intent status by the hub-chain (Sonic) intent transaction hash, or a `spoke:<chain>:<srcTxHash>` id. */
  status(intentId: string): Promise<IntentStatus>;
  /** Cancels an open intent (limit order). Wallet-bound like submit; only ever called when LIVE_TX=1. */
  cancel?(intentId: string): Promise<void>;
}

/** Marker params on a BuildTxRequest that make `submit` create a limit order (swap intent with deadline = 0) instead of a plain swap. */
export const LIMIT_ORDER_PARAM = "limitOrder";

/** SDK `CreateLimitOrderParams` (node_modules/@sodax/sdk: SwapService.createLimitOrder). `deadline` is always 0n: no expiry, cancelled by the owner. */
export interface SodaxLimitOrderParams {
  inputToken: string;
  outputToken: string;
  inputAmount: bigint;
  minOutputAmount: bigint;
  deadline: 0n;
  allowPartialFill: boolean;
  srcChainKey: string;
  dstChainKey: string;
  srcAddress: string;
  dstAddress: string;
  data: "0x";
}

/** SDK `CreateIntentParams` for a plain swap (SwapService.swap). */
export interface SodaxSwapIntentParams {
  inputToken: string;
  outputToken: string;
  inputAmount: bigint;
  minOutputAmount: bigint;
  /** Absolute unix seconds on the hub chain. */
  deadline: bigint;
  allowPartialFill: boolean;
  srcChainKey: string;
  dstChainKey: string;
  srcAddress: string;
  /** Recipient on the destination chain; may differ from srcAddress (third-party delivery is part of the SDK params). */
  dstAddress: string;
  data: "0x";
}

const str = (v: unknown, name: string, what: string): string => {
  if (typeof v !== "string" || v.length === 0) throw new VenueError("sodax", "bad_request", `${what} needs ${name}`);
  return v;
};

/**
 * Encodes a limit-order request: quote details carry the chains/tokens/amount in, `params.minOutputAmount` the floor that makes it a limit
 * (the solver fills only at that output or better).
 */
export function encodeLimitOrderIntent(request: BuildTxRequest): SodaxLimitOrderParams {
  const q = request.quote;
  const d = q?.details ?? {};
  const minOut = request.params?.minOutputAmount;
  if (!q) throw new VenueError("sodax", "bad_request", "limit order needs a quote");
  if (typeof minOut !== "string" || !/^\d+$/.test(minOut) || BigInt(minOut) <= 0n) throw new VenueError("sodax", "bad_request", "limit order needs a positive params.minOutputAmount");
  return {
    inputToken: str(d.srcToken, "quote.details.srcToken", "limit order"),
    outputToken: str(d.dstToken, "quote.details.dstToken", "limit order"),
    inputAmount: BigInt(q.amountIn),
    minOutputAmount: BigInt(minOut),
    deadline: 0n,
    allowPartialFill: request.params?.allowPartialFill === true,
    srcChainKey: str(d.srcChain, "quote.details.srcChain", "limit order"),
    dstChainKey: str(d.dstChain, "quote.details.dstChain", "limit order"),
    srcAddress: request.account,
    dstAddress: request.account,
    data: "0x",
  };
}

/**
 * Encodes a plain swap intent from the adapter's quote: amount in, `quote.minAmountOut` (slippage already applied) as the floor, tokens and
 * chains from the quote details. `params.dstAddress` sends the output to a third party (an EVM address when the destination is Hedera).
 */
export function encodeSwapIntent(request: BuildTxRequest, deadline: bigint): SodaxSwapIntentParams {
  const q = request.quote;
  if (!q) throw new VenueError("sodax", "bad_request", "swap intent needs a quote");
  const d = q.details ?? {};
  const minOut = BigInt(q.minAmountOut);
  if (BigInt(q.amountIn) <= 0n) throw new VenueError("sodax", "bad_request", "swap intent needs a positive amountIn");
  if (minOut <= 0n) throw new VenueError("sodax", "bad_request", "swap intent needs a positive quote.minAmountOut");
  const dstChainKey = str(d.dstChain, "quote.details.dstChain", "swap intent");
  const dst = request.params?.dstAddress;
  const dstAddress = typeof dst === "string" && dst.length > 0 ? dst : request.account;
  if (dstChainKey === SODAX_HEDERA_CHAIN && !/^0x[0-9a-fA-F]{40}$/.test(dstAddress)) {
    throw new VenueError("sodax", "bad_request", `params.dstAddress must be an EVM address on Hedera, got ${dstAddress}`);
  }
  return {
    inputToken: str(d.srcToken, "quote.details.srcToken", "swap intent"),
    outputToken: str(d.dstToken, "quote.details.dstToken", "swap intent"),
    inputAmount: BigInt(q.amountIn),
    minOutputAmount: minOut,
    deadline,
    allowPartialFill: request.params?.allowPartialFill === true,
    srcChainKey: str(d.srcChain, "quote.details.srcChain", "swap intent"),
    dstChainKey,
    srcAddress: request.account,
    dstAddress,
    data: "0x",
  };
}

interface SdkResultOk<T> {
  ok: true;
  value: T;
}
interface SdkResultErr {
  ok: false;
  error: unknown;
}
type SdkResult<T> = SdkResultOk<T> | SdkResultErr;

/** The wallet the SDK signs with: an EVM wallet provider (Hedera is an EVM spoke to SODAX). See ./wallet.ts. */
export type SodaxWallet = IEvmWalletProvider;

/** SDK `SwapResponse` (swap / createLimitOrder): `intentDeliveryInfo.dstTxHash` is the hub intent tx that `getStatus` keys on. */
export interface SodaxSwapResponse {
  solverExecutionResponse?: { intent_hash?: string };
  intentDeliveryInfo?: { srcTxHash?: string; dstTxHash?: string };
}

/** SDK `DetailedSwapStatus` (SwapService.getDetailedStatus). */
export type SodaxDetailedStatus =
  | { source: "backend"; data: { status: string; failureReason?: string; userMessage?: string; result?: { dstIntentTxHash?: string; fillTxHash?: string } } }
  | { source: "solver"; dstTxHash: string; data: { status: number; fill_tx_hash?: string } };

type IntentParams = SodaxSwapIntentParams | SodaxLimitOrderParams;

/** The slice of `new Sodax()` used here (see node_modules/@sodax/sdk/dist/index.d.ts: SwapService). */
export interface SodaxSdkLike {
  swaps: {
    /** Relay API (`SwapService.relayerApiEndpoint`); used to confirm a fill was delivered to the destination chain. */
    relayerApiEndpoint?: string;
    getQuote(payload: {
      token_src: string;
      token_src_blockchain_id: string;
      token_dst: string;
      token_dst_blockchain_id: string;
      amount: bigint;
      quote_type: "exact_input";
    }): Promise<SdkResult<{ quoted_amount: bigint | string }>>;
    getStatus(request: { intent_tx_hash: string }): Promise<SdkResult<{ status: number; fill_tx_hash?: string }>>;
    /** Full swap lifecycle: create the intent on the spoke (the deposit), relay it to the hub, notify the solver. */
    swap?(action: { params: SodaxSwapIntentParams; walletProvider: SodaxWallet; timeout?: number }): Promise<SdkResult<SodaxSwapResponse>>;
    /** Full limit-order lifecycle (create intent, relay, notify solver); `deadline` is forced to 0n by the SDK. */
    createLimitOrder?(action: { params: SodaxLimitOrderParams; walletProvider: SodaxWallet; timeout?: number }): Promise<SdkResult<SodaxSwapResponse>>;
    /** ERC-20/HTS allowance of the spoke asset manager for the input token (native input needs none). */
    isAllowanceValid?(action: { params: IntentParams; walletProvider?: SodaxWallet }): Promise<SdkResult<boolean>>;
    /** Approves the spoke asset manager; returns the (last) approval tx hash. */
    approve?(action: { params: IntentParams; walletProvider: SodaxWallet; raw: false }): Promise<SdkResult<string>>;
    /** Absolute deadline = hub latest block time + offset seconds. */
    getSwapDeadline?(offsetSeconds?: bigint): Promise<SdkResult<bigint>>;
    /** Status from the source (spoke) tx: backend submit-tx record, else the solver via the relayed hub tx. */
    getDetailedStatus?(key: { srcChainKey: string; srcTxHash: string }): Promise<SdkResult<SodaxDetailedStatus>>;
    /** The Intent struct from its hub creation tx. */
    getIntent?(hubTxHash: string): Promise<SdkResult<unknown>>;
    /** Cancels on the source spoke and waits for the cancel to land on the hub. */
    cancelIntent?(action: { params: { srcChainKey: string; intent: unknown }; walletProvider: SodaxWallet; timeout?: number }): Promise<SdkResult<{ srcChainTxHash: string; dstChainTxHash: string }>>;
  };
}

/** SolverIntentStatusCode: NOT_FOUND -1, NOT_STARTED_YET 1, STARTED_NOT_FINISHED 2, SOLVED 3, FAILED 4. */
export function mapSolverStatus(code: number, fillTxHash?: string): IntentStatus {
  switch (code) {
    case 3:
      return { state: "settled", ...(fillTxHash ? { txHashes: [fillTxHash] } : {}) };
    case 4:
      return { state: "failed", detail: "solver reported FAILED" };
    case -1:
      return { state: "pending", detail: "intent not found by the solver yet" };
    default:
      return { state: "pending" };
  }
}

/** Collapses a detailed (spoke-keyed) status the way the SDK's `summarizeSwapStatus` does. */
export function mapDetailedStatus(status: SodaxDetailedStatus): IntentStatus {
  if (status.source === "solver") return mapSolverStatus(status.data.status, status.data.fill_tx_hash);
  const { status: s, result } = status.data;
  if (s === "solved") return { state: "settled", ...(result?.fillTxHash ? { txHashes: [result.fillTxHash] } : {}), ...(result?.dstIntentTxHash ? { detail: `hub ${result.dstIntentTxHash}` } : {}) };
  if (s === "failed") return { state: "failed", detail: status.data.userMessage ?? status.data.failureReason ?? "backend reported failed" };
  return { state: "pending", detail: `backend ${s}` };
}

function hubTxHashOf(status: SodaxDetailedStatus): string | undefined {
  return status.source === "solver" ? status.dstTxHash : status.data.result?.dstIntentTxHash;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null) {
    const e = error as { message?: unknown; code?: unknown };
    return `${typeof e.code === "number" || typeof e.code === "string" ? `[${String(e.code)}] ` : ""}${typeof e.message === "string" ? e.message : JSON.stringify(error, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))}`;
  }
  return String(error);
}

/** `context` of a SodaxError: the spoke/hub hashes reached before the failure, and the solver's own code. */
function errorContext(error: unknown): { code?: string; srcTxHash?: string; dstTxHash?: string; solverCode?: unknown } {
  if (typeof error !== "object" || error === null) return {};
  const e = error as { code?: unknown; context?: Record<string, unknown> };
  const c = e.context ?? {};
  return {
    ...(typeof e.code === "string" ? { code: e.code } : {}),
    ...(typeof c.srcTxHash === "string" ? { srcTxHash: c.srcTxHash } : {}),
    ...(typeof c.dstTxHash === "string" ? { dstTxHash: c.dstTxHash } : {}),
    ...(c.solverCode !== undefined ? { solverCode: c.solverCode } : {}),
  };
}

/** Relay-stage failures after the deposit landed: the backend keeps relaying, so the intent is tracked by its spoke tx instead of failed. */
const RELAY_PENDING_CODES = new Set(["RELAY_TIMEOUT", "RELAY_FAILED", "TX_SUBMIT_FAILED"]);

export interface SdkSodaxGatewayOptions {
  sdk?: SodaxSdkLike;
  submit?: SodaxGateway["submit"];
  buildRawTx?: SodaxGateway["buildRawTx"];
  /** Wallet the SDK signs with (built by `defaultSodaxGateway` for mainnet + LIVE_TX=1; absent by default, so nothing can be submitted). */
  walletProvider?: SodaxWallet;
  cancel?: SodaxGateway["cancel"];
  /** Per-attempt budget handed to `swap()` / `createLimitOrder()` / `cancelIntent()` (SDK default when unset). */
  timeoutMs?: number;
  /** Plain-swap deadline offset in seconds (default 15 min). */
  deadlineSeconds?: number;
  /**
   * Is the Hedera recipient associated with the output HTS token? (undefined = unknown). When set, a Hedera-bound intent whose recipient is
   * not associated is refused before the deposit: SODAX's delivery transaction on Hedera runs out of gas on auto-association
   * (INSUFFICIENT_GAS inside the asset manager's transfer, observed live), so the output would sit in the relay.
   */
  isAssociated?: (account: string, tokenAddress: string) => Promise<boolean | undefined>;
  /** Fetch for the relay API (delivery check in `status`). */
  fetchImpl?: typeof fetch;
  logger?: Logger;
}

/** Gateway over an SDK instance. `sdk` is created lazily with `@sodax/sdk` (dynamic import keeps module load free of its native bindings). */
export function createSdkSodaxGateway(env: Env, options: SdkSodaxGatewayOptions = {}): SodaxGateway {
  let sdk = options.sdk;
  const getSdk = async (): Promise<SodaxSdkLike> => {
    if (sdk) return sdk;
    const mod = await import("@sodax/sdk");
    sdk = new mod.Sodax(env.SODAX_API_KEY ? { apiKey: env.SODAX_API_KEY } : undefined) as unknown as SodaxSdkLike;
    return sdk;
  };
  const timeout = options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {};
  const noWallet = (what: string) => new VenueError("sodax", "no_wallet", `${what} needs a wallet-bound gateway (mainnet, LIVE_TX=1, HEDERA_MAINNET_OPERATOR_KEY)`);

  /** The wallet must be the account the step sends from: a vault or another account cannot be signed for here. */
  async function walletFor(request: BuildTxRequest, what: string): Promise<SodaxWallet> {
    const wallet = options.walletProvider;
    if (!wallet) throw noWallet(what);
    const address = await wallet.getWalletAddress();
    if (address.toLowerCase() !== request.account.toLowerCase()) {
      throw new VenueError("sodax", "account_mismatch", `${what} is from ${request.account}, but the SODAX wallet signs for ${address}`);
    }
    return wallet;
  }

  /** Hedera-bound HTS output: the recipient must already be associated (see `isAssociated`). */
  async function ensureRecipientAssociated(params: IntentParams): Promise<void> {
    if (!options.isAssociated || params.dstChainKey !== SODAX_HEDERA_CHAIN || params.outputToken.toLowerCase() === ZERO_ADDRESS) return;
    const associated = await options.isAssociated(params.dstAddress, params.outputToken);
    if (associated === true) return;
    throw new VenueError(
      "sodax",
      associated === false ? "not_associated" : "association_unknown",
      `${params.dstAddress} ${associated === false ? "is not associated with" : "could not be checked for an association with"} ${params.outputToken}: associate the token first (SODAX's Hedera delivery cannot afford the auto-association gas)`,
    );
  }

  /**
   * SOLVED means filled on the hub; the output still has to be relayed to the destination spoke. Settled only once every relay packet of
   * the fill tx is executed (observed live: a Hedera delivery stuck in `executing` for minutes after SOLVED).
   */
  async function withDelivery(s: SodaxSdkLike, st: IntentStatus): Promise<IntentStatus> {
    const fill = st.txHashes?.[0];
    const endpoint = s.swaps.relayerApiEndpoint;
    if (st.state !== "settled" || !fill || !endpoint) return st;
    let packets: RelayPacket[];
    try {
      packets = await relayPackets(options.fetchImpl ?? fetch, endpoint, fill);
    } catch (error) {
      return { ...st, detail: `filled on the hub; delivery not verified (${describeError(error)})` };
    }
    if (packets.length === 0) return { state: "pending", detail: `filled on the hub (${fill}); delivery not relayed yet` };
    const open = packets.filter((p) => p.status !== "executed");
    if (open.length > 0) {
      return { state: "pending", detail: `filled on the hub (${fill}); delivery ${open.map((p) => `conn_sn ${p.conn_sn} to chain ${p.dst_chain_id} ${p.status}`).join(", ")}` };
    }
    return { state: "settled", txHashes: [fill, ...packets.flatMap((p) => (p.dst_tx_hash ? [p.dst_tx_hash] : []))] };
  }

  /** HTS/ERC-20 input: approve the spoke asset manager when the allowance is short and wait for it; native HBAR needs nothing. */
  async function ensureAllowance(s: SodaxSdkLike, params: IntentParams, wallet: SodaxWallet): Promise<void> {
    if (params.inputToken.toLowerCase() === ZERO_ADDRESS) return;
    if (!s.swaps.isAllowanceValid) throw new VenueError("sodax", "unsupported", "installed @sodax/sdk has no isAllowanceValid");
    const valid = await s.swaps.isAllowanceValid({ params, walletProvider: wallet });
    if (!valid.ok) throw new VenueError("sodax", "allowance_check_failed", describeError(valid.error));
    if (valid.value) return;
    if (!s.swaps.approve) throw new VenueError("sodax", "unsupported", "installed @sodax/sdk has no approve");
    const approved = await s.swaps.approve({ params, walletProvider: wallet, raw: false });
    if (!approved.ok) throw new VenueError("sodax", "approve_failed", describeError(approved.error));
    const receipt = await wallet.waitForTransactionReceipt(approved.value as `0x${string}`);
    if (!receiptSucceeded(receipt)) throw new VenueError("sodax", "approve_failed", `approval ${approved.value} reverted`);
    options.logger?.info("sodax approval confirmed", { token: params.inputToken, tx: approved.value });
  }

  /** Id `status()` keys on: the hub intent tx (relay packet dst_tx_hash), else the spoke tx (resolved through getDetailedStatus). */
  function intentIdOf(res: SodaxSwapResponse, srcChainKey: string): string | undefined {
    const info = res.intentDeliveryInfo;
    if (info?.dstTxHash) return info.dstTxHash;
    if (info?.srcTxHash) return `${SPOKE_INTENT_PREFIX}${srcChainKey}:${info.srcTxHash}`;
    // Last resort only: the solver's intent hash is not what getStatus expects, but it identifies the intent for a human.
    return res.solverExecutionResponse?.intent_hash;
  }

  function settle(res: SdkResult<SodaxSwapResponse>, srcChainKey: string, what: string): { intentId: string } {
    if (res.ok) {
      const id = intentIdOf(res.value, srcChainKey);
      if (!id) throw new VenueError("sodax", `${what}_failed`, "SDK returned no intent hash");
      options.logger?.info(`sodax ${what} submitted`, { intentId: id, srcTxHash: res.value.intentDeliveryInfo?.srcTxHash, intentHash: res.value.solverExecutionResponse?.intent_hash });
      return { intentId: id };
    }
    const ctx = errorContext(res.error);
    // The deposit is on chain and only the relay is late: keep tracking it (the backend keeps relaying) instead of reporting a failure.
    if (ctx.code && RELAY_PENDING_CODES.has(ctx.code) && ctx.srcTxHash) {
      const id = ctx.dstTxHash ?? `${SPOKE_INTENT_PREFIX}${srcChainKey}:${ctx.srcTxHash}`;
      options.logger?.warn(`sodax ${what}: relay not confirmed yet, tracking the spoke tx`, { intentId: id, code: ctx.code });
      return { intentId: id };
    }
    const where = [ctx.srcTxHash ? `spoke tx ${ctx.srcTxHash}` : "", ctx.dstTxHash ? `hub tx ${ctx.dstTxHash}` : "", ctx.solverCode !== undefined ? `solver code ${String(ctx.solverCode)}` : ""]
      .filter(Boolean)
      .join(", ");
    // A deposit that landed but was refused by the solver stays locked in the intent until it is cancelled (refund): say where it is.
    throw new VenueError("sodax", ctx.srcTxHash ? `${what}_unfilled` : `${what}_failed`, `${describeError(res.error)}${where ? ` (${where})` : ""}`);
  }

  function parseSpokeId(intentId: string): { srcChainKey: string; srcTxHash: string } | undefined {
    const [srcChainKey, srcTxHash] = intentId.slice(SPOKE_INTENT_PREFIX.length).split(":");
    return srcChainKey && srcTxHash ? { srcChainKey, srcTxHash } : undefined;
  }

  async function resolveHubTx(s: SodaxSdkLike, intentId: string): Promise<string> {
    if (!intentId.startsWith(SPOKE_INTENT_PREFIX)) return intentId;
    const key = parseSpokeId(intentId);
    if (!key || !s.swaps.getDetailedStatus) throw new VenueError("sodax", "bad_intent_id", `cannot resolve ${intentId}`);
    const res = await s.swaps.getDetailedStatus(key);
    const hub = res.ok ? hubTxHashOf(res.value) : undefined;
    if (!hub) throw new VenueError("sodax", "not_relayed", `${intentId} has not reached the hub yet${res.ok ? "" : `: ${describeError(res.error)}`}`);
    return hub;
  }

  return {
    async getSwapQuote(input) {
      const s = await getSdk();
      const res = await s.swaps.getQuote({
        token_src: input.srcToken,
        token_src_blockchain_id: input.srcChain,
        token_dst: input.dstToken,
        token_dst_blockchain_id: input.dstChain,
        amount: input.amount,
        quote_type: "exact_input",
      });
      if (!res.ok) throw new VenueError("sodax", "quote_failed", describeError(res.error));
      return BigInt(res.value.quoted_amount);
    },
    ...(options.buildRawTx ? { buildRawTx: options.buildRawTx } : {}),
    async submit(request) {
      if (request.params?.[LIMIT_ORDER_PARAM] === true) {
        const params = encodeLimitOrderIntent(request);
        const wallet = await walletFor(request, "submitting a limit order");
        const s = await getSdk();
        if (!s.swaps.createLimitOrder) throw new VenueError("sodax", "unsupported", "installed @sodax/sdk has no createLimitOrder");
        await ensureRecipientAssociated(params);
        await ensureAllowance(s, params, wallet);
        return settle(await s.swaps.createLimitOrder({ params, walletProvider: wallet, ...timeout }), params.srcChainKey, "limit_order");
      }
      if (options.submit) return options.submit(request);
      if (!options.walletProvider) throw noWallet("submitting an intent");
      if (request.action !== "swap") throw new VenueError("sodax", "unsupported", `the wallet-bound gateway submits swap intents only, not ${request.action}`);
      const wallet = await walletFor(request, "submitting a swap intent");
      const s = await getSdk();
      if (!s.swaps.swap) throw new VenueError("sodax", "unsupported", "installed @sodax/sdk has no swap");
      const offset = BigInt(options.deadlineSeconds ?? DEFAULT_SWAP_DEADLINE_SECONDS);
      let deadline: bigint;
      if (s.swaps.getSwapDeadline) {
        const d = await s.swaps.getSwapDeadline(offset);
        if (!d.ok) throw new VenueError("sodax", "deadline_failed", describeError(d.error));
        deadline = d.value;
      } else {
        deadline = BigInt(Math.floor(Date.now() / 1000)) + offset;
      }
      const params = encodeSwapIntent(request, deadline);
      await ensureRecipientAssociated(params);
      await ensureAllowance(s, params, wallet);
      return settle(await s.swaps.swap({ params, walletProvider: wallet, ...timeout }), params.srcChainKey, "swap");
    },
    async cancel(intentId) {
      if (options.cancel) return options.cancel(intentId);
      const wallet = options.walletProvider;
      if (!wallet) throw noWallet("cancelling an intent");
      const s = await getSdk();
      if (!s.swaps.getIntent || !s.swaps.cancelIntent) throw new VenueError("sodax", "unsupported", "installed @sodax/sdk has no getIntent/cancelIntent");
      const hub = await resolveHubTx(s, intentId);
      const intent = await s.swaps.getIntent(hub);
      if (!intent.ok) throw new VenueError("sodax", "cancel_failed", `intent ${hub} not readable: ${describeError(intent.error)}`);
      const res = await s.swaps.cancelIntent({ params: { srcChainKey: SODAX_HEDERA_CHAIN, intent: intent.value }, walletProvider: wallet, ...timeout });
      if (!res.ok) throw new VenueError("sodax", "cancel_failed", describeError(res.error));
      options.logger?.info("sodax intent cancelled", { intentId, srcTx: res.value.srcChainTxHash, hubTx: res.value.dstChainTxHash });
    },
    async status(intentId) {
      const s = await getSdk();
      if (intentId.startsWith(SPOKE_INTENT_PREFIX)) {
        const key = parseSpokeId(intentId);
        if (!key) return { state: "failed", detail: `malformed intent id ${intentId}` };
        if (!s.swaps.getDetailedStatus) return { state: "pending", detail: "installed @sodax/sdk has no getDetailedStatus" };
        const res = await s.swaps.getDetailedStatus(key);
        if (!res.ok) return { state: "pending", detail: describeError(res.error) };
        return withDelivery(s, mapDetailedStatus(res.value));
      }
      const res = await s.swaps.getStatus({ intent_tx_hash: intentId });
      if (!res.ok) return { state: "pending", detail: describeError(res.error) };
      return withDelivery(s, mapSolverStatus(res.value.status, res.value.fill_tx_hash));
    },
  };
}
/** One relay packet (relay API `get_transaction_packets`). */
export interface RelayPacket {
  status: string;
  conn_sn: number;
  dst_chain_id: number;
  dst_tx_hash?: string;
}

/** SODAX hub (Sonic) chain id on the relay. */
export const SODAX_HUB_RELAY_CHAIN_ID = "146";

/** Relay packets emitted by a hub transaction (e.g. the solver's fill): one per cross-chain delivery. */
export async function relayPackets(fetchImpl: typeof fetch, endpoint: string, hubTxHash: string): Promise<RelayPacket[]> {
  const res = await fetchImpl(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "get_transaction_packets", params: { chain_id: SODAX_HUB_RELAY_CHAIN_ID, tx_hash: hubTxHash } }),
  });
  if (!res.ok) throw new Error(`relay HTTP ${res.status}`);
  const body = (await res.json()) as { success?: boolean; data?: RelayPacket[]; message?: string };
  if (body.success === false) throw new Error(body.message ?? "relay error");
  return Array.isArray(body.data) ? body.data : [];
}
