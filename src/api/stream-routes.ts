// Streaming agent runs: POST /takes/stream, /takes/:id/clarify/stream, /takes/:id/confirm/stream answer with server-sent events:
// `run` {runId, takeId?}, `step` (AgentStep, re-sent on every change: upsert by id), `ping` (keep-alive), then `outcome` (the same
// body the plain route returns) or `error` {error: {code, message, details?, status}}. Every step is also published on the take's
// event bus (GET /takes/:id/events, kind agent_step) and persisted (GET /takes/:id/activity). The body is validated before the
// stream opens, so a bad request is a normal JSON 400. A client that disconnects does not stop the run.
import type { Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { ZodError } from "zod";
import { createActivity, withActivity, type StepSink } from "../agent/activity.js";
import { persistingSink, type ActivityStore } from "../agent/activity-store.js";
import type { Logger } from "../lib/log.js";
import type { GraphEvents } from "../shared/ports.js";
import { ApiError, zodDetails } from "./errors.js";

export interface RunDeps {
  events: GraphEvents;
  activity?: ActivityStore;
  logger: Logger;
  heartbeatMs: number;
}

export interface StreamRouteDeps extends RunDeps {
  /** Validates the request and returns the run; throws (ApiError / ZodError) for a bad request before anything streams. */
  compose(c: Context): Promise<() => Promise<unknown>>;
  clarify(c: Context): Promise<{ takeId: string; run: () => Promise<unknown> }>;
  confirm(c: Context): Promise<{ takeId: string; run: () => Promise<unknown> }>;
  /** The take id of the request after checking the caller owns the take. */
  takeIdOf(c: Context): Promise<string>;
}

export function errorBody(err: unknown, logger?: Logger): { code: string; message: string; details?: unknown; status: number } {
  if (err instanceof ApiError) return { code: err.code, message: err.message, ...(err.details !== undefined ? { details: err.details } : {}), status: err.status };
  if (err instanceof ZodError) return { code: "validation_error", message: "request validation failed", details: zodDetails(err), status: 400 };
  logger?.error("agent run failed", err);
  return { code: "internal_error", message: "internal error", status: 500 };
}

/** The sinks every run gets: the take's event bus and the activity store (when configured). */
export function runSinks(deps: RunDeps): { sinks: StepSink[]; flush(): Promise<void> } {
  const bus: StepSink = (step) => {
    if (step.takeId) deps.events.publish(step.takeId, { kind: "agent_step", takeId: step.takeId, ts: step.ts, step });
  };
  const store = deps.activity ? persistingSink(deps.activity, (err) => deps.logger.warn("agent step not persisted", { err: String(err) })) : undefined;
  return { sinks: store ? [bus, store] : [bus], flush: async () => store?.flush() };
}

/** Runs `run` as a recorded agent run without streaming (the plain JSON routes). */
export async function recordedRun<T>(deps: RunDeps, takeId: string | undefined, run: () => Promise<T>): Promise<T> {
  const { sinks, flush } = runSinks(deps);
  const activity = createActivity({ ...(takeId ? { takeId } : {}), sinks });
  try {
    return await withActivity(activity, run);
  } finally {
    await flush();
  }
}

export function streamRun(c: Context, deps: RunDeps, takeId: string | undefined, run: () => Promise<unknown>): Response {
  c.header("X-Accel-Buffering", "no");
  return streamSSE(c, async (stream) => {
    let chain: Promise<void> = Promise.resolve();
    let open = true;
    stream.onAbort(() => {
      open = false;
    });
    const write = (event: string, data: unknown): void => {
      chain = chain.then(() => (open ? stream.writeSSE({ event, data: JSON.stringify(data) }) : undefined)).catch(() => undefined);
    };
    const { sinks, flush } = runSinks(deps);
    const activity = createActivity({ ...(takeId ? { takeId } : {}), sinks: [(step) => write("step", step), ...sinks] });
    write("run", { runId: activity.runId, ...(takeId ? { takeId } : {}) });
    const heartbeat = setInterval(() => write("ping", {}), deps.heartbeatMs);
    try {
      write("outcome", await withActivity(activity, run));
    } catch (err) {
      write("error", { error: errorBody(err, deps.logger) });
    } finally {
      clearInterval(heartbeat);
      await chain;
      await flush();
    }
  });
}

export function registerStreamRoutes(app: Hono, deps: StreamRouteDeps): void {
  app.post("/takes/stream", async (c) => streamRun(c, deps, undefined, await deps.compose(c)));
  app.post("/takes/:id/clarify/stream", async (c) => {
    const { takeId, run } = await deps.clarify(c);
    return streamRun(c, deps, takeId, run);
  });
  app.post("/takes/:id/confirm/stream", async (c) => {
    const { takeId, run } = await deps.confirm(c);
    return streamRun(c, deps, takeId, run);
  });
  app.get("/takes/:id/activity", async (c) => {
    const takeId = await deps.takeIdOf(c);
    const raw = Number(c.req.query("limit") ?? 200);
    const limit = Number.isInteger(raw) && raw > 0 ? Math.min(raw, 1_000) : 200;
    return c.json({ steps: deps.activity ? await deps.activity.list(takeId, limit) : [] });
  });
}
