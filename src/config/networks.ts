// Capability matrix from PROPOSAL.md section 11. The tool router and planner expose only what the active network supports.
// Stader testnet, Supra and mainnet ERC-8004 are unverified, so they are false until someone verifies them on-chain.
import type { Env } from "./env.js";
import type { Network, VenueId } from "../shared/schemas.js";

export interface NetworkCapabilities {
  hederaCore: boolean;
  hcs: boolean;
  hss: boolean;
  hts: boolean;
  venues: Record<Exclude<VenueId, "hedera_core" | "vault">, boolean>;
  oracles: {
    pythHermes: boolean;
    /** Pyth has no supported on-chain contract on Hedera since Aug 26, 2026. */
    pythOnchain: boolean;
    chainlink: boolean;
    supra: boolean;
  };
  erc8004: boolean;
  x402: boolean;
}

export interface NetworkInfo {
  network: Network;
  chainId: number;
  /** Name used by @hiero-ledger/sdk and HashScan URLs. */
  hashscanBase: string;
  defaultRpcUrl: string;
  defaultMirrorUrl: string;
  capabilities: NetworkCapabilities;
  /** Capabilities listed in PROPOSAL section 11 as [verify]; set to false until verified. */
  unverified: readonly string[];
}

export const NETWORKS: Readonly<Record<Network, NetworkInfo>> = {
  testnet: {
    network: "testnet",
    chainId: 296,
    hashscanBase: "https://hashscan.io/testnet",
    defaultRpcUrl: "https://testnet.hashio.io/api",
    defaultMirrorUrl: "https://testnet.mirrornode.hedera.com",
    capabilities: {
      hederaCore: true,
      hcs: true,
      hss: true,
      hts: true,
      venues: {
        saucerswap_v1: true, // prices do not track the market
        saucerswap_v2: true,
        stader: false, // [verify]
        sodax: false,
        bonzo: true, // seed liquidity first
        polymarket: false,
        hliquity: false, // [verify]
          // Bridges (N10): endpoint/router/gateway contracts verified on the testnet mirror node 2026-12-05 (src/venues/bridges/README.md).
        layerzero: true,
        ccip: true,
        axelar: true,
      },
      oracles: { pythHermes: true, pythOnchain: false, chainlink: true, supra: false },
      erc8004: true,
      x402: true,
    },
    unverified: ["venues.stader", "venues.hliquity", "oracles.supra"],
  },
  mainnet: {
    network: "mainnet",
    chainId: 295,
    hashscanBase: "https://hashscan.io/mainnet",
    defaultRpcUrl: "https://mainnet.hashio.io/api",
    defaultMirrorUrl: "https://mainnet-public.mirrornode.hedera.com",
    capabilities: {
      hederaCore: true,
      hcs: true,
      hss: true,
      hts: true,
      venues: {
        saucerswap_v1: true,
        saucerswap_v2: true,
        stader: true,
        sodax: true,
        bonzo: false, // paused since the Jul 11, 2026 oracle exploit
        polymarket: true, // geo-restricted, nice-to-have N12
        hliquity: true, // min debt 1,800 HCHF: out of scope for small takes
          layerzero: true, // EndpointV2 0x3a73...9aa9, EID 30316
        ccip: true, // Router 0x87b4...5b76, selector 3229138320728879060
        axelar: true, // Gateway 0xe432...8E31 + ITS 0xB5FB...e3C
      },
      oracles: { pythHermes: true, pythOnchain: false, chainlink: true, supra: false },
      // No ERC-8004 deployment on Hedera mainnet (checked 2026-12-06: the 8004 team lists Hedera testnet only, and the mainnet and testnet
      // singleton addresses hold no code on mainnet). Identity there rests on the HCS-14 UAID + the signed IDENTITY record on HCS.
      erc8004: false,
      x402: true,
    },
    unverified: ["oracles.supra"],
  },
};

export function networkInfo(network: Network): NetworkInfo {
  return NETWORKS[network];
}

export function chainIdFor(network: Network): number {
  return NETWORKS[network].chainId;
}

/** Whether a venue exists on a network. hedera_core and vault are always available. */
export function venueAvailable(network: Network, venue: VenueId): boolean {
  if (venue === "hedera_core" || venue === "vault") return true;
  return NETWORKS[network].capabilities.venues[venue];
}

export function venuesOn(network: Network): VenueId[] {
  const ids = Object.entries(NETWORKS[network].capabilities.venues)
    .filter(([, available]) => available)
    .map(([id]) => id as VenueId);
  return ["hedera_core", "vault", ...ids];
}

export interface ResolvedNetwork {
  network: Network;
  chainId: number;
  rpcUrl: string;
  mirrorUrl: string;
  hashscanBase: string;
  capabilities: NetworkCapabilities;
}

/** Network info with the endpoints overridden from env. Trailing slashes are removed. */
export function resolveNetwork(env: Env, network: Network = env.NETWORK): ResolvedNetwork {
  const info = NETWORKS[network];
  const rpc = network === "mainnet" ? env.HEDERA_MAINNET_RPC_URL : env.HEDERA_TESTNET_RPC_URL;
  const mirror = network === "mainnet" ? env.HEDERA_MAINNET_MIRROR_URL : env.HEDERA_TESTNET_MIRROR_URL;
  return {
    network,
    chainId: info.chainId,
    rpcUrl: rpc.replace(/\/+$/, ""),
    mirrorUrl: mirror.replace(/\/+$/, ""),
    hashscanBase: info.hashscanBase,
    capabilities: info.capabilities,
  };
}
