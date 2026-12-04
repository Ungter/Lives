// Shared dependency and helper types for the venue adapters (kept out of index.ts so adapters can import them without a cycle).
import type { Env } from "../config/env.js";
import type { MirrorClient } from "../lib/mirror.js";
import type { HederaPublicClient } from "../lib/rpc.js";
import type { Clock, VenueAdapter } from "../shared/ports.js";
import type { EvmAddress, Hex } from "../shared/schemas.js";
import type { SodaxGateway } from "./sodax/gateway.js";

/** Read-only contract call (eth_call semantics). Rejects with VenueRevertError when the contract reverts. */
export type EvmReader = (to: EvmAddress, data: Hex) => Promise<`0x${string}`>;

export interface VenueDeps {
  env: Env;
  mirror?: MirrorClient;
  rpc?: HederaPublicClient;
  fetchImpl?: typeof fetch;
  /** Deadlines and quote expiry. Defaults to the system clock. */
  clock?: Clock;
  /** Test/DI hook: replaces the JSON-RPC-then-mirror reader used for every venue read. */
  evmRead?: EvmReader;
  /** SODAX access (quotes, status, submission). Defaults to the @sodax/sdk-backed gateway (quotes/status only; no submission). */
  sodax?: SodaxGateway;
  /** Adapters owned by other lanes (e.g. bonzo) appended after ours when the capability matrix allows their venue. */
  extraAdapters?: readonly VenueAdapter[];
}
