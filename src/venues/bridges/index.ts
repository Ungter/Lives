// Additional bridges (N10): LayerZero V2 OFT, Chainlink CCIP and Axelar ITS next to the default SODAX. See README.md for the research and sources.
import type { VenueDeps } from "../types.js";
import { createAxelarAdapter } from "./axelar.js";
import { createCcipAdapter } from "./ccip.js";
import { createLayerZeroAdapter } from "./layerzero.js";
import type { BridgeAdapter } from "./types.js";

export { createAxelarAdapter } from "./axelar.js";
export { createCcipAdapter } from "./ccip.js";
export { createLayerZeroAdapter, removeDust } from "./layerzero.js";
export { chainsFor, findChain, HEDERA_IDS, HEDERA_CHAIN_KEY } from "./chains.js";
export { bridgeTokens, bridgeCatalogAssets, bridgeContracts, findBridgeToken, withBridgeAssets, FIXED_CONTRACTS, AXELAR_ITS } from "./tokens.js";
export { bridgePolicyFromEnv, createBridgeDecoders, evaluateBridgeCall, type BridgePolicy, type BridgeViolation } from "./policy.js";
export { trackLayerZero, trackCcip, trackAxelar, mapLayerZeroStatus, mapCcipStatus, mapAxelarStatus, estimateAxelarItsFeeWei, BridgeApiError } from "./status.js";
export { weiToTinybar, TINYBAR_PER_WEI_DIVISOR } from "./adapter.js";
export * from "./types.js";
export { bridgeOptionsFromEnv, createLocalRemoteSigner, RemoteSignerError, type RemoteChainClient } from "./signer.js";

export function createBridgeAdapters(deps: VenueDeps): BridgeAdapter[] {
  return [createLayerZeroAdapter(deps), createCcipAdapter(deps), createAxelarAdapter(deps)];
}

export function isBridgeAdapter(adapter: unknown): adapter is BridgeAdapter {
  return typeof adapter === "object" && adapter !== null && "protocol" in adapter && "quoteFee" in adapter && "track" in adapter;
}
