// Agent activity (the web's live agent view): the phases, model turns and tool calls of one agent run, as AgentStep records.
// A run sets an Activity with `withActivity`; anything below it in the call stack (the service, the LLM harness, the tools) records
// steps through `activityStep` / `activityPhase` without the Activity being threaded through every signature (AsyncLocalStorage).
// Outside a run both are no-ops, so library code can always call them.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { AgentPhase, AgentStep, AgentStepKind } from "../shared/schemas.js";

export type StepSink = (step: AgentStep) => void;

export interface StepInput {
  kind: AgentStepKind;
  title: string;
  summary?: string;
  tool?: { name: string; input?: string; output?: string };
  /** Default: the enclosing phase. */
  phase?: AgentPhase;
}

export interface StepPatch {
  title?: string;
  summary?: string;
  tool?: { name: string; input?: string; output?: string };
}

export interface StepHandle {
  readonly id: string;
  update(patch: StepPatch): void;
  done(patch?: StepPatch): void;
  fail(error: unknown, patch?: StepPatch): void;
}

export interface Activity {
  readonly runId: string;
  readonly takeId: string | undefined;
  /** Binds the run to a take once its id exists (compose creates it); later steps carry it. */
  setTake(takeId: string): void;
  /** Every step recorded so far, latest state, in creation order. */
  steps(): AgentStep[];
}

interface Context {
  run: Run;
  phase: AgentPhase;
  parentId?: string;
}

interface Run extends Activity {
  record(ctx: Context, input: StepInput): StepHandle;
}

const storage = new AsyncLocalStorage<Context>();

const TITLE_MAX = 160;
const SUMMARY_MAX = 600;
const TOOL_TEXT_MAX = 600;

/** Collapses whitespace and cuts to `max` characters (with an ellipsis). */
export function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export interface CreateActivityOptions {
  runId?: string;
  takeId?: string;
  /** Receivers of every step change (the SSE response, the take's event bus, the store). A throwing sink is ignored. */
  sinks: StepSink[];
  now?: () => number;
}

export function createActivity(options: CreateActivityOptions): Activity {
  const now = options.now ?? Date.now;
  const runId = options.runId ?? randomUUID();
  let takeId = options.takeId;
  let seq = 0;
  const all = new Map<string, AgentStep>();
  const emit = (step: AgentStep): void => {
    all.set(step.id, step);
    for (const sink of options.sinks) {
      try {
        sink(step);
      } catch {
        // a broken consumer (closed stream) must not stop the agent
      }
    }
  };
  const run: Run = {
    runId,
    get takeId() {
      return takeId;
    },
    setTake(id) {
      takeId = id;
    },
    steps: () => [...all.values()],
    record(ctx, input) {
      const started = now();
      const id = randomUUID();
      let step: AgentStep = {
        id,
        runId,
        ...(takeId ? { takeId } : {}),
        seq: seq++,
        ...(ctx.parentId ? { parentId: ctx.parentId } : {}),
        ts: new Date(started).toISOString(),
        phase: input.phase ?? ctx.phase,
        kind: input.kind,
        title: clip(input.title, TITLE_MAX),
        ...(input.summary ? { summary: clip(input.summary, SUMMARY_MAX) } : {}),
        ...(input.tool ? { tool: clipTool(input.tool) } : {}),
        status: "running",
      };
      emit(step);
      let open = true;
      const apply = (patch: StepPatch | undefined): void => {
        if (!patch) return;
        step = {
          ...step,
          ...(patch.title ? { title: clip(patch.title, TITLE_MAX) } : {}),
          ...(patch.summary ? { summary: clip(patch.summary, SUMMARY_MAX) } : {}),
          ...(patch.tool ? { tool: clipTool({ ...step.tool, ...patch.tool }) } : {}),
          ...(takeId && !step.takeId ? { takeId } : {}),
        };
      };
      return {
        id,
        update(patch) {
          if (!open) return;
          apply(patch);
          emit(step);
        },
        done(patch) {
          if (!open) return;
          open = false;
          apply(patch);
          step = { ...step, status: "done", durationMs: Math.max(0, Math.round(now() - started)) };
          emit(step);
        },
        fail(error, patch) {
          if (!open) return;
          open = false;
          apply({ summary: clip(messageOf(error), SUMMARY_MAX), ...patch });
          step = { ...step, status: "error", durationMs: Math.max(0, Math.round(now() - started)) };
          emit(step);
        },
      };
    },
  };
  return run;
}

function clipTool(tool: { name: string; input?: string; output?: string }): AgentStep["tool"] {
  return {
    name: clip(tool.name, 80),
    ...(tool.input !== undefined ? { input: clip(tool.input, TOOL_TEXT_MAX) } : {}),
    ...(tool.output !== undefined ? { output: clip(tool.output, TOOL_TEXT_MAX) } : {}),
  };
}

/** Runs `fn` with `activity` as the current run (phase `intake` until a phase starts). */
export function withActivity<T>(activity: Activity, fn: () => Promise<T>, phase: AgentPhase = "intake"): Promise<T> {
  return storage.run({ run: activity as Run, phase }, fn);
}

/** The current run, when there is one. */
export function currentActivity(): Activity | undefined {
  return storage.getStore()?.run;
}

const NOOP: StepHandle = { id: "", update: () => undefined, done: () => undefined, fail: () => undefined };

/** Records a step on the current run (a no-op outside a run). */
export function activityStep(input: StepInput): StepHandle {
  const ctx = storage.getStore();
  return ctx ? ctx.run.record(ctx, input) : NOOP;
}

/**
 * Runs `fn` as a phase: a "phase" step that is running while `fn` runs, then done (with `summarize(result)` as its summary) or error.
 * Steps recorded inside belong to the phase (parentId). Outside a run it just calls `fn`.
 */
export async function activityPhase<T>(phase: AgentPhase, title: string, fn: (step: StepHandle) => Promise<T>, summarize?: (result: T) => string | undefined): Promise<T> {
  const ctx = storage.getStore();
  if (!ctx) return fn(NOOP);
  const step = ctx.run.record({ ...ctx, phase }, { kind: "phase", title, phase });
  try {
    const result = await storage.run({ run: ctx.run, phase, parentId: step.id }, () => fn(step));
    const summary = summarize?.(result);
    step.done(summary ? { summary } : undefined);
    return result;
  } catch (err) {
    step.fail(err);
    throw err;
  }
}
