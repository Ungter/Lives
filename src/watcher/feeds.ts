// Pyth price-feed IDs for the pairs the agent watches. Verified read-only against Hermes `/v2/price_feeds` (see feeds.test.ts, LIVE_READ=1).
//
// Not on Pyth (checked 2026-12): SAUCE/USD and HBARX/USD. HBARX/USD comes from Chainlink on mainnet (chainlink.ts); a kill condition on
// SAUCE/USD stays undecidable (never fires) until a feed is supplied through `createPythPriceSource({ feedIds })`.
// Feeds outside the PYTH_API_KEY grants (403 "Not entitled", e.g. HBAR/USD) are served by the Chainlink fallback (sources.ts).
import type { PricePair } from "../shared/schemas.js";

export const PYTH_FEED_IDS: Readonly<Record<string, string>> = {
  "HBAR/USD": "3728e591097635310e6341af53db8b7ee42da9b3a8d918f9463ce9cca886dfbd",
  "USDC/USD": "eaa020c61cc479712813461ce153894a96a6c00b21ed0cfc2798d1f9a9e9c94a",
  "USDT/USD": "2b89b9dc8fdf9f34709a5b106b472f0f39bb6ca9ce04b0fd7f2e971688e2e53b",
  "DAI/USD": "b0948a5e5313200c632b51bb5ca32f6de0d36e9950a942d19751e833f70dabfd",
  "BTC/USD": "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
  "ETH/USD": "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace",
  "SOL/USD": "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
  "LINK/USD": "8ac0c70fff57e9aefdf5edf44b51d62c2d433653cbb2cf5cc06bb115af04d221",
};

/** Wrapped assets priced by their underlying feed (WHBAR is 1:1 with HBAR). */
export const PAIR_ALIASES: Readonly<Record<string, string>> = {
  "WHBAR/USD": "HBAR/USD",
  // Bridge-only stables (N10) trade at the peg of the token they wrap.
  "USDT0/USD": "USDT/USD",
  "AXLUSDC/USD": "USDC/USD",
};

/** Stable assets treated as exactly 1 USD when marking to market without a feed. */
export const USD_STABLES: ReadonlySet<string> = new Set(["USD", "USDC", "USDT", "DAI"]);

export function normalizeFeedId(id: string): string {
  return id.replace(/^0x/i, "").toLowerCase();
}

/** Feed ID (no 0x prefix, lowercase) for the pair, or undefined when the pair has no known feed. */
export function feedIdFor(pair: PricePair, overrides: Readonly<Record<string, string>> = {}): string | undefined {
  const canonical = PAIR_ALIASES[pair] ?? pair;
  const id = overrides[pair] ?? overrides[canonical] ?? PYTH_FEED_IDS[canonical];
  return id === undefined ? undefined : normalizeFeedId(id);
}

/** Reverse lookup: every pair (including aliases) served by a feed ID. */
export function pairsForFeed(id: string, overrides: Readonly<Record<string, string>> = {}): PricePair[] {
  const wanted = normalizeFeedId(id);
  const merged: Record<string, string> = { ...PYTH_FEED_IDS, ...overrides };
  const out: PricePair[] = [];
  for (const [pair, feed] of Object.entries(merged)) if (normalizeFeedId(feed) === wanted) out.push(pair);
  for (const [alias, target] of Object.entries(PAIR_ALIASES)) if (out.includes(target) && !out.includes(alias)) out.push(alias);
  return out;
}

/** "<ASSET>/USD" for a catalog asset key. */
export function usdPairFor(asset: string): PricePair {
  return `${asset.toUpperCase()}/USD`;
}
