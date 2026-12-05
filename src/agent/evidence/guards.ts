// Trim guards (6.10): hysteresis, cooldown and a position floor, so conviction noise around tauTrim does not trim the same take over
// and over. Pure functions over the take's executed-trim history; exits are never guarded (an exit decision always goes through).

export interface TrimRecord {
  /** Epoch ms the trim was executed. */
  atMs: number;
  /** Percent of the then-current position that was trimmed. */
  pct: number;
  /** True once conviction recovered above tauTrim + rearmBand after this trim. */
  rearmed: boolean;
}

export interface TrimGuardConfig {
  /** Minimum ms between two trims. */
  cooldownMs: number;
  /** Conviction must reach tauTrim + rearmBand before the next trim is allowed (one trim per band crossing). */
  rearmBand: number;
  /** Fraction (0..1) of the original position that repeated trims never go below. */
  minRemainingFraction: number;
  /** Trims smaller than this percent are skipped instead of executed. Default 1. */
  minTrimPct?: number;
}

export type TrimGuardResult =
  | { allowed: true; pct: number; remainingAfter: number }
  | { allowed: false; reason: "same_band" | "cooldown" | "floor"; detail: string };

export const DEFAULT_TRIM_GUARD: TrimGuardConfig = { cooldownMs: 60 * 60_000, rearmBand: 0.05, minRemainingFraction: 0.25, minTrimPct: 1 };

/** Fraction of the original position still held after the trims (each trim removes pct percent of what was left). */
export function remainingFraction(history: readonly Pick<TrimRecord, "pct">[]): number {
  let left = 1;
  for (const t of history) left *= 1 - Math.min(100, Math.max(0, t.pct)) / 100;
  return left;
}

/** True when conviction has recovered far enough above tauTrim to re-arm trimming. */
export function shouldRearm(conviction: number, tauTrim: number, rearmBand: number): boolean {
  return conviction >= tauTrim + rearmBand;
}

/**
 * Decides whether a conviction trim of `requestedPct` may run now. Order: same band (an earlier trim has not been re-armed), cooldown,
 * floor (the percent is reduced so the remaining position stays at or above the floor; below the minimum trim the trim is skipped).
 * `history` is every executed trim of the take; `conviction`/`tauTrim` only matter for re-arming trims that were not yet marked.
 */
export function evaluateTrimGuard(
  input: { conviction: number; tauTrim: number; requestedPct: number; history: readonly TrimRecord[]; nowMs: number },
  config: TrimGuardConfig = DEFAULT_TRIM_GUARD,
): TrimGuardResult {
  const rearmNow = shouldRearm(input.conviction, input.tauTrim, config.rearmBand);
  const open = input.history.filter((t) => !t.rearmed && !rearmNow);
  if (open.length > 0) return { allowed: false, reason: "same_band", detail: "already trimmed in this conviction band; waiting for a recovery above tauTrim" };
  const last = input.history.reduce<TrimRecord | undefined>((a, t) => (a === undefined || t.atMs > a.atMs ? t : a), undefined);
  if (last && input.nowMs - last.atMs < config.cooldownMs) {
    const waitMin = Math.ceil((config.cooldownMs - (input.nowMs - last.atMs)) / 60_000);
    return { allowed: false, reason: "cooldown", detail: `trim cooldown: ${waitMin} more minute(s)` };
  }
  const remaining = remainingFraction(input.history);
  const floor = Math.min(1, Math.max(0, config.minRemainingFraction));
  const maxPct = remaining > floor ? (1 - floor / remaining) * 100 : 0;
  // Round down to 2 decimals so the floor is never breached by rounding.
  const pct = Math.floor(Math.min(Math.max(0, input.requestedPct), maxPct, 100) * 100) / 100;
  if (pct < (config.minTrimPct ?? 1)) {
    return { allowed: false, reason: "floor", detail: `position is at the ${(floor * 100).toFixed(0)}% floor; only an exit decision closes it` };
  }
  return { allowed: true, pct, remainingAfter: remaining * (1 - pct / 100) };
}
