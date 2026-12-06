// Postgres TakeRepo over the 001_init tables.
//
// 001_init has no columns for the intake bookkeeping (entry condition, open clarification questions, approval state), so it is kept as
// one JSON document per take in `watcher_state` under key `api:intake:<takeId>` (the free-form cursor store). A dedicated
// `take_intake` table would be cleaner (see "Needs from others" in the lane E report); only this file needs to change for it.
import { withTransaction, type Db, type Queryable } from "../db/client.js";
import {
  GraphNodeSchema,
  KillConditionSchema,
  LegSchema,
  PlanSchema,
  ThesisSchema,
  type GraphNode,
  type Leg,
  type TakeStatus,
} from "../shared/schemas.js";
import { z } from "zod";
import { SkepticStateSchema } from "../agent/skeptic/schema.js";
import { deriveEdges, type AutonomyLevel, type CompiledTake, type NewTake, type TakeRepo } from "./repo.js";
import { emptyIntake, TriggerConditionSchema, type ExecutionRecord, type GraphEdge, type Intake, type KillConditionRecord, type TakeRecord } from "./types.js";

const IntakeSchema = z.object({
  condition: TriggerConditionSchema.optional(),
  questions: z.array(z.string()).default([]),
  clarifications: z.array(z.string()).default([]),
  approval: z.enum(["none", "awaiting_approval", "approved"]).default("none"),
  rejectedReason: z.string().optional(),
  skeptic: SkepticStateSchema.optional(),
  checkIntervalSec: z.number().int().positive().optional(),
});

const intakeKey = (takeId: string) => `api:intake:${takeId}`;
const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());
const num = (v: unknown): number => Number(v);

interface TakeRow {
  id: string;
  user_id: string;
  source: "app" | "x";
  text: string;
  status: TakeStatus;
  hcs_topic: string | null;
  network: "testnet" | "mainnet";
  amount_usd: string;
  risk_dial_override: number | null;
  plan: unknown;
  created_at: Date;
  updated_at: Date;
  closed_at: Date | null;
}

interface LegRow {
  id: string;
  venue: string;
  action: string;
  asset: string;
  weight: string;
  amount_usd: string | null;
  reason: string | null;
  gains_if_right: string | null;
  entry_amounts: unknown;
  exit_route: unknown;
  step_ids: string[];
  status: string;
}

function legFromRow(row: LegRow): Leg {
  return LegSchema.parse({
    id: row.id,
    venue: row.venue,
    action: row.action,
    asset: row.asset,
    weight: num(row.weight),
    amountUsd: row.amount_usd === null ? undefined : num(row.amount_usd),
    reason: row.reason ?? "(none recorded)",
    gainsIfRight: row.gains_if_right ?? "(none recorded)",
    exitRoute: row.exit_route ?? undefined,
    stepIds: row.step_ids,
    status: row.status,
    entryAmounts: row.entry_amounts ?? undefined,
  });
}

