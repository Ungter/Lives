// DEX marks for HTS tokens without an oracle feed. On mainnet neither Pyth nor Chainlink prices SAUCE or HBARX, so a drawdownBelow kill
// condition on such a leg was undecidable for the watcher (and the Skeptic rightly blocked those takes). The wrapped source asks the
// oracles first and only falls back to a SaucerSwap quote of one whole token into USDC (V1 first: Hashio serves it; the V2 quoter needs the
// rate-limited public mirror node). Marks carry confidence 0 and source "saucerswap".
import { assetEvmAddress } from "../catalog/index.js";
import { createLogger, type Logger } from "../lib/log.js";
import type { Clock, PriceSource, VenueAdapter } from "../shared/ports.js";
import type { Catalog, VenueId } from "../shared/schemas.js";
import { withStockPrices } from "../stocks/pricing.js";

const DEX_VENUES: readonly VenueId[] = ["saucerswap_v1", "saucerswap_v2"];

const NOT_DEX_PRICED = new Set(["native", "stable", "stock"]);

/** HTS tokens (and LSTs like HBARX) of the catalog's network that trade on SaucerSwap (oracle-backed ones like WHBAR never reach the quote). */
export function dexPricedAssets(catalog: Catalog): Set<string> {
  return new Set(catalog.assets.filter((a) => !NOT_DEX_PRICED.has(a.kind) && a.venues.some((v) => DEX_VENUES.includes(v)) && assetEvmAddress(a, catalog.network)).map((a) => a.id));
}

/** USD price of one whole token: a SaucerSwap swap quote into USDC, V1 then V2. Throws when no venue quotes it. */
export function createDexUsdQuoter(getAdapters: () => readonly VenueAdapter[], catalog: Catalog): (assetId: string) => Promise<number> {
  return async (assetId) => {
    const asset = catalog.assets.find((a) => a.id === assetId);
    const usdc = catalog.assets.find((a) => a.id === "USDC");
    if (!asset || !usdc) throw new Error(`no DEX quote path for ${assetId}`);
    const errors: string[] = [];
    for (const id of DEX_VENUES) {
      const adapter = getAdapters().find((a) => a.id === id && a.networks.includes(catalog.network));
      if (!adapter) continue;
      try {
        const q = await adapter.quote({ network: catalog.network, action: "swap", assetIn: assetId, assetOut: "USDC", amountIn: (10n ** BigInt(asset.decimals)).toString() });
        const price = Number(q.amountOut) / 10 ** usdc.decimals;
        if (price > 0) return price;
        errors.push(`${id}: quoted ${price}`);
      } catch (err) {
        errors.push(`${id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    throw new Error(`no DEX price for ${assetId}: ${errors.join("; ") || "no SaucerSwap adapter"}`);
  };
}

/** Wraps `base` so HTS tokens without an oracle feed fall back to SaucerSwap marks. */
export function withDexPrices(base: PriceSource, deps: { catalog: Catalog; venues: () => readonly VenueAdapter[]; clock?: Clock; logger?: Logger; pollMs?: number }): PriceSource {
  const assets = dexPricedAssets(deps.catalog);
  if (assets.size === 0) return base;
  return withStockPrices(base, {
    stocks: assets,
    quote: createDexUsdQuoter(deps.venues, deps.catalog),
    source: "saucerswap",
    ...(deps.clock ? { clock: deps.clock } : {}),
    logger: deps.logger ?? createLogger("dex-prices"),
    pollMs: deps.pollMs ?? 60_000,
  });
}
