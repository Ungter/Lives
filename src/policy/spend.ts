// Spend tracking for the policy caps: a rolling 24 h window plus per-take totals. Postgres-backed (spend_records) or in memory.
import type { Queryable } from "../db/client.js";

export const DAY_MS = 24 * 60 * 60 * 1000;

export type SpendKind = "trade" | "data" | "gas" | "flash";

export interface SpendEntry {
  takeId?: string;
  usd: number;
  asset?: string;
  kind: SpendKind;
  txId?: string;
  /** Epoch ms. */
  tsMs: number;
}

export interface SpendQuery {
  kinds: readonly SpendKind[];
  takeId?: string;
  /** Window start (exclusive), epoch ms. Omitted for a lifetime total. */
  sinceMs?: number;
  /** Only entries whose asset starts with this prefix (x402 data spend is recorded as `x402.<asset>`). */
  assetPrefix?: string;
}

export interface SpendStore {
  total(query: SpendQuery): Promise<number>;
  add(entry: SpendEntry): Promise<void>;
}

export function createMemorySpendStore(): SpendStore & { entries: SpendEntry[] } {
  const entries: SpendEntry[] = [];
  return {
    entries,
    async total(q) {
      return entries
        .filter(
          (e) =>
            q.kinds.includes(e.kind) &&
            (q.takeId === undefined || e.takeId === q.takeId) &&
            (q.sinceMs === undefined || e.tsMs > q.sinceMs) &&
            (q.assetPrefix === undefined || (e.asset?.startsWith(q.assetPrefix) ?? false)),
        )
        .reduce((sum, e) => sum + e.usd, 0);
    },
    async add(entry) {
      entries.push({ ...entry });
    },
  };
}

export function createDbSpendStore(db: Queryable): SpendStore {
  return {
    async total(q) {
      const params: unknown[] = [[...q.kinds]];
      let sql = "SELECT COALESCE(SUM(usd), 0)::text AS total FROM spend_records WHERE kind = ANY($1::text[])";
      if (q.takeId !== undefined) {
        params.push(q.takeId);
        sql += ` AND take_id = $${params.length}`;
      }
      if (q.sinceMs !== undefined) {
        params.push(new Date(q.sinceMs).toISOString());
        sql += ` AND created_at > $${params.length}::timestamptz`;
      }
      if (q.assetPrefix !== undefined) {
        params.push(`${q.assetPrefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
        sql += ` AND asset LIKE $${params.length}`;
      }
      const { rows } = await db.query<{ total: string }>(sql, params);
      return Number(rows[0]?.total ?? 0);
    },
    async add(entry) {
      await db.query(
        "INSERT INTO spend_records (take_id, usd, asset, kind, tx_id, created_at) VALUES ($1, $2, $3, $4, $5, $6::timestamptz)",
        [entry.takeId ?? null, entry.usd, entry.asset ?? null, entry.kind, entry.txId ?? null, new Date(entry.tsMs).toISOString()],
      );
    },
  };
}
