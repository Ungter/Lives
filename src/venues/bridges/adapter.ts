// Generic part of every bridge adapter: request parsing, route checks, Quote assembly, buildTx / buildRemoteTx dispatch, bridge-in intents and
// tracking. The protocol files (layerzero.ts, ccip.ts, axelar.ts) supply only the protocol-specific fee reads and calldata.
import { createPublicClient, encodeFunctionData, getAddress, http, isAddress, pad, type Address as EvmAddress, type Hex, type Hex as ViemHex } from "viem";
import type { IntentStatus } from "../../shared/ports.js";
import {
  BuildTxRequestSchema,
  ExitRouteSchema,
  QuoteSchema,
  TxRequestSchema,
  type BuildTxRequest,
  type ExitRoute,
  type Network,
  type Quote,
  type QuoteRequest,
  type TxRequest,
} from "../../shared/schemas.js";
import { QUOTE_TTL_MS, NoRouteError, VenueError, VenueRevertError, VenueUnavailableError, clockOf, createEvmReader, paramString } from "../common.js";
import type { EvmReader, VenueDeps } from "../types.js";
import { erc20ApproveAbi } from "./abi.js";
import { chainsFor, findChain, HEDERA_CHAIN_KEY } from "./chains.js";
import { trackerFor } from "./status.js";
import { findBridgeToken, bridgeTokens } from "./tokens.js";
import {
  BridgeSignerRequiredError,
  type BridgeAdapter,
  type BridgeChain,
  type BridgeFeeQuote,
  type BridgeFeeRequest,
  type BridgeProtocol,
  type BridgeRef,
  type BridgeStatus,
  type BridgeToken,
  type RemoteReader,
  type RemoteTx,
} from "./types.js";

export const TINYBAR_PER_WEI_DIVISOR = 10_000_000_000n;
export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as EvmAddress;
/** Fee estimation is recipient-independent; this dead address stands in when only a quote is wanted. */
export const QUOTE_PLACEHOLDER_RECIPIENT = "0x000000000000000000000000000000000000dEaD" as EvmAddress;

/** Wei-style 18-dp amount (JSON-RPC, remote chains, Axelarscan) to Hedera tinybars, rounded up so the fee is never short. */
export function weiToTinybar(wei: bigint): bigint {
  return (wei + TINYBAR_PER_WEI_DIVISOR - 1n) / TINYBAR_PER_WEI_DIVISOR;
}

export function toBytes32(address: string): ViemHex {
  return pad(getAddress(address).toLowerCase() as ViemHex, { size: 32 });
}

export function evmRecipient(value: string | undefined, fallback: string, protocol: BridgeProtocol): EvmAddress {
  const v = value ?? fallback;
  if (!isAddress(v, { strict: false })) throw new VenueError(protocol, "bad_recipient", `recipient ${v} is not an EVM address (only EVM destinations are supported)`);
  return getAddress(v) as EvmAddress;
}

/** Heuristic delivery times, seconds. Sources: protocol docs (finality waits) and the typical lane behaviour; live status tracking is authoritative. */
export function estimatedSeconds(protocol: BridgeProtocol, direction: "out" | "in", chainKey: string): number {
  if (protocol === "layerzero") return direction === "out" ? 300 : chainKey === "ethereum" ? 1_200 : 300;
  if (protocol === "ccip") return chainKey === "ethereum" ? 1_200 : 600;
  return direction === "out" ? 300 : chainKey === "ethereum" ? 1_080 : 300;
}

export interface ProtocolCtx {
  deps: VenueDeps;
  /** eth_call on Hedera for `network`. */
  read(network: Network): EvmReader;
  /** eth_call on a remote chain (bridge-in quotes). */
  remote: RemoteReader;
  fetchImpl: typeof fetch | undefined;
}

export interface OutInput {
  network: Network;
  token: BridgeToken;
  dst: BridgeChain;
  amount: bigint;
  /** Recipient on the destination chain. */
  recipient: EvmAddress;
  /** Our Hedera account (refunds, sender). */
  account: EvmAddress;
  /** `details` of the quote this transaction is built from. */
  details: Record<string, string | number | boolean>;
}

export interface InInput {
  network: Network;
  token: BridgeToken;
  src: BridgeChain;
  amount: bigint;
  /** Our account on Hedera that receives the funds. */
  recipient: EvmAddress;
  /** The funding wallet on the source chain. */
  sender: EvmAddress;
  details: Record<string, string | number | boolean>;
}

