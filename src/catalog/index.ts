// Catalog (M2/M3): the fixed per-network allowlist of assets and venues, plus BM25 keyword lookup for long-tail names.
import { z } from "zod";
import { venueAvailable } from "../config/networks.js";
import { hederaIdToEvmAddress } from "../lib/rpc.js";
import { CatalogSchema, type AssetKind, type Catalog, type CatalogAsset, type EvmAddress, type Network, type VenueId } from "../shared/schemas.js";
import { ALL_ASSETS } from "./assets.js";
import { createBm25, type Bm25Index } from "./bm25.js";

export { ALL_ASSETS, ASSET_VERIFICATION, PYTH_FEEDS, isVerified } from "./assets.js";
export type { AssetVerification, VerificationStatus } from "./assets.js";
export { createBm25, tokenize } from "./bm25.js";

const cache = new Map<Network, Catalog>();
const indexCache = new Map<Network, Bm25Index<CatalogAsset>>();

/** Alternative names users type for an asset; fed to BM25 alongside the catalog fields. */
const ALIASES: Readonly<Record<string, string>> = {
  HBAR: "hedera hashgraph hbar ℏ",
  WHBAR: "wrapped hbar whbar",
  USDC: "usdc usd dollar stable stablecoin circle cash",
  SAUCE: "saucerswap sauce dex",
  HBARX: "hbarx stader staked staking liquid stake lst",
  XSAUCE: "xsauce staked sauce",
  DOVU: "dovu carbon agriculture",
  PACK: "pack hashpack wallet",
  KARATE: "karate combat fighting mma",
  HST: "headstarter hst launchpad",
  BONZO: "bonzo lend lending",
  BTC: "btc bitcoin wbtc",
  ETH: "eth ethereum ether weth",
  SOL: "sol solana",
  NVDA: "nvda nvidia chips gpu ai",
  AAPL: "aapl apple iphone",
  TSLA: "tsla tesla elon ev",
  MSFT: "msft microsoft",
  SPY: "spy s&p 500 sp500 market index",
  QQQ: "qqq nasdaq 100 tech index",
  GLD: "gld gold metal",
};

/** The fixed asset/venue allowlist for a network (assets absent from the network's capability matrix are omitted). */
export function getCatalog(network: Network): Catalog {
  const hit = cache.get(network);
  if (hit) return structuredClone(hit);
  const assets: CatalogAsset[] = [];
  for (const asset of ALL_ASSETS) {
    if (!asset.networks.includes(network)) continue;
    const venues = asset.venues.filter((v) => venueAvailable(network, v));
    // An asset with nothing to trade or hold it on this network is not offered.
    if (venues.length === 0) continue;
    if (asset.kind !== "native" && !asset.tokenIds[network]) continue;
    assets.push({ ...asset, venues, networks: [...asset.networks], tags: [...asset.tags] });
  }
  const catalog = CatalogSchema.parse({ network, assets });
  cache.set(network, catalog);
  return structuredClone(catalog);
}

function indexFor(network: Network): Bm25Index<CatalogAsset> {
  const hit = indexCache.get(network);
  if (hit) return hit;
  const index = createBm25(
    getCatalog(network).assets.map((item) => ({
      item,
      fields: [
        { text: `${item.id} ${item.symbol}`, weight: 3 },
        { text: item.name, weight: 2 },
        { text: item.tags.join(" "), weight: 2 },
        { text: ALIASES[item.id] ?? "", weight: 2 },
        { text: `${item.kind} ${item.venues.join(" ")}` },
      ],
    })),
  );
  indexCache.set(network, index);
  return index;
}

/** Keyword (BM25) lookup for long-tail assets; `limit` defaults to 8. */
export function searchCatalog(network: Network, query: string, limit = 8): CatalogAsset[] {
  return indexFor(network)
    .search(query, limit)
    .map((hit) => structuredClone(hit.item));
}

// ---------------------------------------------------------------------------
// Helpers shared by the venues, the thesis compiler and the planner
// ---------------------------------------------------------------------------

export function findAsset(catalog: Catalog, id: string): CatalogAsset | undefined {
  return catalog.assets.find((a) => a.id === id);
}

export function requireAsset(catalog: Catalog, id: string): CatalogAsset {
  const asset = findAsset(catalog, id);
  if (!asset) throw new Error(`asset ${id} is not in the ${catalog.network} catalog`);
  return asset;
}

/** HTS token ID on `network` (undefined for native HBAR). */
export function assetTokenId(asset: CatalogAsset, network: Network): string | undefined {
  return asset.tokenIds[network];
}

/** EVM address usable as a call target or path element; native HBAR has none (use WHBAR in paths). */
export function assetEvmAddress(asset: CatalogAsset, network: Network): EvmAddress | undefined {
  const explicit = asset.evmAddresses[network];
  if (explicit) return explicit;
  const tokenId = asset.tokenIds[network];
  return tokenId ? hederaIdToEvmAddress(tokenId) : undefined;
}

/** zod enum over the catalog's asset keys (AssetId constrained to the catalog for LLM output). */
export function assetIdEnum(catalog: Catalog): z.ZodEnum<[string, ...string[]]> {
  const ids = catalog.assets.map((a) => a.id);
  if (ids.length === 0) throw new Error("empty catalog");
  return z.enum(ids as [string, ...string[]]);
}

/**
 * Smallest sensible notional per venue (USD). SODAX tokenized-stock swaps have a solver quote minimum
 * [verify: the value is a conservative planning floor, the solver is the authority]. Others protect against dust that gas would eat.
 */
export function venueMinimumUsd(venue: VenueId, kind: AssetKind): number {
  switch (venue) {
    case "sodax":
      return kind === "stock" ? 5 : 1;
    case "stader":
      return 1;
    case "saucerswap_v1":
    case "saucerswap_v2":
      return 0.5;
    default:
      return 0;
  }
}
