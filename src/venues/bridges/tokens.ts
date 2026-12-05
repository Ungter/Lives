// Tokens each bridge can move out of / into Hedera. Verified read-only 2026-12-05 (README.md): the token symbol and decimals against the mirror
// node, LayerZero lanes with `peers(eid)` on the OFT, CCIP lanes with the CCIP API `/v2/tokens` directory, Axelar tokens with the Axelarscan
// `getITSAssets` list and `tokenManagerAddress(tokenId)` on the ITS contract. A token that is not listed here cannot be bridged (fail closed).
import { getAddress } from "viem";
import { evmAddressToHederaId, isLongZeroAddress } from "../../lib/rpc.js";
import type { Address as EvmAddress } from "viem";
import type { CatalogAsset, Network } from "../../shared/schemas.js";
import type { BridgeProtocol, BridgeToken } from "./types.js";

const addr = (a: string): EvmAddress => getAddress(a) as EvmAddress;

function token(t: Omit<BridgeToken, "hederaTokenId">): BridgeToken {
  const address = addr(t.address);
  return {
    ...t,
    address,
    ...(t.oft ? { oft: addr(t.oft) } : {}),
    ...(t.tokenManager ? { tokenManager: addr(t.tokenManager) } : {}),
    // HTS tokens have a long-zero facade address; ERC-20 contracts (CCIP tokens) have no Hedera token id.
    ...(isLongZeroAddress(address) ? { hederaTokenId: evmAddressToHederaId(address) } : {}),
  };
}

/** The Axelar ITS contract (the same address on Hedera mainnet and testnet and on most EVM chains). */
export const AXELAR_ITS: Readonly<Record<Network, EvmAddress>> = {
  mainnet: addr("0xB5FB4BE02232B1bBA4dC8f81dc24C26980dE9e3C"),
  testnet: addr("0xB5FB4BE02232B1bBA4dC8f81dc24C26980dE9e3C"),
};

