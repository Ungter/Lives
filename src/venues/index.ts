// Venue registry (M3): SaucerSwap V1/V2, Stader HBARX and SODAX adapters, filtered by the network capability matrix.
// Other lanes' adapters (bonzo) join through `deps.extraAdapters`.
import { venueAvailable } from "../config/networks.js";
import type { VenueAdapter } from "../shared/ports.js";
import type { Network } from "../shared/schemas.js";
import { createBridgeAdapters } from "./bridges/index.js";
import { createSaucerSwapV1Adapter } from "./saucerswap/v1.js";
import { createSaucerSwapV2Adapter } from "./saucerswap/v2.js";
import { createSodaxAdapter, defaultSodaxGateway } from "./sodax/index.js";
import { createStaderAdapter } from "./stader/index.js";
import type { VenueDeps } from "./types.js";

export type { VenueDeps, EvmReader } from "./types.js";
export * from "./common.js";
export { createSaucerSwapV1Adapter } from "./saucerswap/v1.js";
export { createSaucerSwapV2Adapter } from "./saucerswap/v2.js";
export { createStaderAdapter, STADER_MAINNET } from "./stader/index.js";
export { createSodaxAdapter, createSdkSodaxGateway, defaultSodaxGateway, type SodaxGateway } from "./sodax/index.js";
export { createBridgeAdapters, createLayerZeroAdapter, createCcipAdapter, createAxelarAdapter } from "./bridges/index.js";
export { saucerSwapAddresses, SAUCERSWAP_DEPLOYMENTS } from "./saucerswap/addresses.js";
export { encodeV1PackedPath, encodeV2Path, decodeV1PackedPath, decodeV2Path } from "./saucerswap/path.js";

/** Adapters available on `network` (only venues present in the capability matrix, src/config/networks.ts). */
export function getVenueAdapters(network: Network, deps: VenueDeps): VenueAdapter[] {
      // SODAX submits only through a wallet-bound gateway, which `defaultSodaxGateway` builds for mainnet + LIVE_TX=1 alone (read-only otherwise).
      const sodaxDeps: VenueDeps = deps.sodax || network !== "mainnet" ? deps : { ...deps, sodax: defaultSodaxGateway(deps.env, network) };
      const ours: VenueAdapter[] = [createSaucerSwapV1Adapter(deps), createSaucerSwapV2Adapter(deps), createStaderAdapter(deps), createSodaxAdapter(sodaxDeps), ...createBridgeAdapters(deps)];
      const all = [...ours, ...(deps.extraAdapters ?? [])];
      const seen = new Set<string>();
      return all.filter((adapter) => {
        if (seen.has(adapter.id)) return false;
        seen.add(adapter.id);
        return adapter.networks.includes(network) && venueAvailable(network, adapter.id);
      });
}