export function createPgTakeRepo(db: Db): TakeRepo {
  // The entry condition lives in conditional_triggers (migration 030). watcher_state still holds the rest of the intake document, and
    // entries written before the migration (condition inside the document) are read as a fallback when no trigger row exists.
    async function readIntake(q: Queryable, takeId: string): Promise<Intake> {
    const { rows } = await q.query<{ value: unknown }>("SELECT value FROM watcher_state WHERE key = $1", [intakeKey(takeId)]);
    const parsed = rows[0] ? IntakeSchema.safeParse(rows[0].value) : undefined;
      const intake = parsed?.success ? parsed.data : emptyIntake();
    const trig = await q.query<{ pair: string; op: "<" | ">"; level: string; expires_at: Date | null; state: string }>(
        "SELECT pair, op, level, expires_at, state FROM conditional_triggers WHERE take_id = $1",
        [takeId],
      );
      const row = trig.rows[0];
      if (!row) return intake;
    // A fired trigger has no condition any more (the take opened or awaits approval).
      if (row.state === "fired") return { ...intake, condition: undefined };
    return { ...intake, condition: { pair: row.pair, op: row.op, level: num(row.level), ...(row.expires_at ? { expiresAt: iso(row.expires_at) } : {}) } };
  }

  async function writeIntake(q: Queryable, takeId: string, intake: Intake): Promise<void> {
    const { condition, ...rest } = intake;
    await q.query(
      `INSERT INTO watcher_state (key, value) VALUES ($1, $2::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [intakeKey(takeId), JSON.stringify(rest)],
    );
    if (condition) {
      await q.query(
        `INSERT INTO conditional_triggers (take_id, pair, op, level, expires_at) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (take_id) DO UPDATE SET pair = EXCLUDED.pair, op = EXCLUDED.op, level = EXCLUDED.level,
           expires_at = EXCLUDED.expires_at, updated_at = now() WHERE conditional_triggers.state IN ('pending', 'armed')`,
        [takeId, condition.pair, condition.op, condition.level, condition.expiresAt ?? null],
      );
    } else {
      // The condition was cleared: it fired (cancel/expire/reject transitions have already left the active states).
      await q.query("UPDATE conditional_triggers SET state = 'fired', fired_at = now(), updated_at = now() WHERE take_id = $1 AND state IN ('pending', 'armed')", [takeId]);
    }
  }

  return {
    async ensureUser(userId) {
      await db.query("INSERT INTO users (id) VALUES ($1) ON CONFLICT (id) DO NOTHING", [userId]);
      const { rows } = await db.query<{ autonomy_level: AutonomyLevel }>("SELECT autonomy_level FROM users WHERE id = $1", [userId]);
      return { autonomyLevel: rows[0]?.autonomy_level ?? "threshold" };
    },

    async insertTake(take: NewTake) {
      await withTransaction(db, async (tx) => {
        await tx.query(
          `INSERT INTO takes (id, user_id, source, text, status, network, amount_usd, risk_dial_override, source_post_id)
           VALUES ($1, $2, $8, $3, $4, $5, $6, $7, $9)`,
          [take.id, take.userId, take.text, take.status ?? "draft", take.network, take.amountUsd, take.riskDialOverride ?? null, take.source ?? "app", take.postId ?? null],
        );
        await writeIntake(tx, take.id, take.intake);
      });
    },

    async saveCompiled(takeId, c: CompiledTake) {
      await withTransaction(db, async (tx) => {
        await tx.query("INSERT INTO theses (take_id, json, hash) VALUES ($1, $2::jsonb, $3) ON CONFLICT (take_id, hash) DO NOTHING", [
          takeId,
          JSON.stringify(c.thesis),
          c.thesisHash,
        ]);
        await tx.query("DELETE FROM kill_conditions WHERE take_id = $1", [takeId]);
        for (const condition of c.killConditions) {
          await tx.query("INSERT INTO kill_conditions (take_id, kind, params, enforcement) VALUES ($1, $2, $3::jsonb, 'offchain')", [
            takeId,
            condition.kind,
            JSON.stringify(condition),
          ]);
        }
        await tx.query("DELETE FROM legs WHERE take_id = $1", [takeId]);
        for (const leg of c.legs) {
          await tx.query(
            `INSERT INTO legs (take_id, id, venue, action, asset, weight, amount_usd, reason, gains_if_right, entry_amounts, exit_route, step_ids, status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12, $13)`,
            [
              takeId,
              leg.id,
              leg.venue,
              leg.action,
              leg.asset,
              leg.weight,
              leg.amountUsd ?? null,
              leg.reason,
              leg.gainsIfRight,
              leg.entryAmounts ? JSON.stringify(leg.entryAmounts) : null,
              leg.exitRoute ? JSON.stringify(leg.exitRoute) : null,
              leg.stepIds,
              leg.status,
            ],
          );
        }
        await tx.query("UPDATE takes SET plan = $2::jsonb, updated_at = now() WHERE id = $1", [takeId, JSON.stringify(c.plan)]);
      });
    },

    async setIntake(takeId, intake) {
      await writeIntake(db, takeId, intake);
    },

    async setStatus(takeId, status) {
      await db.query(
        `UPDATE takes SET status = $2,
           closed_at = CASE WHEN $2 IN ('closed', 'rejected', 'expired') THEN COALESCE(closed_at, now()) ELSE closed_at END,
           updated_at = now()
         WHERE id = $1`,
        [takeId, status],
      );
        // Keep the conditional trigger in step with the take (only while it is still pending/armed).
      await db.query(
        `UPDATE conditional_triggers SET updated_at = now(), state = CASE $2::text
             WHEN 'armed' THEN 'armed' WHEN 'expired' THEN 'expired' WHEN 'rejected' THEN 'rejected'
             WHEN 'closed' THEN 'cancelled' WHEN 'open' THEN 'fired' WHEN 'partial' THEN 'fired' ELSE state END
         WHERE take_id = $1 AND state IN ('pending', 'armed')`,
        [takeId, status],
      );
    },

    async setHcsTopic(takeId, topicId) {
      await db.query("UPDATE takes SET hcs_topic = $2, updated_at = now() WHERE id = $1", [takeId, topicId]);
    },

    async getTake(takeId) {
      const { rows } = await db.query<TakeRow>("SELECT * FROM takes WHERE id = $1", [takeId]);
      const row = rows[0];
      if (!row) return undefined;
      const [thesisRows, legRows, intake] = await Promise.all([
        db.query<{ json: unknown; hash: string }>("SELECT json, hash FROM theses WHERE take_id = $1 ORDER BY created_at DESC LIMIT 1", [takeId]),
        db.query<LegRow>("SELECT * FROM legs WHERE take_id = $1 ORDER BY created_at, id", [takeId]),
        readIntake(db, takeId),
      ]);
      const thesis = thesisRows.rows[0] ? ThesisSchema.safeParse(thesisRows.rows[0].json) : undefined;
      const plan = row.plan ? PlanSchema.safeParse(row.plan) : undefined;
      const record: TakeRecord = {
        id: row.id,
        userId: row.user_id,
        source: row.source,
        text: row.text,
        status: row.status,
        network: row.network,
        amountUsd: num(row.amount_usd),
        riskDialOverride: row.risk_dial_override ?? undefined,
        hcsTopic: row.hcs_topic ?? undefined,
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
        closedAt: row.closed_at ? iso(row.closed_at) : undefined,
        thesis: thesis?.success ? thesis.data : undefined,
        thesisHash: thesis?.success ? thesisRows.rows[0]!.hash : undefined,
        plan: plan?.success ? plan.data : undefined,
        legs: legRows.rows.map(legFromRow),
        intake,
      };
      return record;
    },

    async listTakes(userId, { status, limit }) {
      const { rows } = await db.query<{
        id: string;
        text: string;
        status: TakeStatus;
        network: "testnet" | "mainnet";
        amount_usd: string;
        created_at: Date;
        closed_at: Date | null;
        direction: string | null;
        leg_count: number;
        approval: string | null;
      }>(
        `SELECT t.id, t.text, t.status, t.network, t.amount_usd, t.created_at, t.closed_at,
           (SELECT th.json->>'direction' FROM theses th WHERE th.take_id = t.id ORDER BY th.created_at DESC LIMIT 1) AS direction,
           (SELECT count(*)::int FROM legs l WHERE l.take_id = t.id) AS leg_count,
           (SELECT w.value->>'approval' FROM watcher_state w WHERE w.key = 'api:intake:' || t.id) AS approval
         FROM takes t
         WHERE t.user_id = $1 AND ($2::text IS NULL OR t.status = $2)
         ORDER BY t.created_at DESC
         LIMIT $3`,
        [userId, status ?? null, limit],
      );
      return rows.map((r) => ({
        id: r.id,
        text: r.text,
        status: r.status,
        displayStatus: r.approval === "awaiting_approval" ? "awaiting_approval" : r.status,
        network: r.network,
        amountUsd: num(r.amount_usd),
        direction: r.direction ?? undefined,
        legCount: r.leg_count,
        createdAt: iso(r.created_at),
        closedAt: r.closed_at ? iso(r.closed_at) : undefined,
      }));
    },

    async killConditions(takeId) {
      const { rows } = await db.query<{
        id: string;
        params: unknown;
        enforcement: "onchain" | "offchain";
        module_address: string | null;
        status: "active" | "triggered" | "cleared";
        triggered_at: Date | null;
      }>("SELECT id, params, enforcement, module_address, status, triggered_at FROM kill_conditions WHERE take_id = $1 ORDER BY id", [takeId]);
      const out: KillConditionRecord[] = [];
      for (const r of rows) {
        const condition = KillConditionSchema.safeParse(r.params);
        if (!condition.success) continue;
        out.push({
          id: String(r.id),
          condition: condition.data,
          enforcement: r.enforcement,
          status: r.status,
          moduleAddress: r.module_address ?? undefined,
          triggeredAt: r.triggered_at ? iso(r.triggered_at) : undefined,
        });
      }
      return out;
    },

    async executions(takeId) {
      const { rows } = await db.query<{
        step_id: string;
        kind: ExecutionRecord["kind"];
        status: string;
        tx_id: string | null;
        dry_run: boolean;
        receipt: unknown;
        error: string | null;
        created_at: Date;
      }>("SELECT step_id, kind, status, tx_id, dry_run, receipt, error, created_at FROM executions WHERE take_id = $1 ORDER BY id", [takeId]);
      return rows.map((r) => ({
        stepId: r.step_id,
        kind: r.kind,
        status: r.status,
        txId: r.tx_id ?? undefined,
        dryRun: r.dry_run,
        error: r.error ?? undefined,
        receipt: r.receipt ?? undefined,
        createdAt: iso(r.created_at),
      }));
    },

    async graph(takeId) {
      const [nodeRows, opRows, histRows] = await Promise.all([
        db.query<{
          node_id: string;
          type: string;
          content: string;
          source: unknown;
          status: string;
          visible: boolean;
          parents: string[];
          meta: unknown;
          created_at: Date;
        }>("SELECT node_id, type, content, source, status, visible, parents, meta, created_at FROM graph_nodes WHERE take_id = $1 ORDER BY created_at, node_id", [takeId]),
        db.query<{ op: unknown }>("SELECT op FROM graph_ops WHERE take_id = $1 AND applied ORDER BY id", [takeId]),
        db.query<{ value: string; delta: string; finding_id: string | null; created_at: Date }>(
          "SELECT value, delta, finding_id, created_at FROM conviction_history WHERE take_id = $1 ORDER BY id DESC LIMIT 200",
          [takeId],
        ),
      ]);
      const nodes: GraphNode[] = [];
      for (const r of nodeRows.rows) {
        const parsed = GraphNodeSchema.safeParse({
          id: r.node_id,
          takeId,
          type: r.type,
          content: r.content,
          source: r.source ?? undefined,
          status: r.status,
          visible: r.visible,
          parents: r.parents,
          meta: r.meta ?? {},
          createdAt: iso(r.created_at),
        });
        if (parsed.success) nodes.push(parsed.data);
      }
      const links: GraphEdge[] = [];
      for (const r of opRows.rows) {
        const op = r.op as { op?: string; from?: string; to?: string; relation?: string } | null;
        if (op?.op === "link" && op.from && op.to) links.push({ from: op.from, to: op.to, relation: op.relation });
      }
      const history = histRows.rows
        .map((r) => ({ value: num(r.value), delta: num(r.delta), findingId: r.finding_id ?? undefined, at: iso(r.created_at) }))
        .reverse();
      return {
        nodes: nodes.filter((n) => n.visible),
        edges: deriveEdges(nodes, links),
        conviction: history.at(-1)?.value ?? 0.5,
        history,
      };
    },

    async localHcs(takeId) {
      const { rows } = await db.query<{ topic: string; seq: string; type: string; hash: string; dry_run: boolean; envelope: unknown; created_at: Date }>(
        "SELECT topic, seq, type, hash, dry_run, envelope, created_at FROM hcs_messages WHERE take_id = $1 ORDER BY id",
        [takeId],
      );
      return rows.map((r) => ({
        topic: r.topic,
        seq: num(r.seq),
        type: r.type,
        hash: r.hash,
        dryRun: r.dry_run,
        envelope: r.envelope ?? undefined,
        createdAt: iso(r.created_at),
      }));
    },
  };
}
