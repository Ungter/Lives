// Oracle maths for exits and mark-to-market (PROPOSAL 6.4 accounting, 6.7 exit minOut).
import type { PriceSource } from "../shared/ports.js";
import type { Catalog, CatalogAsset } from "../shared/schemas.js";

export interface PricingDeps {
  prices?: PriceSource;
  catalog?: Catalog;
  nowMs: () => number;
  /** Ticks older than this (seconds) are ignored. */
  maxAgeSec?: number;
}

export function findCatalogAsset(catalog: Catalog | undefined, id: string): CatalogAsset | undefined {
  const upper = id.toUpperCase();
  return catalog?.assets.find((a) => a.id.toUpperCase() === upper);
}

export function decimalsOf(catalog: Catalog | undefined, asset: string): number | undefined {
  if (asset.toUpperCase() === "HBAR") return 8;
  return findCatalogAsset(catalog, asset)?.decimals;
}

/** USD price per whole unit of `asset`, or undefined when there is no fresh oracle tick. */
export async function usdPrice(deps: PricingDeps, asset: string): Promise<number | undefined> {
  if (!deps.prices) return undefined;
  const symbol = (findCatalogAsset(deps.catalog, asset)?.symbol ?? asset).toUpperCase();
  try {
    const tick = await deps.prices.latest(`${symbol}/USD`);
    if (deps.nowMs() / 1000 - tick.publishTime > (deps.maxAgeSec ?? 300)) return undefined;
    return tick.price;
  } catch {
    return undefined;
  }
}

/** USD value of `amount` base units of `asset`. */
export async function usdValueOf(deps: PricingDeps, asset: string, amount: bigint): Promise<number | undefined> {
  if (amount === 0n) return 0;
  const decimals = decimalsOf(deps.catalog, asset);
  const price = await usdPrice(deps, asset);
  if (decimals === undefined || price === undefined) return undefined;
  return (Number(amount) / 10 ** decimals) * price;
}

const SCALE = 1_000_000_000_000n;

/**
 * Exit `minOut` from the oracle: value of `amountIn` at the oracle price, converted to `assetOut`, minus `slippageBps`.
 * Undefined when either price or decimals are unavailable (callers fall back to the venue quote).
 */
export async function oracleMinOut(
  deps: PricingDeps,
  assetIn: string,
  assetOut: string,
  amountIn: bigint,
  slippageBps: number,
): Promise<bigint | undefined> {
  const decIn = decimalsOf(deps.catalog, assetIn);
  const decOut = decimalsOf(deps.catalog, assetOut);
  const [pIn, pOut] = await Promise.all([usdPrice(deps, assetIn), usdPrice(deps, assetOut)]);
  if (decIn === undefined || decOut === undefined || pIn === undefined || pOut === undefined || pOut <= 0) return undefined;
  const ratio = BigInt(Math.round((pIn / pOut) * Number(SCALE)));
  const out = (amountIn * ratio * 10n ** BigInt(decOut)) / (10n ** BigInt(decIn) * SCALE);
  const bps = BigInt(Math.max(0, Math.min(10_000, Math.round(slippageBps))));
  return (out * (10_000n - bps)) / 10_000n;
}
