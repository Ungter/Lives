// Postgres persistence for the evidence graph: graph_nodes (current state), graph_ops (append-only op log), conviction_history.
import { withTransaction, type Db, type DbClient, type Queryable } from "../../db/client.js";
import type { GraphEvents } from "../../shared/ports.js";
import {
  GraphNodeSchema,
  type GraphNode,
  type GraphOp,
  type GraphState,
} from "../../shared/schemas.js";
import { applyGraphOps, emptyGraphState, type ApplyGraphOpsResult } from "./graph.js";

export const DEFAULT_CONVICTION = 0.5;

interface NodeRow {
  node_id: string;
  type: string;
  content: string;
  source: unknown;
  status: string;
  visible: boolean;
  parents: string[];
  meta: unknown;
  created_at: Date;
}

function nodeFromRow(takeId: string, row: NodeRow): GraphNode {
  return GraphNodeSchema.parse({
    id: row.node_id,
    takeId,
    type: row.type,
    content: row.content,
    source: row.source ?? undefined,
    status: row.status,
    visible: row.visible,
    parents: row.parents,
    meta: row.meta ?? {},
    createdAt: row.created_at.toISOString(),
  });
}

export async function latestConviction(db: Queryable, takeId: string): Promise<number | undefined> {
  const res = await db.query<{ value: string }>("SELECT value FROM conviction_history WHERE take_id = $1 ORDER BY id DESC LIMIT 1", [takeId]);
  return res.rows[0] ? Number(res.rows[0].value) : undefined;
}

/** Current graph for a take: nodes, edges derived from `parents` (relations restored from the op log) and the latest conviction. */
export async function loadGraphState(db: Queryable, takeId: string): Promise<GraphState> {
  // Sequential: `db` may be a single transaction client, which cannot run queries concurrently.
  const nodes = await db.query<NodeRow>(
    "SELECT node_id, type, content, source, status, visible, parents, meta, created_at FROM graph_nodes WHERE take_id = $1",
    [takeId],
  );
  const links = await db.query<{ op: { from: string; to: string; relation?: string } }>(
    "SELECT op FROM graph_ops WHERE take_id = $1 AND applied AND op->>'op' = 'link' ORDER BY id",
    [takeId],
  );
  const conviction = await latestConviction(db, takeId);
  const state = emptyGraphState(takeId, conviction ?? DEFAULT_CONVICTION);
  for (const row of nodes.rows) state.nodes[row.node_id] = nodeFromRow(takeId, row);
  const relations = new Map<string, string>();
  for (const { op } of links.rows) if (op.relation) relations.set(`${op.from}>${op.to}`, op.relation);
  for (const node of Object.values(state.nodes)) {
    for (const from of node.parents) {
      const relation = relations.get(`${from}>${node.id}`);
      state.edges.push(relation ? { from, to: node.id, relation } : { from, to: node.id });
    }
  }
  return state;
}

export interface PersistResult extends ApplyGraphOpsResult {
  /** Nodes added or changed by the applied ops (what the UI needs to redraw). */
  changed: GraphNode[];
  removed: string[];
}

export interface PersistOptions {
  events?: GraphEvents;
  now?: Date;
}

async function upsertNode(client: DbClient, node: GraphNode): Promise<void> {
  await client.query(
    `INSERT INTO graph_nodes (take_id, node_id, type, content, source, status, visible, parents, meta, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8::text[],$9::jsonb, COALESCE($10::timestamptz, now()), now())
     ON CONFLICT (take_id, node_id) DO UPDATE SET
       content = EXCLUDED.content, source = EXCLUDED.source, status = EXCLUDED.status, visible = EXCLUDED.visible,
       parents = EXCLUDED.parents, meta = EXCLUDED.meta, updated_at = now()`,
    [
      node.takeId,
      node.id,
      node.type,
      node.content,
      node.source ? JSON.stringify(node.source) : null,
      node.status,
      node.visible,
      node.parents,
      JSON.stringify(node.meta),
      node.createdAt ?? null,
    ],
  );
}

/**
 * Applies ops to the stored graph in one transaction: upserts changed nodes, deletes removed ones, appends every op (applied or rejected)
 * to graph_ops, then publishes a `graph_ops` event. Serialized per take with an advisory lock.
 */
export async function persistGraphOps(
  db: Db,
  takeId: string,
  ops: readonly GraphOp[] | ((state: GraphState) => readonly GraphOp[]),
  options: PersistOptions = {},
): Promise<PersistResult> {
  const now = options.now ?? new Date();
  const result = await withTransaction(db, async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`graph:${takeId}`]);
    const before = await loadGraphState(tx, takeId);
    // A builder runs inside the lock, so ids it derives from `before` cannot collide with a concurrent writer.
    const applied = applyGraphOps(before, typeof ops === "function" ? ops(before) : ops, { now: now.toISOString() });
    const changed: GraphNode[] = [];
    for (const [id, node] of Object.entries(applied.state.nodes)) {
      if (JSON.stringify(before.nodes[id]) !== JSON.stringify(node)) changed.push(node);
    }
    const removed = Object.keys(before.nodes).filter((id) => !(id in applied.state.nodes));
    for (const node of changed) await upsertNode(tx, node);
    // parents of surviving nodes changed through `remove` are included in `changed` already
    if (removed.length > 0) await tx.query("DELETE FROM graph_nodes WHERE take_id = $1 AND node_id = ANY($2::text[])", [takeId, removed]);
    for (const op of applied.applied) await tx.query("INSERT INTO graph_ops (take_id, op, applied) VALUES ($1, $2::jsonb, true)", [takeId, JSON.stringify(op)]);
    for (const r of applied.rejected) {
      await tx.query("INSERT INTO graph_ops (take_id, op, applied, reject_reason) VALUES ($1, $2::jsonb, false, $3)", [takeId, JSON.stringify(r.op), r.reason]);
    }
    return { ...applied, changed, removed } satisfies PersistResult;
  });
  if (options.events && result.applied.length > 0) {
    options.events.publish(takeId, { kind: "graph_ops", takeId, ts: now.toISOString(), ops: result.applied, nodes: result.changed });
  }
  return result;
}

/** Appends a conviction reading (value in [0,1]) to conviction_history. */
export async function recordConviction(db: Queryable, takeId: string, value: number, delta: number, findingId?: string): Promise<void> {
  await db.query("INSERT INTO conviction_history (take_id, value, delta, finding_id) VALUES ($1, $2, $3, $4)", [takeId, value, delta, findingId ?? null]);
}

export async function convictionSeries(db: Queryable, takeId: string): Promise<{ value: number; delta: number; findingId?: string; at: string }[]> {
  const res = await db.query<{ value: string; delta: string; finding_id: string | null; created_at: Date }>(
    "SELECT value, delta, finding_id, created_at FROM conviction_history WHERE take_id = $1 ORDER BY id",
    [takeId],
  );
  return res.rows.map((r) => ({ value: Number(r.value), delta: Number(r.delta), ...(r.finding_id ? { findingId: r.finding_id } : {}), at: r.created_at.toISOString() }));
}
