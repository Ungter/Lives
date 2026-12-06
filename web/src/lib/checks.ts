// Per-take check interval: how often a take's on-chain rule module re-checks itself (one scheduled HSS call each time).
import { CHECK_INTERVAL_MAX_SEC, CHECK_INTERVAL_MIN_SEC, type Meta } from "./api";

const MIN = 60;
const HOUR = 3_600;
const DAY = 86_400;

/** Fallback when the API cannot price a check (GET /meta has no `checks`). */
export const DEFAULT_HBAR_PER_CHECK = 2.6;

export const CHECK_PRESETS: { sec: number; label: string }[] = [
  { sec: 5 * MIN, label: "5 min" },
  { sec: 15 * MIN, label: "15 min" },
  { sec: HOUR, label: "1 h" },
  { sec: 6 * HOUR, label: "6 h" },
  { sec: DAY, label: "1 day" },
  { sec: 7 * DAY, label: "1 week" },
].filter((p) => p.sec >= CHECK_INTERVAL_MIN_SEC && p.sec <= CHECK_INTERVAL_MAX_SEC);

export const CHECK_UNITS = [
  { key: "min", sec: MIN, label: "minutes" },
  { key: "h", sec: HOUR, label: "hours" },
  { key: "d", sec: DAY, label: "days" },
] as const;
export type CheckUnit = (typeof CHECK_UNITS)[number]["key"];

export function clampInterval(sec: number): number {
  if (!Number.isFinite(sec)) return CHECK_INTERVAL_MIN_SEC;
  return Math.min(CHECK_INTERVAL_MAX_SEC, Math.max(CHECK_INTERVAL_MIN_SEC, Math.round(sec)));
}

export function intervalInRange(sec: number): boolean {
  return Number.isFinite(sec) && sec >= CHECK_INTERVAL_MIN_SEC && sec <= CHECK_INTERVAL_MAX_SEC;
}

/** The largest unit that divides the interval evenly (for the custom input). */
export function splitInterval(sec: number): { amount: number; unit: CheckUnit } {
  if (sec % DAY === 0) return { amount: sec / DAY, unit: "d" };
  if (sec % HOUR === 0) return { amount: sec / HOUR, unit: "h" };
  return { amount: Math.round((sec / MIN) * 100) / 100, unit: "min" };
}

export function unitSeconds(unit: CheckUnit): number {
  return CHECK_UNITS.find((u) => u.key === unit)!.sec;
}

/** "5 min", "1 h 30 min", "2 days", "1 week". */
export function formatInterval(sec: number): string {
  if (sec % (7 * DAY) === 0) return plural(sec / (7 * DAY), "week");
  if (sec % DAY === 0) return plural(sec / DAY, "day");
  if (sec >= HOUR) {
    const h = Math.floor(sec / HOUR);
    const m = Math.round((sec % HOUR) / MIN);
    return m ? `${h} h ${m} min` : `${h} h`;
  }
  return `${Math.round(sec / MIN)} min`;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export interface CheckCost {
  checksPerDay: number;
  hbarPerCheck: number;
  hbarPerDay: number;
  usdPerDay?: number;
  /** True when hbarPerCheck is the fallback, not the API's price at today's gas price. */
  estimated: boolean;
}

/** Daily cost of checking every `sec` seconds: (86400 / interval) × HBAR per check, plus USD when the API knows the HBAR price. */
export function checkCost(sec: number, checks: Meta["checks"] | undefined): CheckCost {
  const hbarPerCheck = checks?.hbarPerCheck && checks.hbarPerCheck > 0 ? checks.hbarPerCheck : DEFAULT_HBAR_PER_CHECK;
  const checksPerDay = DAY / Math.max(1, sec);
  const hbarPerDay = checksPerDay * hbarPerCheck;
  return {
    checksPerDay,
    hbarPerCheck,
    hbarPerDay,
    usdPerDay: checks?.usdPerHbar ? hbarPerDay * checks.usdPerHbar : undefined,
    estimated: !checks?.hbarPerCheck,
  };
}

/** HBAR with sensible precision: 2 decimals below 10, 1 below 100, none above. */
export function formatHbar(n: number): string {
  const digits = n < 10 ? 2 : n < 100 ? 1 : 0;
  return n.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function formatChecksPerDay(n: number): string {
  return n >= 10 ? String(Math.round(n)) : n >= 1 ? n.toFixed(1).replace(/\.0$/, "") : n.toFixed(2);
}
