import type { KillCondition, TakeStatus } from "./api";

export function formatUsd(value: number | undefined, digits = 2): string {
  if (value === undefined || Number.isNaN(value)) return "—";
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
}

export function formatPct(fraction: number, digits = 0): string {
  return `${(fraction * 100).toFixed(digits)}%`;
}

export function formatTime(value: string): string {
  const d = /^\d+\.\d+$/.test(value) ? new Date(Number(value.split(".")[0]) * 1000) : new Date(value);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function shortHash(hash: string, head = 12, tail = 6): string {
  return hash.length <= head + tail + 1 ? hash : `${hash.slice(0, head)}…${hash.slice(-tail)}`;
}

export function describeCondition(c: KillCondition): string {
  switch (c.kind) {
    case "priceCross":
      return `${c.pair} price ${c.op} ${c.level}`;
    case "healthFactorBelow":
      return `${c.market} health factor below ${c.level}`;
    case "timeAfter":
      return `Time passes ${new Date(c.unix * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}`;
    case "drawdownBelow":
      return `Drawdown beyond ${(c.bps / 100).toFixed(c.bps % 100 === 0 ? 0 : 2)}%`;
    case "evidence":
      return `Conviction falls below ${c.convictionBelow.toFixed(2)}`;
  }
}

export function statusLabel(status: string): string {
  return status.replace(/_/g, " ");
}

export type Tone = "neutral" | "good" | "warn" | "bad" | "info";

export function statusTone(status: TakeStatus | string): Tone {
  switch (status) {
    case "open":
      return "good";
    case "partial":
    case "awaiting_approval":
      return "warn";
    case "armed":
      return "info";
    case "rejected":
    case "expired":
      return "bad";
    default:
      return "neutral";
  }
}

export const RISK_DIAL = [
  { value: 0, name: "Spot only", allows: "Spot swaps only." },
  { value: 1, name: "Staking + LP", allows: "Adds liquid staking and liquidity provision." },
  { value: 2, name: "Lending + events", allows: "Adds lending yield and Polymarket legs (mainnet)." },
  { value: 3, name: "Borrowing", allows: "Adds borrowing: shorts and leverage, capped by your profile's max leverage." },
] as const;

/** Hunch id for display: long ids (uuids) shortened to their tail. */
export function shortId(id: string): string {
  return id.length > 12 ? id.slice(-6) : id;
}

/** "Dec 5, 11:40 PM": for dense logs where the year is implied. */
export function formatShortTime(value: string): string {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}
