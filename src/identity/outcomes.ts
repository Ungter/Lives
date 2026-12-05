// Where a closed take's outcome comes from: the legs' cost and exit accounting (the same fields the memory consolidator reads), the
// thesis hash, and the EXIT / POSTMORTEM envelopes the executor stored. Read-only queries; nothing here writes.
import type { Db } from "../db/client.js";
import type { TakeOutcome } from "./reputation.js";

export interface OutcomeSource {
  /** Closed takes that have no reputation record for the identity yet, oldest first. */
  pendingTakeIds(identityKey: string, limit: number): Promise<string[]>;
  outcomeOf(takeId: string): Promise<TakeOutcome | undefined>;
}

const COST_USD_MICROS = "costUsdMicros";
const EXIT_USD_MICROS = "exitUsdMicros";

/** Cost basis and realized P&L over legs that were closed with accounting; undefined when none were. */
export function realizedFrom(entryAmounts: readonly unknown[]): { costUsd: number; pnlUsd: number } | undefined {
  // Summed in micro-dollars and divided once, so -3.2 stays -3.2.
  let cost = 0;
  let proceeds = 0;
  let any = false;
  for (const raw of entryAmounts) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    const c = Number(entry[COST_USD_MICROS]);
    const e = Number(entry[EXIT_USD_MICROS]);
    if (entry[COST_USD_MICROS] === undefined || entry[EXIT_USD_MICROS] === undefined || !Number.isFinite(c) || !Number.isFinite(e) || c <= 0) continue;
    cost += c;
    proceeds += e;
    any = true;
  }
  return any && cost > 0 ? { costUsd: cost / 1_000_000, pnlUsd: (proceeds - cost) / 1_000_000 } : undefined;
}

const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim().slice(0, 300) : undefined);

export function createPgOutcomeSource(db: Db): OutcomeSource {
  return {
    async pendingTakeIds(identityKey, limit) {
      const { rows } = await db.query<{ id: string }>(
        `SELECT t.id FROM takes t
          WHERE t.status = 'closed'
            AND NOT EXISTS (SELECT 1 FROM reputation_records r WHERE r.take_id = t.id AND r.identity_key = $1)
          ORDER BY COALESCE(t.closed_at, t.updated_at), t.id LIMIT $2`,
        [identityKey, limit],
      );
      return rows.map((r) => r.id);
    },
    async outcomeOf(takeId) {
      const take = await db.query<{ created_at: Date; closed: Date }>("SELECT created_at, COALESCE(closed_at, updated_at) AS closed FROM takes WHERE id = $1 AND status = 'closed'", [takeId]);
      const row = take.rows[0];
      if (!row) return undefined;
      const [thesis, legs, exit, postmortem] = await Promise.all([
        db.query<{ hash: string }>("SELECT hash FROM theses WHERE take_id = $1 ORDER BY created_at DESC LIMIT 1", [takeId]),
        db.query<{ entry_amounts: unknown }>("SELECT entry_amounts FROM legs WHERE take_id = $1", [takeId]),
        db.query<{ envelope: { body?: { reason?: unknown; source?: unknown } } | null }>("SELECT envelope FROM hcs_messages WHERE take_id = $1 AND type = 'EXIT' ORDER BY id DESC LIMIT 1", [takeId]),
        db.query<{ hash: string }>("SELECT hash FROM hcs_messages WHERE take_id = $1 AND type = 'POSTMORTEM' ORDER BY id DESC LIMIT 1", [takeId]),
      ]);
      const realized = realizedFrom(legs.rows.map((l) => l.entry_amounts));
      const body = exit.rows[0]?.envelope?.body;
      const killReason = text(body?.reason);
      const exitSource = text(body?.source);
      return {
        takeId,
        ...(thesis.rows[0] ? { thesisHash: thesis.rows[0].hash } : {}),
        ...(realized ? { pnlUsd: realized.pnlUsd, costUsd: realized.costUsd } : {}),
        ...(killReason ? { killReason } : {}),
        ...(exitSource ? { exitSource } : {}),
        openedAt: row.created_at.toISOString(),
        closedAt: row.closed.toISOString(),
        ...(postmortem.rows[0] ? { postmortemHash: postmortem.rows[0].hash } : {}),
      };
    },
  };
}
