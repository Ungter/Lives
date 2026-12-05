// Approval persistence: Postgres (migration 032) and an in-memory twin for tests that need no database.
import type { Db } from "../db/client.js";
import { ApprovalPayloadSchema, type ApprovalFilter, type ApprovalRecord, type ApprovalStatus, type ApprovalStore, type NewApproval } from "./types.js";

/** Approvals of vault owner actions (N8) have no take: `scope` ('vault:<address>') is stored instead and read back as the takeId. */
const isScope = (takeId: string): boolean => takeId.startsWith("vault:");

interface Row {
  id: string;
  take_id: string | null;
  scope: string | null;
  step_id: string;
  idempotency_key: string;
  schedule_id: string | null;
  inner_tx_hash: string;
  status: ApprovalStatus;
  dry_run: boolean;
  payload: unknown;
  executed_timestamp: string | null;
  resolved_reason: string | null;
  resumed_at: Date | null;
  created_at: Date;
  expires_at: Date;
  resolved_at: Date | null;
}

const iso = (d: Date | null): string | undefined => (d ? d.toISOString() : undefined);

function toRecord(r: Row): ApprovalRecord {
  return {
    id: r.id,
    takeId: (r.take_id ?? r.scope)!,
    stepId: r.step_id,
    idempotencyKey: r.idempotency_key,
    ...(r.schedule_id ? { scheduleId: r.schedule_id } : {}),
    innerTxHash: r.inner_tx_hash,
    status: r.status,
    dryRun: r.dry_run,
    payload: ApprovalPayloadSchema.parse(r.payload),
    ...(r.executed_timestamp ? { executedTimestamp: r.executed_timestamp } : {}),
    ...(r.resolved_reason ? { resolvedReason: r.resolved_reason } : {}),
    createdAt: r.created_at.toISOString(),
    expiresAt: r.expires_at.toISOString(),
    ...(r.resolved_at ? { resolvedAt: iso(r.resolved_at) } : {}),
    ...(r.resumed_at ? { resumedAt: iso(r.resumed_at) } : {}),
  };
}

export function createPgApprovalStore(db: Db): ApprovalStore {
  const one = async (sql: string, params: unknown[]): Promise<ApprovalRecord | undefined> => {
    const { rows } = await db.query<Row>(sql, params);
    return rows[0] ? toRecord(rows[0]) : undefined;
  };
  return {
    async insert(i) {
      const created = await one(
        `INSERT INTO approvals (id, take_id, scope, step_id, idempotency_key, schedule_id, inner_tx_hash, dry_run, payload, created_at, expires_at)
         VALUES ($1, $2, $11, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)
         ON CONFLICT DO NOTHING
         RETURNING *`,
        [i.id, isScope(i.takeId) ? null : i.takeId, i.stepId, i.idempotencyKey, i.scheduleId ?? null, i.innerTxHash, i.dryRun, JSON.stringify(i.payload), i.createdAt, i.expiresAt, isScope(i.takeId) ? i.takeId : null],
      );
      if (created) return { record: created, created: true };
      const active = await one("SELECT * FROM approvals WHERE idempotency_key = $1 AND status IN ('pending', 'executed') ORDER BY created_at DESC LIMIT 1", [i.idempotencyKey]);
      if (!active) throw new Error(`approval ${i.id} was neither inserted nor found (idempotency key ${i.idempotencyKey})`);
      return { record: active, created: false };
    },
    get: (id) => one("SELECT * FROM approvals WHERE id = $1", [id]),
    async list(f: ApprovalFilter = {}) {
      const where: string[] = [];
      const params: unknown[] = [];
      if (f.takeId) where.push(isScope(f.takeId) ? `scope = $${params.push(f.takeId)}` : `take_id = $${params.push(f.takeId)}`);
      if (f.status) where.push(`status = $${params.push(f.status)}`);
      if (f.unresumed) where.push("status <> 'pending' AND resumed_at IS NULL AND NOT dry_run");
      const limit = Math.min(Math.max(f.limit ?? 100, 1), 500);
      const { rows } = await db.query<Row>(`SELECT * FROM approvals ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, id LIMIT ${limit}`, params);
      return rows.map(toRecord);
    },
    async countForKey(key) {
      const { rows } = await db.query<{ n: string }>("SELECT count(*) AS n FROM approvals WHERE idempotency_key = $1", [key]);
      return Number(rows[0]?.n ?? 0);
    },
    resolve: (id, status, p) =>
      one(
        `UPDATE approvals SET status = $2, resolved_reason = $3, executed_timestamp = COALESCE($4, executed_timestamp), resolved_at = $5
          WHERE id = $1 AND status = 'pending' RETURNING *`,
        [id, status, p.reason ?? null, p.executedTimestamp ?? null, p.at],
      ),
    setSchedule: (id, p) =>
      one(
        `UPDATE approvals
            SET schedule_id = $2, dry_run = false, payload = CASE WHEN $3::text IS NULL THEN payload ELSE jsonb_set(payload, '{scheduleTxId}', to_jsonb($3::text)) END
          WHERE id = $1 AND status = 'pending' RETURNING *`,
        [id, p.scheduleId, p.scheduleTxId ?? null],
      ),
    async markResumed(id, at) {
      await db.query("UPDATE approvals SET resumed_at = $2 WHERE id = $1 AND resumed_at IS NULL", [id, at]);
    },
    setSignatures: (id, progress) =>
      one("UPDATE approvals SET payload = jsonb_set(payload, '{signatures}', $2::jsonb) WHERE id = $1 RETURNING *", [id, JSON.stringify(progress)]),
  };
}