export interface ProtocolImpl {
  protocol: BridgeProtocol;
  supportsChain(chain: BridgeChain): boolean;
  quoteOut(ctx: ProtocolCtx, req: BridgeFeeRequest, token: BridgeToken, dst: BridgeChain): Promise<BridgeFeeQuote>;
  quoteIn?(ctx: ProtocolCtx, req: BridgeFeeRequest, token: BridgeToken, src: BridgeChain): Promise<BridgeFeeQuote>;
  encodeOut(input: OutInput): TxRequest;
  approval?(quote: BridgeFeeQuote): TxRequest | undefined;
  remoteTx?(ctx: ProtocolCtx, input: InInput): Promise<RemoteTx>;
}

const ACTIONS = ["bridge", "bridgeOut", "bridgeIn", "quote"] as const;

/** Public RPC client for a remote chain (read-only). */
export function createRemoteReader(): RemoteReader {
  const clients = new Map<number, ReturnType<typeof createPublicClient>>();
  return async (chain, to, data) => {
    if (!chain.rpcUrl) throw new VenueError("layerzero", "no_rpc", `no public RPC configured for ${chain.key}; pass BridgeOptions.remoteRead`);
    let client = clients.get(chain.evmChainId);
    if (!client) {
      client = createPublicClient({ transport: http(chain.rpcUrl, { timeout: 20_000, retryCount: 2 }) });
      clients.set(chain.evmChainId, client);
    }
    try {
      const res = await client.call({ to, data });
      if (!res.data || res.data === "0x") throw new VenueRevertError("empty result");
      return res.data as Hex;
    } catch (error) {
      if (error instanceof VenueRevertError) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      if (/revert/i.test(msg)) throw new VenueRevertError(msg.slice(0, 300));
      throw error;
    }
  };
}

export function approvalTx(token: BridgeToken, spender: EvmAddress, amount: bigint): TxRequest {
  return TxRequestSchema.parse({ target: token.address, calldata: encodeFunctionData({ abi: erc20ApproveAbi, functionName: "approve", args: [spender, amount] }), value: "0" });
}

function detailsOf(quote: Quote | undefined): Record<string, string | number | boolean> {
  const d = quote?.details ?? {};
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(d)) if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[k] = v;
  return out;
}

