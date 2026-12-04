// Thin seam over @sodax/sdk (v2.3.x). Everything the adapter needs from SODAX goes through this interface so it can be mocked, and so
// that nothing in this repo can submit an intent by accident: the default gateway reads quotes and status only; submission needs a
// wallet-bound gateway injected by the executor (and LIVE_TX=1, checked again in the adapter).
import type { Env } from "../../config/env.js";
import type { IntentStatus } from "../../shared/ports.js";
import type { BuildTxRequest, TxRequest } from "../../shared/schemas.js";
import { VenueError } from "../common.js";

/** SODAX spoke chain key for Hedera mainnet (ChainKeys.HEDERA_MAINNET). */
export const SODAX_HEDERA_CHAIN = "hedera";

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
  /** Intent status by the hub-chain intent transaction hash. */
  status(intentId: string): Promise<IntentStatus>;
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

/** The slice of `new Sodax()` used here (see node_modules/@sodax/sdk/dist/index.d.ts: SwapService.getQuote / getStatus). */
export interface SodaxSdkLike {
  swaps: {
    getQuote(payload: {
      token_src: string;
      token_src_blockchain_id: string;
      token_dst: string;
      token_dst_blockchain_id: string;
      amount: bigint;
      quote_type: "exact_input";
    }): Promise<SdkResult<{ quoted_amount: bigint | string }>>;
    getStatus(request: { intent_tx_hash: string }): Promise<SdkResult<{ status: number; fill_tx_hash?: string }>>;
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

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null) {
    const e = error as { message?: unknown; code?: unknown };
    return `${typeof e.code === "number" || typeof e.code === "string" ? `[${String(e.code)}] ` : ""}${typeof e.message === "string" ? e.message : JSON.stringify(error)}`;
  }
  return String(error);
}

/** Gateway over an SDK instance. `sdk` is created lazily with `@sodax/sdk` (dynamic import keeps module load free of its native bindings). */
export function createSdkSodaxGateway(env: Env, options: { sdk?: SodaxSdkLike; submit?: SodaxGateway["submit"]; buildRawTx?: SodaxGateway["buildRawTx"] } = {}): SodaxGateway {
  let sdk = options.sdk;
  const getSdk = async (): Promise<SodaxSdkLike> => {
    if (sdk) return sdk;
    const mod = await import("@sodax/sdk");
    sdk = new mod.Sodax(env.SODAX_API_KEY ? { apiKey: env.SODAX_API_KEY } : undefined) as unknown as SodaxSdkLike;
    return sdk;
  };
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
      if (options.submit) return options.submit(request);
      throw new VenueError("sodax", "no_wallet", "submitting an intent needs a wallet-bound gateway injected by the executor");
    },
    async status(intentId) {
      const s = await getSdk();
      const res = await s.swaps.getStatus({ intent_tx_hash: intentId });
      if (!res.ok) return { state: "pending", detail: describeError(res.error) };
      return mapSolverStatus(res.value.status, res.value.fill_tx_hash);
    },
  };
}
