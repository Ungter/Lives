// Persistence of conditional triggers (table conditional_triggers, migration 030) plus an in-memory twin for tests and database-free runs.
import type { Db, Queryable } from "../db/client.js";
import { ACTIVE_STATES, MechanismSchema, TriggerStateSchema, type Mechanism, type TriggerSpec, type TriggerState } from "./spec.js";

export interface TriggerRow {
  takeId: string;
  spec: TriggerSpec;
  mechanism: Mechanism;
  state: TriggerState;
  intentId?: string;
  intentStatus?: string;
  /** The SODAX limit-order request as submitted (JSON). */
  intent?: Record<string, unknown>;
  detail?: string;
  createdAt: string;
}

export interface ConditionalStore {
  /** Creates the row when missing (the pg repo already writes it with the take's intake). */
  ensure(takeId: string, spec: TriggerSpec): Promise<void>;
  get(takeId: string): Promise<TriggerRow | undefined>;
  setMechanism(takeId: string, mechanism: Mechanism, detail?: string): Promise<void>;
  recordIntent(takeId: string, intent: { intentId: string; request: Record<string, unknown>; status: string }): Promise<void>;
  setIntentStatus(takeId: string, status: string): Promise<void>;
  /** Moves an active (pending/armed) trigger to `state`; true only for the caller that made the move (exactly-once fire/expire/cancel). */
  transition(takeId: string, state: TriggerState, detail?: string): Promise<boolean>;
  /** Armed triggers of a mechanism, oldest first. */
  listArmed(mechanism: Mechanism, network?: string): Promise<TriggerRow[]>;
}

interface PgRow {
  take_id: string;
  pair: string;
  op: "<" | ">";
  level: string;
  expires_at: Date | null;
  mechanism: string;
  state: string;
  intent_id: string | null;
  intent_status: string | null;
  intent: Record<string, unknown> | null;
  detail: string | null;
  created_at: Date;
}

function fromPg(r: PgRow): TriggerRow {
  return {
    takeId: r.take_id,
    spec: { pair: r.pair, op: r.op, level: Number(r.level), ...(r.expires_at ? { expiresAt: r.expires_at.toISOString() } : {}) },
    mechanism: MechanismSchema.parse(r.mechanism),
    state: TriggerStateSchema.parse(r.state),
    ...(r.intent_id ? { intentId: r.intent_id } : {}),
    ...(r.intent_status ? { intentStatus: r.intent_status } : {}),
    ...(r.intent ? { intent: r.intent } : {}),
    ...(r.detail ? { detail: r.detail } : {}),
    createdAt: r.created_at.toISOString(),
  };
}

export function createPgConditionalStore(db: Db | Queryable): ConditionalStore {
  const select = "SELECT c.* FROM conditional_triggers c";
  return {
    async ensure(takeId, spec) {
      await db.query(
        `INSERT INTO conditional_triggers (take_id, pair, op, level, expires_at) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (take_id) DO NOTHING`,
        [takeId, spec.pair, spec.op, spec.level, spec.expiresAt ?? null],
      );
    },
    async get(takeId) {
      const { rows } = await db.query<PgRow>(`${select} WHERE c.take_id = $1`, [takeId]);
      return rows[0] ? fromPg(rows[0]) : undefined;
    },
    async setMechanism(takeId, mechanism, detail) {
      await db.query("UPDATE conditional_triggers SET mechanism = $2, detail = COALESCE($3, detail), updated_at = now() WHERE take_id = $1", [takeId, mechanism, detail ?? null]);
    },
    async recordIntent(takeId, intent) {
      await db.query(
        "UPDATE conditional_triggers SET intent_id = $2, intent = $3::jsonb, intent_status = $4, updated_at = now() WHERE take_id = $1",
        [takeId, intent.intentId, JSON.stringify(intent.request), intent.status],
      );
    },
    async setIntentStatus(takeId, status) {
      await db.query("UPDATE conditional_triggers SET intent_status = $2, updated_at = now() WHERE take_id = $1", [takeId, status]);
    },
    async transition(takeId, state, detail) {
      const res = await db.query(
        `UPDATE conditional_triggers SET state = $2, detail = COALESCE($3, detail), updated_at = now(),
           fired_at = CASE WHEN $2::text = 'fired' THEN now() ELSE fired_at END
         WHERE take_id = $1 AND state = ANY($4::text[])`,
        [takeId, state, detail ?? null, ACTIVE_STATES],
      );
      return (res.rowCount ?? 0) > 0;
    },
    async listArmed(mechanism, network) {
      const { rows } = await db.query<PgRow>(
        `${select} JOIN takes t ON t.id = c.take_id
         WHERE c.state = 'armed' AND c.mechanism = $1 AND ($2::text IS NULL OR t.network = $2) ORDER BY c.created_at`,
        [mechanism, network ?? null],
      );
      return rows.map(fromPg);
    },
  };
}

/** In-memory store for tests and database-free runs. */
export function createMemoryConditionalStore(options: { now?: () => Date } = {}): ConditionalStore {
  const rows = new Map<string, TriggerRow>();
  const now = options.now ?? (() => new Date());
  const need = (id: string): TriggerRow => {
    const r = rows.get(id);
    if (!r) throw new Error(`no conditional trigger for take ${id}`);
    return r;
  };
  return {
    async ensure(takeId, spec) {
      if (!rows.has(takeId)) rows.set(takeId, { takeId, spec: structuredClone(spec), mechanism: "watcher", state: "pending", createdAt: now().toISOString() });
    },
    async get(takeId) {
      const r = rows.get(takeId);
      return r ? structuredClone(r) : undefined;
    },
    async setMechanism(takeId, mechanism, detail) {
      const r = need(takeId);
      r.mechanism = mechanism;
      if (detail) r.detail = detail;
    },
    async recordIntent(takeId, intent) {
      const r = need(takeId);
      r.intentId = intent.intentId;
      r.intent = structuredClone(intent.request);
      r.intentStatus = intent.status;
    },
    async setIntentStatus(takeId, status) {
      need(takeId).intentStatus = status;
    },
    async transition(takeId, state, detail) {
      const r = rows.get(takeId);
      if (!r || !ACTIVE_STATES.includes(r.state)) return false;
      r.state = state;
      if (detail) r.detail = detail;
      return true;
    },
    async listArmed(mechanism) {
      return [...rows.values()].filter((r) => r.state === "armed" && r.mechanism === mechanism).map((r) => structuredClone(r));
    },
  };
}
