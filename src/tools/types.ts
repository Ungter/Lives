// Dependencies of the custom Hedera Agent Kit tools (PROPOSAL 6.5/6.6). Tools never talk to chains or venues directly:
// calldata comes from a VenueAdapter, execution goes through the ExecutorPort, so the policy hooks and the executor's own
// policy checks apply to every tool.
import type { MirrorClient } from "../lib/mirror.js";
import type { Clock, ExecutorPort, PriceSource, VenueAdapter } from "../shared/ports.js";
import type { Catalog, CatalogAsset, FlashPlan, FlashRequest, FlashRun, Network } from "../shared/schemas.js";

/** Flash-strategy passthrough (lane D: src/flash). Integrate wires `planFlash` / `executeFlash` with their deps. */
export interface FlashPort {
  planFlash(request: FlashRequest): Promise<FlashPlan>;
  executeFlash(plan: FlashPlan, options: { dryRun?: boolean }): Promise<FlashRun>;
}

export interface ToolDeps {
  network: Network;
  venues: readonly VenueAdapter[];
  executor: ExecutorPort & { trimTake?: (takeId: string, pct: number, reason: string, requestId: string) => Promise<import("../shared/schemas.js").ExecutionReport> };
  /** EVM address that sends calls and receives proceeds (vault or operator). Never chosen by the model. */
  account: string;
  catalog?: Catalog;
  /** Keyword search over the catalog (lane A `searchCatalog`); falls back to a small built-in matcher over `catalog`. */
  searchCatalog?: (query: string, limit: number) => CatalogAsset[];
  prices?: PriceSource;
  /** Needed by simulate_tx_tool. */
  mirror?: MirrorClient;
  flash?: FlashPort;
  /** Take the conversation is about, when the model does not pass one. */
  getTakeId?: () => string | undefined;
  clock?: Clock;
  /** Slippage used when the model gives none. Default 50 bps (the policy clamps to the profile cap anyway). */
  defaultSlippageBps?: number;
}
