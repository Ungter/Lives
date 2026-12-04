// STUB (lane A, M3): replaced by the venues lane (saucerswap, stader, sodax adapters). Lane B adds the bonzo adapter's
// registration here if it owns one (see docs/modules.md ownership notes).
import type { Env } from "../config/env.js";
import type { MirrorClient } from "../lib/mirror.js";
import type { HederaPublicClient } from "../lib/rpc.js";
import type { VenueAdapter } from "../shared/ports.js";
import type { Network } from "../shared/schemas.js";

export interface VenueDeps {
  env: Env;
  mirror?: MirrorClient;
  rpc?: HederaPublicClient;
  fetchImpl?: typeof fetch;
}

/** Adapters available on `network` (only venues present in the capability matrix, src/config/networks.ts). */
export function getVenueAdapters(network: Network, deps: VenueDeps): VenueAdapter[] {
  throw new Error(`not implemented: lane A (venues) getVenueAdapters(${network}, ${Object.keys(deps).length} deps)`);
}
