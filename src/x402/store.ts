// x402_payments persistence (001_init + 024_x402.sql). One row per settlement, in both directions.
import type { Queryable } from "../db/client.js";
import type { X402Direction, X402Payment, X402PaymentStatus, X402Symbol } from "./types.js";

interface Row {
  id: string;
  take_id: string | null;
  endpoint: string;
  amount: string;
  token: string;
  tx_id: string | null;
  direction: string;
  status: string;
  usd: string | null;
  asset_id: string | null;
  payer: string | null;
  pay_to: string | null;
  network: string | null;
  hcs_seq: string | null;
  created_at: Date;
}

export interface StoredPayment extends X402Payment {
  id: number;
  createdAt: string;
}

const fromRow = (r: Row): StoredPayment => ({
  id: Number(r.id),
  direction: r.direction as X402Direction,
  ...(r.take_id ? { takeId: r.take_id } : {}),
  endpoint: r.endpoint,
  amount: r.amount,
  token: r.token as X402Symbol,
  assetId: r.asset_id ?? "",
  usd: r.usd === null ? 0 : Number(r.usd),
  ...(r.tx_id ? { txId: r.tx_id } : {}),
  ...(r.payer ? { payer: r.payer } : {}),
  payTo: r.pay_to ?? "",
  network: r.network ?? "",
  status: r.status as X402PaymentStatus,
  ...(r.hcs_seq !== null ? { hcsSeq: Number(r.hcs_seq) } : {}),
  createdAt: r.created_at.toISOString(),
});

/**
 * Inserts a payment. A take that does not exist (yet) is stored as NULL rather than failing the FK; a payment with a tx id that is
 * already recorded for the direction is a replay and returns `inserted: false` with the existing id.
 */
export async function recordPayment(db: Queryable, p: X402Payment): Promise<{ id: number; inserted: boolean }> {
  const res = await db.query<{ id: string }>(
    `INSERT INTO x402_payments (take_id, endpoint, amount, token, tx_id, direction, status, usd, asset_id, payer, pay_to, network, hcs_seq)
     VALUES ((SELECT id FROM takes WHERE id = $1), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT (direction, tx_id) WHERE tx_id IS NOT NULL DO NOTHING
     RETURNING id`,
    [p.takeId ?? null, p.endpoint, p.amount, p.token, p.txId ?? null, p.direction, p.status, p.usd, p.assetId, p.payer ?? null, p.payTo, p.network, p.hcsSeq ?? null],
  );
  if (res.rows[0]) return { id: Number(res.rows[0].id), inserted: true };
  const existing = await db.query<{ id: string }>("SELECT id FROM x402_payments WHERE direction = $1 AND tx_id = $2", [p.direction, p.txId]);
  return { id: Number(existing.rows[0]?.id ?? 0), inserted: false };
}

export async function setPaymentHcsSeq(db: Queryable, id: number, seq: number): Promise<void> {
  await db.query("UPDATE x402_payments SET hcs_seq = $2 WHERE id = $1", [id, seq]);
}

export async function listPayments(db: Queryable, filter: { takeId?: string; direction?: X402Direction } = {}): Promise<StoredPayment[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.takeId) where.push(`take_id = $${params.push(filter.takeId)}`);
  if (filter.direction) where.push(`direction = $${params.push(filter.direction)}`);
  const res = await db.query<Row>(`SELECT * FROM x402_payments ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id`, params);
  return res.rows.map(fromRow);
}

/** USD spent on data for a take (buy side), for the post-mortem and the take view. */
export async function dataSpendUsd(db: Queryable, takeId: string): Promise<number> {
  const res = await db.query<{ total: string }>("SELECT COALESCE(SUM(usd), 0)::text AS total FROM x402_payments WHERE take_id = $1 AND direction = 'buy'", [takeId]);
  return Number(res.rows[0]?.total ?? 0);
}
