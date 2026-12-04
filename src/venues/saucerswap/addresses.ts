// SaucerSwap deployments. Source: docs.saucerswap.finance/developers/contracts (read 2026-12-04), cross-checked with
// hak-saucerswap-plugin's SAUCERSWAP_MAINNET/TESTNET constants and handoff.md. Testnet IDs may be overridden from env.
import type { Env } from "../../config/env.js";
import { hederaIdToEvmAddress } from "../../lib/rpc.js";
import type { EvmAddress, HederaId, Network } from "../../shared/schemas.js";

export interface SaucerSwapDeployment {
  /** V1 router (SaucerSwapV1RouterV3 on mainnet). */
  v1RouterId: HederaId;
  /** V2 SwapRouter (exactInput, multicall, unwrapWHBAR, refundETH). */
  v2RouterId: HederaId;
  quoterV2Id: HederaId;
  /** V2 NonfungiblePositionManager (mint). */
  positionManagerId: HederaId;
  v2FactoryId: HederaId;
  /** The WHBAR HTS token used in router paths. */
  whbarTokenId: HederaId;
  /** Token the LP position NFTs are minted in (recipient must be associated before minting). */
  lpNftTokenId: HederaId;
}

export const SAUCERSWAP_DEPLOYMENTS: Readonly<Record<Network, SaucerSwapDeployment>> = {
  testnet: {
    v1RouterId: "0.0.19264",
    v2RouterId: "0.0.1414040",
    quoterV2Id: "0.0.1390002",
    positionManagerId: "0.0.1308184",
    v2FactoryId: "0.0.1197038",
    whbarTokenId: "0.0.15058",
    lpNftTokenId: "0.0.1310436",
  },
  mainnet: {
    v1RouterId: "0.0.3045981",
    v2RouterId: "0.0.3949434",
    quoterV2Id: "0.0.3949424",
    positionManagerId: "0.0.4053945",
    v2FactoryId: "0.0.3946833",
    whbarTokenId: "0.0.1456986",
    lpNftTokenId: "0.0.4054027",
  },
};

export interface SaucerSwapAddresses {
  network: Network;
  ids: SaucerSwapDeployment;
  v1Router: EvmAddress;
  v2Router: EvmAddress;
  quoterV2: EvmAddress;
  positionManager: EvmAddress;
  v2Factory: EvmAddress;
  whbar: EvmAddress;
}

export function saucerSwapAddresses(env: Env, network: Network): SaucerSwapAddresses {
  const base = SAUCERSWAP_DEPLOYMENTS[network];
  const ids: SaucerSwapDeployment =
    network === "testnet"
      ? {
          ...base,
          v1RouterId: env.SAUCERSWAP_V1_ROUTER_TESTNET ?? base.v1RouterId,
          v2RouterId: env.SAUCERSWAP_V2_SWAP_ROUTER_TESTNET ?? base.v2RouterId,
          quoterV2Id: env.SAUCERSWAP_V2_QUOTER_TESTNET ?? base.quoterV2Id,
          whbarTokenId: env.WHBAR_TOKEN_TESTNET ?? base.whbarTokenId,
        }
      : base;
  return {
    network,
    ids,
    v1Router: hederaIdToEvmAddress(ids.v1RouterId),
    v2Router: hederaIdToEvmAddress(ids.v2RouterId),
    quoterV2: hederaIdToEvmAddress(ids.quoterV2Id),
    positionManager: hederaIdToEvmAddress(ids.positionManagerId),
    v2Factory: hederaIdToEvmAddress(ids.v2FactoryId),
    whbar: hederaIdToEvmAddress(ids.whbarTokenId),
  };
}
