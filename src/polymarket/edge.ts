// Edge and sizing (PROPOSAL 6.19, steps 3 and 4). Pure functions: the policy layer re-checks the same numbers.
//   Buying YES at ask m needs  p - m - fee(m) >= minEdge  (the ask already includes the half spread against the mid); NO is the mirror:
//   buying NO at ask n needs  (1 - p) - n - fee(n) >= minEdge.
//   Size: fractional Kelly  f = k (p - m') / (1 - m')  with m' = m + fee(m) and k <= 0.25, capped by the per-take and daily budgets, the
//   settled float and the ceiling. Rounded DOWN to whole shares (cents), so no cap is ever exceeded by rounding.
import type { PolyOutcome } from "./types.js";

/** Quarter Kelly is the hard ceiling on k. */
export const MAX_KELLY_K = 0.25;

/** Fee per share at price x: rate * x * (1 - x) (category fee curve; the rate is a conservative env assumption). */
export function feePerShare(price: number, feeRate: number): number {
  return Math.max(0, feeRate) * price * (1 - price);
}

export interface SideQuote {
  outcome: PolyOutcome;
  /** Best ask of that outcome token. */
  ask: number;
  /** Probability that this outcome wins, from the forecast. */
  p: number;
  /** p - ask - fee. */
  edge: number;
}

export interface EdgeResult {
  /** The better side when its edge reaches minEdge, else undefined. */
  best: SideQuote | undefined;
  yes: SideQuote | undefined;
  no: SideQuote | undefined;
}

/** `p` is the forecast probability of YES. Asks outside (0, 1) disable that side. */
export function evaluateEdge(input: { p: number; yesAsk: number | undefined; noAsk: number | undefined; minEdge: number; feeRate: number }): EdgeResult {
  const p = Math.min(1, Math.max(0, input.p));
  const quote = (outcome: PolyOutcome, ask: number | undefined, pSide: number): SideQuote | undefined =>
    ask !== undefined && ask > 0 && ask < 1 ? { outcome, ask, p: pSide, edge: pSide - ask - feePerShare(ask, input.feeRate) } : undefined;
  const yes = quote("yes", input.yesAsk, p);
  const no = quote("no", input.noAsk, 1 - p);
  const ranked = [yes, no].filter((q): q is SideQuote => q !== undefined && q.edge >= input.minEdge && q.edge > 0).sort((a, b) => b.edge - a.edge);
  return { best: ranked[0], yes, no };
}

export interface SizeInput {
  /** Forecast probability that the chosen outcome wins. */
  p: number;
  /** Ask price of the chosen outcome token. */
  price: number;
  feeRate: number;
  minEdge: number;
  /** Requested Kelly fraction; clamped to MAX_KELLY_K. */
  k: number;
  /** Bankroll Kelly is applied to, USD: the settled float. */
  bankrollUsd: number;
  /** Spendable settled float, USD (settled pUSD minus what open orders already reserve). */
  floatUsd: number;
  takeRemainingUsd: number;
  dayRemainingUsd: number;
  /** Optional cap from the float ceiling, USD. */
  ceilingRemainingUsd?: number;
  /** CLOB tick and minimum order size (shares). */
  tickSize?: number;
  minShares?: number;
}

export interface SizeResult {
  usd: number;
  shares: number;
  /** Kelly fraction of the bankroll before the caps. */
  fraction: number;
  edge: number;
  /** Why the size is zero. */
  reason?: "edge_below_minimum" | "no_budget" | "below_minimum_size";
}

/** Number of shares: whole shares, floor. Prices are quoted to the tick, so cost = shares * price. */
export function sizeOrder(input: SizeInput): SizeResult {
  const k = Math.min(Math.max(input.k, 0), MAX_KELLY_K);
  const price = input.price;
  const effective = price + feePerShare(price, input.feeRate);
  const edge = input.p - effective;
  const none = (reason: NonNullable<SizeResult["reason"]>): SizeResult => ({ usd: 0, shares: 0, fraction: 0, edge, reason });
  if (!(price > 0 && price < 1) || !(edge >= input.minEdge) || edge <= 0 || k <= 0) return none("edge_below_minimum");
  const fraction = (k * edge) / (1 - effective);
  const caps = [input.floatUsd, input.takeRemainingUsd, input.dayRemainingUsd, input.ceilingRemainingUsd ?? Number.POSITIVE_INFINITY].map((c) => (Number.isFinite(c) ? Math.max(0, c) : c));
  const budget = Math.min(fraction * Math.max(0, input.bankrollUsd), ...caps);
  if (!(budget > 0)) return none("no_budget");
  // Budget covers shares at price plus the fee per share, so fees never push the order over a cap.
  const shares = Math.floor((budget / effective) * 100) / 100;
  const minShares = input.minShares ?? 0;
  if (shares <= 0 || shares < minShares) return none("below_minimum_size");
  return { usd: Math.min(shares * effective, budget), shares, fraction, edge };
}
