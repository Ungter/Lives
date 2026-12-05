// Fixed asset allowlist (PROPOSAL 6.2/6.3). The thesis compiler may only pick keys from here, and the planner only trades them.
//
// Verification (read-only, 2026-12-04): every `tokenIds` entry was read from the mirror node (`/api/v1/tokens/{id}`: symbol, decimals,
// not deleted, not paused) and cross-checked with SaucerSwap REST `/tokens` (mainnet) and docs.saucerswap.finance/developers/contracts.
// Status per asset is in `ASSET_VERIFICATION`; anything not in the map is unverified and must be treated as such.
import type { z } from "zod";
import { CatalogAssetSchema, type CatalogAsset, type Network, type VenueId } from "../shared/schemas.js";
import { STOCK_MIN_RISK_DIAL, STOCK_TAGS } from "../stocks/constants.js";
import { SODAX_STOCKS, type SodaxStockEntry } from "./sodax-stocks.js";

/** Pyth Hermes feed IDs (hex without 0x) verified against hermes.pyth.network/v2/price_feeds on 2026-12-04. Only these two exist for our assets. */
export const PYTH_FEEDS = {
  "HBAR/USD": "3728e591097635310e6341af53db8b7ee42da9b3a8d918f9463ce9cca886dfbd",
  "USDC/USD": "eaa020c61cc479712813461ce153894a96a6c00b21ed0cfc2798d1f9a9e9c94a",
} as const;

export type VerificationStatus = "verified" | "unverified";

export interface AssetVerification {
  testnet?: VerificationStatus;
  mainnet?: VerificationStatus;
  note?: string;
}

const SAUCERSWAP: VenueId[] = ["saucerswap_v1", "saucerswap_v2"];

/** Raw table; parsed through CatalogAssetSchema below so defaults and shapes are enforced. */
const RAW_ASSETS: Array<z.input<typeof CatalogAssetSchema>> = [
  {
    id: "HBAR",
    symbol: "HBAR",
    name: "HBAR (Hedera native)",
    kind: "native",
    decimals: 8,
    networks: ["testnet", "mainnet"],
    pythFeedId: PYTH_FEEDS["HBAR/USD"],
    venues: ["hedera_core", ...SAUCERSWAP, "stader", "sodax", "bonzo"],
    minRiskDial: 0,
    tags: ["hedera-ecosystem", "layer1", "native", "crypto"],
  },
  {
    id: "WHBAR",
    symbol: "WHBAR",
    name: "Wrapped HBAR",
    kind: "hts",
    decimals: 8,
    networks: ["testnet", "mainnet"],
    tokenIds: { testnet: "0.0.15058", mainnet: "0.0.1456986" },
    pythFeedId: PYTH_FEEDS["HBAR/USD"],
    venues: [...SAUCERSWAP, "bonzo"],
    minRiskDial: 0,
    tags: ["hedera-ecosystem", "layer1", "wrapped", "crypto"],
  },
  {
    id: "USDC",
    symbol: "USDC",
    name: "USD Coin",
    kind: "stable",
    decimals: 6,
    networks: ["testnet", "mainnet"],
    tokenIds: { testnet: "0.0.5449", mainnet: "0.0.456858" },
    pythFeedId: PYTH_FEEDS["USDC/USD"],
    venues: [...SAUCERSWAP, "bonzo", "sodax"],
    minRiskDial: 0,
    tags: ["stablecoin", "usd", "cash", "hedera-ecosystem"],
  },
  {
    id: "SAUCE",
    symbol: "SAUCE",
    name: "SaucerSwap SAUCE",
    kind: "hts",
    decimals: 6,
    networks: ["testnet", "mainnet"],
    tokenIds: { testnet: "0.0.1183558", mainnet: "0.0.731861" },
    venues: [...SAUCERSWAP, "bonzo"],
    minRiskDial: 0,
    tags: ["hedera-ecosystem", "defi", "dex", "governance"],
  },
  {
    id: "HBARX",
    symbol: "HBARX",
    name: "Stader HBARX (liquid staked HBAR)",
    kind: "lst",
    decimals: 8,
    networks: ["mainnet"],
    tokenIds: { mainnet: "0.0.834116" },
    pythFeedId: undefined,
    venues: [...SAUCERSWAP, "stader"],
    minRiskDial: 1,
    tags: ["hedera-ecosystem", "liquid-staking", "staking", "yield", "layer1"],
  },
  {
    id: "XSAUCE",
    symbol: "XSAUCE",
    name: "xSAUCE (staked SAUCE)",
    kind: "hts",
    decimals: 6,
    networks: ["mainnet"],
    tokenIds: { mainnet: "0.0.1460200" },
    venues: [...SAUCERSWAP],
    minRiskDial: 1,
    tags: ["hedera-ecosystem", "defi", "dex", "staking", "yield"],
  },
  {
    id: "DOVU",
    symbol: "DOVU",
    name: "DOVU",
    kind: "hts",
    decimals: 8,
    networks: ["mainnet"],
    tokenIds: { mainnet: "0.0.3716059" },
    venues: [...SAUCERSWAP],
    minRiskDial: 1,
    tags: ["hedera-ecosystem", "data", "carbon", "long-tail"],
  },
  {
    id: "PACK",
    symbol: "PACK",
    name: "HashPack PACK",
    kind: "hts",
    decimals: 6,
    networks: ["mainnet"],
    tokenIds: { mainnet: "0.0.4794920" },
    venues: [...SAUCERSWAP],
    minRiskDial: 1,
    tags: ["hedera-ecosystem", "wallet", "long-tail"],
  },
  {
    id: "GRELF",
    symbol: "GRELF",
    name: "GRELF",
    kind: "hts",
    decimals: 8,
    networks: ["mainnet"],
    tokenIds: { mainnet: "0.0.1159074" },
    venues: [...SAUCERSWAP],
    minRiskDial: 1,
    tags: ["hedera-ecosystem", "community", "long-tail"],
  },
  {
    id: "KARATE",
    symbol: "KARATE",
    name: "Karate Combat",
    kind: "hts",
    decimals: 8,
    networks: ["mainnet"],
    tokenIds: { mainnet: "0.0.2283230" },
    venues: [...SAUCERSWAP],
    minRiskDial: 1,
    tags: ["hedera-ecosystem", "sports", "gaming", "long-tail"],
  },
  {
    id: "HST",
    symbol: "HST",
    name: "HeadStarter",
    kind: "hts",
    decimals: 8,
    networks: ["mainnet"],
    tokenIds: { mainnet: "0.0.968069" },
    venues: [...SAUCERSWAP],
    minRiskDial: 1,
    tags: ["hedera-ecosystem", "launchpad", "long-tail"],
  },
  {
    id: "BONZO",
    symbol: "BONZO",
    name: "Bonzo Finance",
    kind: "hts",
    decimals: 8,
    networks: ["mainnet"],
    tokenIds: { mainnet: "0.0.8279134" },
    venues: [...SAUCERSWAP],
    minRiskDial: 1,
    tags: ["hedera-ecosystem", "defi", "lending", "long-tail"],
  },
  // --- SODAX hub-and-spoke tokens living on Hedera mainnet (@sodax/sdk config.getSupportedSwapTokensByChainId("hedera")) -------------
  sodaxAsset("BTC", "Bitcoin", "hts", "0.0.10807296", ["crypto-majors", "bitcoin", "store-of-value", "crypto"]),
  sodaxAsset("ETH", "Ethereum", "hts", "0.0.10807290", ["crypto-majors", "ethereum", "smart-contract-platform", "crypto"]),
  sodaxAsset("SOL", "Solana", "hts", "0.0.10807298", ["crypto-majors", "solana", "smart-contract-platform", "crypto"]),
  // Tokenized stocks/ETFs: generated from the SODAX SDK registry (isRealWorldAsset) by `npm run stocks:refresh`. Mainnet only; the planner
  // and the policy engine additionally require STOCKS_ENABLED and a per-user jurisdiction attestation (src/stocks).
  ...SODAX_STOCKS.map(sodaxStockAsset),
];