export function createBridgeAdapter(impl: ProtocolImpl, deps: VenueDeps): BridgeAdapter {
  const id = impl.protocol;
  const clock = clockOf(deps);
  const readers = new Map<Network, EvmReader>();
  const remoteRead = deps.bridges?.remoteRead ?? createRemoteReader();
  const ctx: ProtocolCtx = {
    deps,
    read: (network) => {
      let r = readers.get(network);
      if (!r) {
        r = createEvmReader(network, deps);
        readers.set(network, r);
      }
      return r;
    },
    remote: remoteRead,
    fetchImpl: deps.bridges?.fetchImpl ?? deps.fetchImpl,
  };
  const networks: Network[] = ["testnet", "mainnet"];

  function resolve(request: BridgeFeeRequest): { token: BridgeToken; chain: BridgeChain } {
    const token = findBridgeToken(request.network, id, request.asset);
    if (!token) throw new NoRouteError(id, request.asset, "any chain", `${request.asset} is not bridgeable with ${id} on ${request.network} (known: ${bridgeTokens(request.network, id).map((t) => t.symbol).join(", ") || "none"})`);
    const key = request.direction === "out" ? request.dstChain : request.srcChain;
    if (!key) throw new VenueError(id, "bad_request", `${request.direction === "out" ? "dstChain" : "srcChain"} is required`);
    const chain = findChain(request.network, key);
    if (!chain || !impl.supportsChain(chain)) throw new NoRouteError(id, request.asset, key, `${key} is not reachable with ${id} on ${request.network} (reachable: ${chainsFor(request.network).filter((c) => impl.supportsChain(c) && token.remotes.includes(c.key)).map((c) => c.key).join(", ")})`);
    if (!token.remotes.includes(chain.key)) throw new NoRouteError(id, request.asset, key, `no ${id} lane for ${token.symbol} between ${HEDERA_CHAIN_KEY} and ${chain.key}`);
    if (request.amount <= 0n) throw new VenueError(id, "bad_request", "amount must be positive");
    return { token, chain };
  }

  async function quoteFee(request: BridgeFeeRequest): Promise<BridgeFeeQuote> {
    const { token, chain } = resolve(request);
    try {
      if (request.direction === "out") return await impl.quoteOut(ctx, request, token, chain);
      if (!impl.quoteIn) throw new VenueError(id, "unsupported_direction", `bridge-in with ${id} is not supported (its source-chain router and token directory are not in the registry)`);
      return await impl.quoteIn(ctx, request, token, chain);
    } catch (error) {
      if (error instanceof VenueRevertError) throw new NoRouteError(id, request.asset, chain.key, `lane not available on-chain: ${error.detail.slice(0, 160)}`);
      throw error;
    }
  }

  function toQuote(fq: BridgeFeeQuote, action: string): Quote {
    return QuoteSchema.parse({
      venue: id,
      action,
      assetIn: fq.token.symbol,
      assetOut: fq.token.symbol,
      amountIn: fq.amountIn.toString(),
      amountOut: fq.amountOut.toString(),
      // Lock/mint bridges deliver 1:1; `amountOut` already nets the OFT dust removal / any token fee, so the minimum is the quoted output.
      minAmountOut: fq.amountOut.toString(),
      priceImpactBps: 0,
      route: [fq.token.symbol],
      expiresAt: clock.now() + QUOTE_TTL_MS,
      details: {
        ...fq.details,
        protocol: id,
        direction: fq.direction,
        srcChain: fq.srcChain,
        dstChain: fq.dstChain,
        feeToken: fq.fee.token,
        feeAmount: fq.fee.amount,
        nativeValue: fq.fee.nativeValue,
        feeSource: fq.fee.source,
        estimatedSeconds: fq.estimatedSeconds,
        ...(fq.spender ? { spender: fq.spender } : {}),
      },
    });
  }

  function feeRequestFromQuote(network: Network, quote: Quote, params: BuildTxRequest["params"], direction: "out" | "in"): BridgeFeeRequest {
    const d = quote.details ?? {};
    const dstChain = typeof d.dstChain === "string" ? d.dstChain : paramString(params, "dstChain");
    const srcChain = typeof d.srcChain === "string" ? d.srcChain : paramString(params, "srcChain");
    return {
      network,
      direction,
      asset: quote.assetIn,
      amount: BigInt(quote.amountIn),
      ...(direction === "out" && dstChain ? { dstChain } : {}),
      ...(direction === "in" && srcChain ? { srcChain } : {}),
    };
  }

  /** The quote a transaction is built from: the caller's, or a fresh one from `params` (asset, amount, dstChain). */
  async function quoteFor(req: BuildTxRequest, direction: "out" | "in"): Promise<{ quote: Quote; fq: BridgeFeeQuote | undefined; token: BridgeToken; chain: BridgeChain }> {
    let quote = req.quote;
    let fq: BridgeFeeQuote | undefined;
    if (!quote) {
      const asset = paramString(req.params, "asset");
      const amount = paramString(req.params, "amount");
      if (!asset || !amount || !/^\d+$/.test(amount)) throw new VenueError(id, "bad_request", "build needs a quote or params {asset, amount, dstChain|srcChain}");
      const dstChain = paramString(req.params, "dstChain");
      const srcChain = paramString(req.params, "srcChain");
      fq = await quoteFee({ network: req.network, direction, asset, amount: BigInt(amount), ...(dstChain ? { dstChain } : {}), ...(srcChain ? { srcChain } : {}) });
      quote = toQuote(fq, direction === "out" ? "bridge" : "bridgeIn");
    }
    if (quote.venue !== id) throw new VenueError(id, "bad_request", `quote belongs to ${quote.venue}`);
    const fr = feeRequestFromQuote(req.network, quote, req.params, direction);
    const { token, chain } = resolve(fr);
    return { quote, fq, token, chain };
  }

  const adapter: BridgeAdapter = {
    id,
    protocol: id,
    networks,
    // Only the protocols with a source-chain implementation offer bridge-in (CCIP: out only).
    actions: impl.quoteIn ? ACTIONS : ACTIONS.filter((a) => a !== "bridgeIn"),
    executionKind: "evm",

    tokens: (network) => bridgeTokens(network, id),
    quoteFee,

    async quote(request: QuoteRequest): Promise<Quote> {
      if (!ACTIONS.includes(request.action as (typeof ACTIONS)[number])) throw new VenueError(id, "unsupported_action", `action ${request.action} cannot be quoted (${ACTIONS.join(" | ")})`);
      const direction = request.action === "bridgeIn" ? "in" : "out";
      const feeToken = paramString(request.params, "feeToken");
      if (feeToken !== undefined && feeToken !== "HBAR" && feeToken !== "WHBAR" && feeToken !== "LINK") throw new VenueError(id, "bad_request", "feeToken must be HBAR, WHBAR or LINK");
      const dstChain = paramString(request.params, "dstChain");
      const srcChain = paramString(request.params, "srcChain");
      const fq = await quoteFee({
        network: request.network,
        direction,
        asset: request.assetIn,
        amount: BigInt(request.amountIn),
        ...(dstChain ? { dstChain } : {}),
        ...(srcChain ? { srcChain } : {}),
        ...(feeToken ? { feeToken } : {}),
      });
      return toQuote(fq, request.action === "quote" ? "bridge" : request.action);
    },

    async buildTx(request: BuildTxRequest): Promise<TxRequest> {
      const req = BuildTxRequestSchema.parse(request);
      if (req.action === "bridgeIn") throw new VenueError(id, "remote_transaction", "bridge-in is a transaction on the source chain: use buildRemoteTx / intent.submit");
      if (req.action !== "bridge" && req.action !== "bridgeOut") throw new VenueError(id, "unsupported_action", `action ${req.action} is not supported`);
      const { quote, token, chain } = await quoteFor(req, "out");
      const recipient = evmRecipient(paramString(req.params, "recipient"), req.account, id);
      return impl.encodeOut({ network: req.network, token, dst: chain, amount: BigInt(quote.amountIn), recipient, account: req.account as EvmAddress, details: detailsOf(quote) });
    },

    buildApproval(quote) {
      return impl.approval?.(quote);
    },

    async buildRemoteTx(request: BuildTxRequest): Promise<RemoteTx> {
      const req = BuildTxRequestSchema.parse(request);
      if (!impl.remoteTx) throw new VenueError(id, "unsupported_direction", `bridge-in with ${id} is not supported`);
      const { quote, token, chain } = await quoteFor(req, "in");
      const sender = paramString(req.params, "sender") ?? deps.bridges?.remoteSender;
      if (!sender || !isAddress(sender, { strict: false })) throw new VenueError(id, "bad_request", "bridge-in needs params.sender: the funding wallet address on the source chain");
      return impl.remoteTx(ctx, { network: req.network, token, src: chain, amount: BigInt(quote.amountIn), recipient: evmRecipient(paramString(req.params, "recipient"), req.account, id), sender: getAddress(sender) as EvmAddress, details: detailsOf(quote) });
    },

    async exitRoute(leg, network): Promise<ExitRoute> {
      if (!networks.includes(network)) throw new VenueUnavailableError(id, network);
      // A bridge is not an unwind path: funds that left Hedera come back only through a new bridge-in. The route keeps the asset where it is.
      return ExitRouteSchema.parse({ venue: id, assets: [leg.asset], maxSlippageBps: 0 });
    },

    intent: {
      async submit(request: BuildTxRequest) {
        const tx = await adapter.buildRemoteTx(request);
        const signer = deps.bridges?.remoteSigner;
        if (!signer) throw new BridgeSignerRequiredError(tx);
        const { txHash } = await signer(tx);
        return { intentId: `${id}:${txHash}` };
      },
      async status(intentId: string): Promise<IntentStatus> {
        const ref = intentId.startsWith(`${id}:`) ? intentId.slice(id.length + 1) : intentId;
        const s = await adapter.track({ txHash: ref });
        return {
          state: s.state === "delivered" ? "settled" : s.state === "failed" ? "failed" : "pending",
          ...(s.dstTxHash ? { txHashes: [s.dstTxHash] } : {}),
          detail: s.detail ?? s.stage,
        };
      },
    },

    track(ref: BridgeRef, network?: Network): Promise<BridgeStatus> {
      return trackerFor(id)(ref, network ?? deps.env.NETWORK, { ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}) });
    },
  };
  return adapter;
}
