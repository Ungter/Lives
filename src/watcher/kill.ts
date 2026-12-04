// Pure kill-condition evaluation (PROPOSAL 6.9, section 9: never exit on stale data).
import type { KillCondition, KillEvaluation, KillSnapshot, PricePair, PriceTick } from "../shared/schemas.js";
import { USD_STABLES, usdPairFor } from "./feeds.js";

/** A price whose confidence interval is wider than this fraction of the price is too uncertain to act on. */
export const DEFAULT_MAX_CONFIDENCE_RATIO = 0.02;
/** A publish time further than this in the future signals a broken clock or feed. */
export const MAX_FUTURE_SKEW_SEC = 60;

export interface EvaluateOptions {
  /** Max confidence/price ratio. Default 0.02 (2%). */
  maxConfidenceRatio?: number;
}

export type PriceCheck = { ok: true; tick: PriceTick } | { ok: false; reason: string };

/** A tick is usable when present, fresh (`now - publishTime <= maxPriceAgeSec`), plausible and confident. */
export function checkPrice(tick: PriceTick | undefined, snapshot: Pick<KillSnapshot, "now" | "maxPriceAgeSec">, options: EvaluateOptions = {}): PriceCheck {
  if (!tick) return { ok: false, reason: "no price" };
  if (!Number.isFinite(tick.price) || tick.price <= 0) return { ok: false, reason: "invalid price" };
  const age = snapshot.now - tick.publishTime;
  if (age > snapshot.maxPriceAgeSec) return { ok: false, reason: `stale price (${age}s old, max ${snapshot.maxPriceAgeSec}s)` };
  if (age < -MAX_FUTURE_SKEW_SEC) return { ok: false, reason: `price published ${-age}s in the future` };
  const ratio = (options.maxConfidenceRatio ?? DEFAULT_MAX_CONFIDENCE_RATIO);
  if (!Number.isFinite(tick.confidence) || tick.confidence / tick.price > ratio) {
    return { ok: false, reason: `low-confidence price (conf/price ${(tick.confidence / tick.price).toFixed(4)} > ${ratio})` };
  }
  return { ok: true, tick };
}

function evaluateOne(condition: KillCondition, snapshot: KillSnapshot, options: EvaluateOptions): KillEvaluation {
  const undecidable = (reason: string): KillEvaluation => ({ condition, triggered: false, decidable: false, reason });
  const decided = (triggered: boolean, reason: string, observed?: number): KillEvaluation => ({
    condition,
    triggered,
    decidable: true,
    reason,
    ...(observed !== undefined ? { observed } : {}),
  });

  switch (condition.kind) {
    case "priceCross": {
      const check = checkPrice(snapshot.prices[condition.pair], snapshot, options);
      if (!check.ok) return undecidable(`${condition.pair}: ${check.reason}`);
      const price = check.tick.price;
      const triggered = condition.op === "<" ? price < condition.level : price > condition.level;
      return decided(triggered, `${condition.pair} ${price} ${triggered ? "crossed" : "has not crossed"} ${condition.op} ${condition.level}`, price);
    }
    case "timeAfter": {
      const triggered = snapshot.now >= condition.unix;
      return decided(triggered, triggered ? `time ${snapshot.now} reached ${condition.unix}` : `${condition.unix - snapshot.now}s until ${condition.unix}`, snapshot.now);
    }
    case "drawdownBelow": {
      const observed = snapshot.drawdownBps;
      if (observed === undefined || !Number.isFinite(observed)) return undecidable("drawdown not computable (missing or stale marks)");
      const triggered = observed >= condition.bps;
      return decided(triggered, `drawdown ${observed} bps ${triggered ? ">=" : "<"} ${condition.bps} bps`, observed);
    }
    case "healthFactorBelow": {
      const hf = snapshot.healthFactors[condition.market];
      if (hf === undefined || !Number.isFinite(hf)) return undecidable(`no health factor for ${condition.market}`);
      const triggered = hf < condition.level;
      return decided(triggered, `health factor ${hf} ${triggered ? "<" : ">="} ${condition.level} (${condition.market})`, hf);
    }
    case "evidence": {
      const c = snapshot.conviction;
      if (c === undefined || !Number.isFinite(c)) return undecidable("no conviction reading");
      const triggered = c < condition.convictionBelow;
      return decided(triggered, `conviction ${c} ${triggered ? "<" : ">="} ${condition.convictionBelow}`, c);
    }
  }
}

/**
 * Pure: one evaluation per condition, in order.
 * - priceCross fires on a strict crossing (`<` / `>`) of a fresh, confident price; stale or missing -> decidable:false, never triggered.
 * - timeAfter fires when now >= unix. - drawdownBelow fires when the loss `snapshot.drawdownBps` >= bps.
 * - healthFactorBelow / evidence fire when the reading is strictly below the level; a missing reading is undecidable.
 */
export function evaluateKillConditions(conditions: readonly KillCondition[], snapshot: KillSnapshot, options: EvaluateOptions = {}): KillEvaluation[] {
  return conditions.map((c) => evaluateOne(c, snapshot, options));
}

// ---------------------------------------------------------------------------
// Mark-to-market drawdown
// ---------------------------------------------------------------------------

export interface MarkLeg {
  asset: string;
  /** Entry value of the leg in USD. */
  entryUsd: number;
}

export interface DrawdownResult {
  decidable: boolean;
  reason: string;
  entryUsd: number;
  valueUsd: number;
  /** Loss versus entry in basis points (0 when in profit). */
  drawdownBps?: number;
}

/**
 * Marks legs to market: each leg is worth entryUsd * price_now / price_entry (stablecoins: 1). Any non-stable leg without an entry price
 * or a usable current price makes the result undecidable (never a drawdown computed from stale data).
 */
export function markToMarket(
  legs: readonly MarkLeg[],
  entryPrices: Readonly<Record<string, number>>,
  prices: Readonly<Record<PricePair, PriceTick>>,
  snapshot: Pick<KillSnapshot, "now" | "maxPriceAgeSec">,
  options: EvaluateOptions = {},
): DrawdownResult {
  let entryUsd = 0;
  let valueUsd = 0;
  for (const leg of legs) {
    if (!(leg.entryUsd > 0)) continue;
    entryUsd += leg.entryUsd;
    const asset = leg.asset.toUpperCase();
    if (USD_STABLES.has(asset)) {
      valueUsd += leg.entryUsd;
      continue;
    }
    const entry = entryPrices[asset];
    if (entry === undefined || !(entry > 0)) return { decidable: false, reason: `no entry price for ${asset}`, entryUsd, valueUsd };
    const check = checkPrice(prices[usdPairFor(asset)], snapshot, options);
    if (!check.ok) return { decidable: false, reason: `${asset}: ${check.reason}`, entryUsd, valueUsd };
    valueUsd += (leg.entryUsd * check.tick.price) / entry;
  }
  if (entryUsd <= 0) return { decidable: false, reason: "no priced legs", entryUsd, valueUsd };
  const drawdownBps = Math.max(0, Math.round(((entryUsd - valueUsd) / entryUsd) * 10_000 * 1e6) / 1e6);
  return { decidable: true, reason: `value ${valueUsd.toFixed(4)} vs entry ${entryUsd.toFixed(4)} USD`, entryUsd, valueUsd, drawdownBps };
}
