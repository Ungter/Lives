// Persisted agent steps (migration 038): GET /takes/:id/activity reads them; the take page shows the latest runs.
import type { Queryable } from "../db/client.js";
import { AgentStepSchema, type AgentStep } from "../shared/schemas.js";
import type { StepSink } from "./activity.js";

export interface ActivityStore {
  /** Upsert; a finished step is never overwritten by a stale "running" write. */
  save(step: AgentStep): Promise<void>;
  /** The take's steps, oldest first, the latest `limit`. */
  list(takeId: string, limit?: number): Promise<AgentStep[]>;
}

export function createPgActivityStore(db: Queryable): ActivityStore {
  return {
    async save(step) {
      await db.query(
        `INSERT INTO agent_steps (id, run_id, take_id, seq, parent_id, ts, phase, kind, title, summary, tool, status, duration_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         ON CONFLICT (id) DO UPDATE SET
           take_id = COALESCE(EXCLUDED.take_id, agent_steps.take_id), title = EXCLUDED.title, summary = EXCLUDED.summary,
           tool = EXCLUDED.tool, status = EXCLUDED.status, duration_ms = EXCLUDED.duration_ms, updated_at = now()
         WHERE agent_steps.status = 'running'`,
        [
          step.id,
          step.runId,
          step.takeId ?? null,
          step.seq,
          step.parentId ?? null,
          step.ts,
          step.phase,
          step.kind,
          step.title,
          step.summary ?? null,
          step.tool ? JSON.stringify(step.tool) : null,
          step.status,
          step.durationMs ?? null,
        ],
      );
    },
    async list(takeId, limit = 200) {
      const { rows } = await db.query<Record<string, unknown>>(
        `SELECT * FROM (SELECT * FROM agent_steps WHERE take_id = $1 ORDER BY ts DESC, seq DESC LIMIT $2) recent ORDER BY ts ASC, seq ASC`,
        [takeId, Math.min(Math.max(1, limit), 1_000)],
      );
      return rows.map((r) =>
        AgentStepSchema.parse({
          id: r.id,
          runId: r.run_id,
          ...(r.take_id ? { takeId: r.take_id } : {}),
          seq: r.seq,
          ...(r.parent_id ? { parentId: r.parent_id } : {}),
          ts: (r.ts as Date).toISOString(),
          phase: r.phase,
          kind: r.kind,
          title: r.title,
          ...(r.summary ? { summary: r.summary } : {}),
          ...(r.tool ? { tool: r.tool } : {}),
          status: r.status,
          ...(r.duration_ms !== null && r.duration_ms !== undefined ? { durationMs: r.duration_ms } : {}),
        }),
      );
    },
  };
}

export function createMemoryActivityStore(): ActivityStore & { all(): AgentStep[] } {
  const steps = new Map<string, AgentStep>();
  return {
    async save(step) {
      const prev = steps.get(step.id);
      if (prev && prev.status !== "running") return;
      steps.set(step.id, { ...step, ...(step.takeId ?? prev?.takeId ? { takeId: step.takeId ?? prev?.takeId } : {}) });
    },
    async list(takeId, limit = 200) {
      const mine = [...steps.values()].filter((s) => s.takeId === takeId).sort((a, b) => a.ts.localeCompare(b.ts) || a.seq - b.seq);
      return mine.slice(-limit);
    },
    all: () => [...steps.values()],
  };
}

/**
 * A sink that persists steps without blocking the run: writes are chained (a step's "done" never lands before its "running") and a
 * failed write is reported to `onError`, never thrown into the agent.
 */
export function persistingSink(store: ActivityStore, onError: (err: unknown) => void = () => undefined): StepSink & { flush(): Promise<void> } {
  let chain: Promise<void> = Promise.resolve();
  const sink = ((step: AgentStep) => {
    chain = chain.then(() => store.save(step)).catch(onError);
  }) as StepSink & { flush(): Promise<void> };
  sink.flush = () => chain;
  return sink;
}