export interface MemoryApprovalStore extends ApprovalStore {
  /** Test access: every record in insertion order. */
  all(): ApprovalRecord[];
}

export function createMemoryApprovalStore(): MemoryApprovalStore {
  const rows: ApprovalRecord[] = [];
  const find = (id: string) => rows.find((r) => r.id === id);
  return {
    all: () => rows.map((r) => ({ ...r })),
    async insert(i: NewApproval) {
      const active = rows.find((r) => r.idempotencyKey === i.idempotencyKey && (r.status === "pending" || r.status === "executed"));
      if (active) return { record: { ...active }, created: false };
      const record: ApprovalRecord = {
        id: i.id,
        takeId: i.takeId,
        stepId: i.stepId,
        idempotencyKey: i.idempotencyKey,
        ...(i.scheduleId ? { scheduleId: i.scheduleId } : {}),
        innerTxHash: i.innerTxHash,
        status: "pending",
        dryRun: i.dryRun,
        payload: i.payload,
        createdAt: i.createdAt,
        expiresAt: i.expiresAt,
      };
      rows.push(record);
      return { record: { ...record }, created: true };
    },
    async get(id) {
      const r = find(id);
      return r ? { ...r } : undefined;
    },
    async list(f: ApprovalFilter = {}) {
      return rows
        .filter((r) => (!f.takeId || r.takeId === f.takeId) && (!f.status || r.status === f.status) && (!f.unresumed || (r.status !== "pending" && !r.resumedAt && !r.dryRun)))
        .map((r) => ({ ...r }))
        .reverse()
        .slice(0, Math.min(Math.max(f.limit ?? 100, 1), 500));
    },
    async countForKey(key) {
      return rows.filter((r) => r.idempotencyKey === key).length;
    },
    async resolve(id, status, p) {
      const r = find(id);
      if (!r || r.status !== "pending") return undefined;
      r.status = status;
      r.resolvedAt = p.at;
      if (p.reason) r.resolvedReason = p.reason;
      if (p.executedTimestamp) r.executedTimestamp = p.executedTimestamp;
      return { ...r };
    },
    async setSchedule(id, p) {
      const r = find(id);
      if (!r || r.status !== "pending") return undefined;
      r.scheduleId = p.scheduleId;
      r.dryRun = false;
      if (p.scheduleTxId) r.payload = { ...r.payload, scheduleTxId: p.scheduleTxId };
      return { ...r };
    },
    async markResumed(id, at) {
      const r = find(id);
      if (r && !r.resumedAt) r.resumedAt = at;
    },
    async setSignatures(id, progress) {
      const r = find(id);
      if (!r) return undefined;
      r.payload = { ...r.payload, signatures: progress };
      return { ...r };
    },
  };
}