const REGISTRY: readonly BridgeToken[] = [
  // --- LayerZero V2 OFT ---------------------------------------------------------------------------------------------------------------
  // USDT0 on Hedera: HTS token 0.0.10282787, OFT 0xe3119e23... (docs.hedera.com/evm/integrations/cross-chain/usdt0). Mainnet only.
  token({
    symbol: "USDT0",
    protocol: "layerzero",
    network: "mainnet",
    decimals: 6,
    address: "0x00000000000000000000000000000000009Ce723",
    oft: "0xe3119e23fC2371d1E6b01775ba312035425A53d6",
    sharedDecimals: 6,
    remotes: ["ethereum", "arbitrum", "optimism", "polygon"],
    bridgeOnly: true,
    priceAs: "USDT",
    name: "USDT0 (omnichain Tether)",
  }),
  // --- Chainlink CCIP -----------------------------------------------------------------------------------------------------------------
  // Hedera mainnet lists two CCTs (docs.chain.link/ccip/directory/mainnet/chain/hedera-mainnet); both are ERC-20 contracts, not HTS facades.
  token({
    symbol: "FRNT",
    protocol: "ccip",
    network: "mainnet",
    decimals: 6,
    address: "0x5E817F2AbCCB9095585D26c2a3ce234a440574Fc",
    remotes: ["ethereum", "arbitrum", "base", "optimism", "polygon", "avalanche"],
    bridgeOnly: true,
    name: "Frontier Stable Token",
  }),
  token({
    symbol: "XGOLD",
    protocol: "ccip",
    network: "mainnet",
    decimals: 18,
    address: "0x3FA41d2b29c69F8DA6E2D0bFc4f83C62D6582750",
    remotes: ["ethereum"],
    bridgeOnly: true,
    name: "xGold",
  }),
  token({
    symbol: "CCIPBNM",
    protocol: "ccip",
    network: "testnet",
    decimals: 18,
    address: "0xF8238FD7Dd2bEbEDaa65c3974175d98e6110bEb1",
    remotes: ["ethereum", "optimism", "polygon"],
    bridgeOnly: true,
    name: "CCIP-BnM (test token)",
  }),
  // --- Axelar ITS (Hedera-native tokens are lock/unlock: the token manager pulls them, so it is the spender) ---------------------------
  token({
    symbol: "SAUCE",
    protocol: "axelar",
    network: "mainnet",
    decimals: 6,
    address: "0x00000000000000000000000000000000000b2aD5",
    itsTokenId: "0x9c9da933ed10ad3944abd417f4c2ac80c6ac6676190e391ae833aa74d4703387",
    tokenManager: "0x1126536EfBd506dfC12f6BC0568c602e6DeEF438",
    remotes: ["base", "avalanche", "bsc", "optimism"],
  }),
  token({
    symbol: "HBARX",
    protocol: "axelar",
    network: "mainnet",
    decimals: 8,
    address: "0x00000000000000000000000000000000000cbA44",
    itsTokenId: "0xab0e4c27f6872a75b522dba542cc1fb951bd60946b5913b2cb2b6585013d3839",
    tokenManager: "0xD7D1307f37Fd2A6d9deB2a988CE0f1EE32D2fd50",
    remotes: ["base"],
  }),
  token({
    symbol: "BONZO",
    protocol: "axelar",
    network: "mainnet",
    decimals: 8,
    address: "0x00000000000000000000000000000000007e545e",
    itsTokenId: "0x80ceecf8b572a38b48081c51fc9dec48330979342cb75c7ddfeb9543bceeed4b",
    tokenManager: "0xFC5825D9457D4057A8568e62e511B2ffB7bca0F5",
    remotes: ["base"],
  }),
  token({
    symbol: "DOVU",
    protocol: "axelar",
    network: "mainnet",
    decimals: 8,
    address: "0x000000000000000000000000000000000038b3db",
    itsTokenId: "0x0227429f2a2954887e488332f01ec44be402dfc49c59c800e6b1c84ae170c169",
    tokenManager: "0x6dF08ddDB50F88D5f586CEF5198E0441fa8f280d",
    remotes: ["base"],
  }),
  token({
    symbol: "PACK",
    protocol: "axelar",
    network: "mainnet",
    decimals: 6,
    address: "0x0000000000000000000000000000000000492A28",
    itsTokenId: "0xc4ad8a7b38652c04137cf0f872209a3fba34b657e05938d340d40db2453b286c",
    tokenManager: "0xAb3512A4cdd57466Ae4811Bf02a94546a2cC02CB",
    remotes: ["base"],
  }),
  // axlUSDC: Axelar's wrapped USDC (mint/burn token manager), not Circle's USDC 0.0.456858.
  token({
    symbol: "AXLUSDC",
    protocol: "axelar",
    network: "mainnet",
    decimals: 6,
    address: "0x00000000000000000000000000000000009cf1aE",
    itsTokenId: "0xaab70a74fae5d4d70134970cc0a7a03ff70bfffd5891f79d2f4daf1b5fade846",
    tokenManager: "0x3591e59F908d09A5cC085f5D808823a3769D1cbB",
    remotes: ["ethereum"],
    bridgeOnly: true,
    priceAs: "USDC",
    name: "Axelar wrapped USDC (axlUSDC)",
  }),
];

export function bridgeTokens(network: Network, protocol?: BridgeProtocol): readonly BridgeToken[] {
  return REGISTRY.filter((t) => t.network === network && (protocol === undefined || t.protocol === protocol));
}

export function findBridgeToken(network: Network, protocol: BridgeProtocol, symbol: string): BridgeToken | undefined {
  const s = symbol.trim().toUpperCase();
  return bridgeTokens(network, protocol).find((t) => t.symbol === s);
}

export function findBridgeTokenByAddress(network: Network, address: string, protocol?: BridgeProtocol): BridgeToken | undefined {
  const a = address.toLowerCase();
  return bridgeTokens(network, protocol).find((t) => t.address.toLowerCase() === a);
}

