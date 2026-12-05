// Plain-text rendering of a leaderboard (CLI).
import type { Leaderboard, Standing } from "./types.js";

const pct = (v: number | null): string => (v === null ? "-" : `${(v * 100).toFixed(1)}%`);
const money = (v: number): string => `${v < 0 ? "-" : ""}$${Math.abs(v).toFixed(2)}`;

function table(title: string, rows: Standing[]): string[] {
  if (rows.length === 0) return [`${title}: none`, ""];
  const head = ["#", "id", "takes", "closed", "win%", "P&L USD", "P&L %", "avg %", "worst DD"];
  const body = rows.map((s, i) => [
    String(i + 1),
    s.label ? `${s.id} (${s.label})` : s.id,
    String(s.takes),
    String(s.closed),
    pct(s.winRate),
    money(s.totalPnlUsd),
    pct(s.totalPnlPct),
    pct(s.avgPnlPct),
    `${money(s.worstDrawdownUsd)} / ${pct(s.worstDrawdownPct)}`,
  ]);
  const widths = head.map((h, c) => Math.max(h.length, ...body.map((r) => r[c]!.length)));
  const line = (cells: string[]): string => cells.map((cell, c) => (c === 1 ? cell.padEnd(widths[c]!) : cell.padStart(widths[c]!))).join("  ");
  return [title, line(head), widths.map((w) => "-".repeat(w)).join("  "), ...body.map(line), ""];
}

export function renderLeaderboard(board: Leaderboard): string {
  const c = board.counts;
  return [
    `Leaderboard (${board.network}, source ${board.source}): ${c.takes} takes, ${c.closed} closed, ${c.open} open, ${c.excluded} excluded${c.dryRunTakes ? `, ${c.dryRunTakes} dry-run` : ""}, ${c.messages} messages`,
    "",
    ...table("Authors", board.authors),
    ...table("Agents", board.agents),
    ...(c.excluded > 0
      ? ["Excluded takes", ...board.takes.filter((t) => t.state === "excluded").map((t) => `  ${t.takeId}: ${t.reasons.join(", ")}`), ""]
      : []),
    `inputs ${board.inputsHash}`,
    `board  ${board.hash}`,
  ].join("\n");
}