function sodaxStockAsset(s: SodaxStockEntry): z.input<typeof CatalogAssetSchema> {
  return {
    id: s.id,
    symbol: s.id,
    name: `${s.name} (tokenized ${/ETF|Trust|Fund/i.test(s.name) ? "fund" : "stock"})`,
    kind: "stock",
    decimals: s.decimals,
    networks: ["mainnet"],
    tokenIds: { mainnet: s.tokenId },
    venues: ["sodax"],
    minRiskDial: STOCK_MIN_RISK_DIAL,
    ...(s.pythFeedId ? { pythFeedId: s.pythFeedId } : {}),
    tags: ["equities", "stock", ...(STOCK_TAGS[s.id] ?? [])],
  };
}

function sodaxAsset(id: string, name: string, kind: "hts" | "stock", tokenId: string, tags: string[]): z.input<typeof CatalogAssetSchema> {
  return {
    id,
    symbol: id,
    name,
    kind,
    decimals: 8,
    networks: ["mainnet"],
    tokenIds: { mainnet: tokenId },
    venues: ["sodax"],
    minRiskDial: 0,
    tags,
  };
}

export const ALL_ASSETS: readonly CatalogAsset[] = Object.freeze(RAW_ASSETS.map((a) => CatalogAssetSchema.parse(a)));

const SODAX_IDS = ["BTC", "ETH", "SOL", ...SODAX_STOCKS.map((s) => s.id)];

/** Verification state of every entry's token ID/decimals (mirror node, 2026-12-04). */
export const ASSET_VERIFICATION: Readonly<Record<string, AssetVerification>> = Object.freeze({
  HBAR: { testnet: "verified", mainnet: "verified", note: "native; 8 dp" },
  WHBAR: { testnet: "verified", mainnet: "verified" },
  USDC: { testnet: "verified", mainnet: "verified" },
  SAUCE: { testnet: "verified", mainnet: "verified" },
  HBARX: { mainnet: "verified", note: "Stader testnet deployment inactive" },
  XSAUCE: { mainnet: "verified", note: "V1/V2 pool membership per SaucerSwap REST (inV2Pools) but not quoted here" },
  DOVU: { mainnet: "verified" },
  PACK: { mainnet: "verified" },
  GRELF: { mainnet: "verified" },
  KARATE: { mainnet: "verified" },
  HST: { mainnet: "verified" },
  BONZO: { mainnet: "verified", note: "SaucerSwap due diligence flag is false" },
  ...Object.fromEntries(SODAX_IDS.map((id) => [id, { mainnet: "verified", note: "SODAX hub token on Hedera; token ID from @sodax/sdk config, symbol/decimals from mirror" } as AssetVerification])),
});

/** Bonzo testnet reserves are not enumerated here: Bonzo listings on WHBAR/USDC/SAUCE are [verify] until lane B/D confirm the reserve list. */
export function isVerified(assetId: string, network: Network): boolean {
  return ASSET_VERIFICATION[assetId]?.[network] === "verified";
}
