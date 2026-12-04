// Deterministic weight normalizer (PROPOSAL 6.3 step 3). The LLM proposes weights; this code enforces, in order:
//   1. every weight is a finite number >= 0 and at most the per-leg max,
//   2. the legs of one venue sum to at most the per-venue max (scaled down pro rata),
//   3. the total is at most 1 - reserve (the share kept back for gas and HSS scheduling; scaled down pro rata).
// Weights live on a 1e-6 grid and all arithmetic is integer, so the laws hold exactly and normalizing twice changes nothing.
// Scaling only goes down: capital the caps do not allow is left in cash, it is not redistributed.

/** Weights are floored to this grid (parts per million). */
export const WEIGHT_SCALE = 1_000_000;

export interface WeightLimits {
  /** Max weight of any single leg, 0..1. */
  maxLegWeight: number;
  /** Max combined weight of the legs on one venue, 0..1. */
  maxVenueWeight: number;
  /** Fraction of the take kept as cash for gas/HSS, 0..1. */
  reserve: number;
}

export interface WeightInput {
  id: string;
  venue: string;
  weight: number;
}

const clamp01 = (n: number): number => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);
const toMicros = (n: number): number => Math.floor(clamp01(n) * WEIGHT_SCALE + 1e-9);

/** Returns the normalized weight of each input, in input order. */
export function normalizeWeights(inputs: readonly WeightInput[], limits: WeightLimits): number[] {
  // Reserve rounds up so the budget never exceeds 1 - reserve exactly.
  const budget = Math.max(0, WEIGHT_SCALE - Math.ceil(clamp01(limits.reserve) * WEIGHT_SCALE - 1e-9));
  const legCap = Math.min(toMicros(limits.maxLegWeight), budget);
  const venueCap = Math.min(toMicros(limits.maxVenueWeight), budget);

  // 1. per-leg cap
  const w = inputs.map((i) => Math.min(toMicros(i.weight), legCap));

  // 2. per-venue cap
  const venueSum = new Map<string, number>();
  inputs.forEach((i, idx) => venueSum.set(i.venue, (venueSum.get(i.venue) ?? 0) + w[idx]!));
  inputs.forEach((i, idx) => {
    const sum = venueSum.get(i.venue)!;
    if (sum > venueCap) w[idx] = Math.floor((w[idx]! * venueCap) / sum);
  });

  // 3. total cap
  const total = w.reduce((s, x) => s + x, 0);
  if (total > budget) for (let idx = 0; idx < w.length; idx++) w[idx] = Math.floor((w[idx]! * budget) / total);

  return w.map((x) => x / WEIGHT_SCALE);
}

/** Integer micro-weights of already-normalized weights (for exact law checks). */
export function micros(weight: number): number {
  return Math.round(weight * WEIGHT_SCALE);
}

/** Gas/HSS reserve as a fraction of the take: reserveHbar valued in USD, at least 1% and at most 25%. */
export function reserveFraction(reserveHbar: number, hbarUsd: number | undefined, amountUsd: number): number {
  const MIN = 0.01;
  const MAX = 0.25;
  if (!(amountUsd > 0)) return MAX;
  if (hbarUsd === undefined || !(hbarUsd > 0)) return Math.min(MAX, Math.max(MIN, 0.05));
  return Math.min(MAX, Math.max(MIN, (reserveHbar * hbarUsd) / amountUsd));
}