/** Catalog entries for the bridgeable tokens that are NOT in the planner catalog, for the policy engine and the tools only (never the planner). */
export function bridgeCatalogAssets(network: Network): CatalogAsset[] {
  const out = new Map<string, CatalogAsset>();
  for (const t of bridgeTokens(network)) {
    if (!t.bridgeOnly || out.has(t.symbol)) continue;
    out.set(t.symbol, {
      id: t.symbol,
      symbol: t.symbol,
      name: t.name ?? t.symbol,
      kind: t.priceAs ? "stable" : "erc20",
      decimals: t.decimals,
      networks: [network],
      tokenIds: t.hederaTokenId ? { [network]: t.hederaTokenId } : {},
      evmAddresses: { [network]: t.address },
      venues: [t.protocol],
      minRiskDial: 1,
      tags: ["bridge", "bridge-only", ...(t.priceAs ? ["stablecoin"] : [])],
    });
  }
  return [...out.values()];
}

/** The planner catalog extended with the bridge-only tokens (policy and tool use; the planner and thesis compiler keep the plain catalog). */
export function withBridgeAssets<T extends { network: Network; assets: CatalogAsset[] }>(catalog: T): T {
  const known = new Set(catalog.assets.map((a) => a.id));
  return { ...catalog, assets: [...catalog.assets, ...bridgeCatalogAssets(catalog.network).filter((a) => !known.has(a.id))] };
}

/** Every contract a bridge send touches on Hedera: allowlist input for the policy engine. */
export function bridgeContracts(network: Network): EvmAddress[] {
  const out = new Set<string>();
  for (const t of bridgeTokens(network)) {
    out.add(t.address);
    if (t.oft) out.add(t.oft);
    if (t.tokenManager) out.add(t.tokenManager);
  }
  const fixed = FIXED_CONTRACTS[network];
  for (const a of [fixed.ccipRouter, fixed.axelarIts, fixed.link, fixed.whbar]) out.add(a);
  return [...out] as EvmAddress[];
}

/** Protocol entry points on Hedera (README.md has the sources; every address was found deployed on the mirror node). */
export const FIXED_CONTRACTS: Readonly<
  Record<Network, { layerzeroEndpoint: EvmAddress; ccipRouter: EvmAddress; axelarGateway: EvmAddress; axelarIts: EvmAddress; axelarGasService: EvmAddress; link: EvmAddress; whbar: EvmAddress }>
> = {
  mainnet: {
    layerzeroEndpoint: addr("0x3a73033c0b1407574c76bdbac67f126f6b4a9aa9"),
    ccipRouter: addr("0x87b400B4d4F5Fe2Fdb6FBEa66C38003ced565b76"),
    axelarGateway: addr("0xe432150cce91c13a887f7D836923d5597adD8E31"),
    axelarIts: AXELAR_ITS.mainnet,
    axelarGasService: addr("0x2d5d7d31F671F86C782533cc367F14109a082712"),
    link: addr("0x7Ce6bb2Cc2D3Fd45a974Da6a0F29236cb9513a98"),
    whbar: addr("0xb1F616b8134F602c3Bb465fB5b5e6565cCAd37Ed"),
  },
  testnet: {
    layerzeroEndpoint: addr("0xbd672d1562dd32c23b563c989d8140122483631d"),
    ccipRouter: addr("0x802C5F84eAD128Ff36fD6a3f8a418e339f467Ce4"),
    axelarGateway: addr("0xe432150cce91c13a887f7D836923d5597adD8E31"),
    axelarIts: AXELAR_ITS.testnet,
    axelarGasService: addr("0xbE406F0189A0B4cf3A05C286473D23791Dd44Cc6"),
    link: addr("0x90a386d59b9A6a4795a011e8f032Fc21ED6FEFb6"),
    whbar: addr("0xb1F616b8134F602c3Bb465fB5b5e6565cCAd37Ed"),
  },
};
