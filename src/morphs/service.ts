// Morph service: builds each take's panel after its basket (LLM layout or template), stores it, resolves its live data on every read and
// runs its actions. Every action goes through an existing path: trims through the executor's trimTake (policy, idempotency, dry-run unless
// LIVE_TX=1), exits through the take service, check-interval changes through the take's intake (read by the rule keeper).
import { randomUUID } from "node:crypto";
import { activityStep } from "../agent/activity.js";
import { ApiError, conflict, invalid, notFound } from "../api/errors.js";
import type { TakeRepo } from "../api/repo.js";
import type { TakeRecord } from "../api/types.js";
import { CANCELLED_REASON } from "../conditional/spec.js";
import { systemClock } from "../lib/clock.js";
import { createLogger, type Logger } from "../lib/log.js";
import type { Clock, ExecutorPort, GraphEvents, LlmClient, PriceSource } from "../shared/ports.js";
import type { ExecutionReport, Profile } from "../shared/schemas.js";
import { resolveMorph } from "./bindings.js";
import { generateMorphSpec, templateSpec, type GenerateInput } from "./generate.js";
import { actionStates, readPrices, resolveLive, type ActivitySource, type LiveDeps } from "./live.js";
import type { MorphActionHost, MorphActionRequest, MorphActionResult, MorphPanel } from "./port.js";
import { MORPH_VERSION, MorphSchema, type Morph, type MorphSpec, type ResolvedMorph } from "./schema.js";
import type { MorphStore } from "./store.js";

/** The executor operations a morph uses: status for PnL, and trimTake when the executor has it (ExecutorHandle). */
export type MorphExecutor = Pick<ExecutorPort, "status"> & {
  trimTake?: (takeId: string, pct: number, reason: string, requestId: string) => Promise<ExecutionReport>;
};

export interface MorphServiceDeps {
  repo: Pick<TakeRepo, "getTake" | "killConditions" | "graph" | "setIntake" | "setStatus">;
  store: MorphStore;
  getProfile(userId: string): Promise<Profile>;
  /** Layout model (tier "small"). Absent = template layout. */
  llm?: LlmClient;
  prices?: PriceSource;
  executor?: MorphExecutor;
  events?: Pick<GraphEvents, "publish"> & Partial<Pick<GraphEvents, "replay">>;
  rules?: LiveDeps["rules"];
  activity?: ActivitySource;
  /** Called after the owner changed the take's check interval (e.g. the rule keeper re-books the module's schedule). */
  onCheckInterval?: (takeId: string, seconds: number) => Promise<void>;
  liveTx: boolean;
  clock?: Clock;
  logger?: Logger;
  llmTimeoutMs?: number;
}

function displayStatusOf(take: TakeRecord): string {
  if (take.intake.approval === "awaiting_approval") return "awaiting_approval";
  if (take.intake.rejectedReason === CANCELLED_REASON) return "cancelled";
  return take.status;
}

export function createMorphService(deps: MorphServiceDeps): MorphPanel {
  const clock = deps.clock ?? systemClock;
  const logger = deps.logger ?? createLogger("morphs");
  const nowIso = () => new Date(clock.now()).toISOString();
  const trimTake = deps.executor && typeof deps.executor.trimTake === "function" ? deps.executor.trimTake.bind(deps.executor) : undefined;
  const liveDeps: LiveDeps = {
    repo: deps.repo,
    liveTx: deps.liveTx,
    clock,
    logger,
    ...(deps.prices ? { prices: deps.prices } : {}),
    ...(deps.executor ? { executor: deps.executor } : {}),
    ...(deps.events?.replay ? { events: { replay: deps.events.replay.bind(deps.events) } } : {}),
    ...(deps.rules ? { rules: deps.rules } : {}),
    ...(deps.activity ? { activity: deps.activity } : {}),
  };

  async function loadTake(userId: string, takeId: string): Promise<TakeRecord> {
    const take = await deps.repo.getTake(takeId);
    if (!take || take.userId !== userId) throw notFound("take", takeId);
    return take;
  }

  async function generateInput(take: TakeRecord, profile: Profile): Promise<GenerateInput> {
    const kills = await deps.repo.killConditions(take.id).catch(() => []);
    return {
      take: {
        id: take.id,
        text: take.text,
        amountUsd: take.amountUsd,
        network: take.network,
        status: take.status,
        ...(take.riskDialOverride !== undefined ? { riskDial: take.riskDialOverride } : {}),
        ...(take.thesis ? { thesis: take.thesis } : {}),
        legs: take.legs,
        killConditions: kills.map((k) => ({ condition: k.condition, enforcement: k.enforcement })),
      },
      profile,
      checkIntervalSec: take.intake.checkIntervalSec ?? profile.checkIntervalSec,
    };
  }

  async function save(take: TakeRecord, spec: MorphSpec, generator: Morph["generator"], prices: Record<string, number>, previous: Morph | undefined): Promise<Morph> {
    const now = nowIso();
    const morph = MorphSchema.parse({
      ...spec,
      v: MORPH_VERSION,
      takeId: take.id,
      userId: take.userId,
      generator,
      revision: (previous?.revision ?? 0) + 1,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
      baseline: previous && Object.keys(previous.baseline.prices).length ? { at: previous.baseline.at, prices: { ...prices, ...previous.baseline.prices } } : { at: now, prices },
      state: { ...previous?.state, ...(take.intake.checkIntervalSec ? { checkIntervalSec: take.intake.checkIntervalSec } : {}) },
    });
    try {
      await deps.store.put(morph);
    } catch (err) {
      // e.g. migration 037 not applied yet: the panel still renders, it is just rebuilt on the next read
      logger.warn("morph store write failed", { takeId: take.id, err: String(err) });
    }
    return morph;
  }

  async function stored(takeId: string): Promise<Morph | undefined> {
    try {
      return await deps.store.get(takeId);
    } catch (err) {
      logger.warn("morph store read failed", { takeId, err: String(err) });
      return undefined;
    }
  }

  /** The full build with its agent steps (visible live in the compose run). */
  async function buildFor(take: TakeRecord, options: { useLlm: boolean }): Promise<Morph> {
    const previous = await stored(take.id);
    const read = activityStep({ kind: "tool", title: "Reading the basket", tool: { name: "morph.read", input: take.id } });
    const profile = await deps.getProfile(take.userId);
    const input = await generateInput(take, profile);
    read.done({ summary: `${take.legs.length} legs, ${input.take.killConditions.length} kill conditions, checks every ${Math.round(input.checkIntervalSec / 60)} min` });

    const layout = activityStep({ kind: "tool", title: "Laying out the panel", tool: { name: "morph.layout", input: options.useLlm && deps.llm ? "small model" : "template" } });
    const generated = options.useLlm ? await generateMorphSpec(input, { ...(deps.llm ? { llm: deps.llm } : {}), ...(deps.llmTimeoutMs ? { timeoutMs: deps.llmTimeoutMs } : {}) }) : { spec: templateSpec(input), generator: "template" as const, fallbackReason: undefined };
    layout.done({
      summary: `${generated.spec.blocks.length} blocks and ${generated.spec.actions.length} controls (${generated.generator === "llm" ? "laid out by the model" : "template layout"})${generated.fallbackReason ? `; ${generated.fallbackReason}` : ""}`,
      tool: { name: "morph.layout", output: generated.spec.blocks.map((b) => b.kind).join(", ") },
    });

    const bind = activityStep({ kind: "tool", title: "Binding live prices", tool: { name: "morph.prices", input: [...new Set(take.legs.map((l) => l.asset))].join(", ") } });
    const priced = await readPrices(deps.prices, take.legs.map((l) => l.asset));
    const shown = Object.entries(priced.prices).map(([a, p]) => `${a} $${+p.toPrecision(4)}`);
    bind.done({ summary: [shown.length ? shown.join(", ") : "no live prices yet", priced.failed.length ? `no feed for ${priced.failed.join(", ")}` : ""].filter(Boolean).join("; ") });

    const morph = await save(take, generated.spec, generated.generator, priced.prices, previous);
    activityStep({ kind: "result", title: "Morph ready", summary: `"${morph.title}" with ${morph.actions.map((a) => a.label.toLowerCase()).join(", ")}` }).done();
    return morph;
  }

  async function resolved(take: TakeRecord, morph: Morph): Promise<ResolvedMorph> {
    const profile = await deps.getProfile(take.userId);
    const live = await resolveLive(liveDeps, { take, displayStatus: displayStatusOf(take), morph, profile, canTrim: trimTake !== undefined });
    return resolveMorph(morph, live);
  }

  async function ensure(take: TakeRecord): Promise<Morph | undefined> {
    const existing = await stored(take.id);
    if (existing) return existing;
    if (take.legs.length === 0) return undefined;
    // A take with a basket but no morph (built before morphs existed, or its build failed): a template one, no model call on a read.
    return buildFor(take, { useLlm: false });
  }

  async function applyStatus(take: TakeRecord, report: ExecutionReport): Promise<void> {
    const stored = await deps.repo.getTake(take.id);
    if (stored && stored.status !== report.status) {
      await deps.repo.setStatus(take.id, report.status);
      deps.events?.publish(take.id, { kind: "take_status", takeId: take.id, ts: nowIso(), status: report.status });
    }
  }

  async function act(request: MorphActionRequest, host: MorphActionHost): Promise<{ morph: ResolvedMorph; result: MorphActionResult }> {
    let take = await loadTake(request.userId, request.takeId);
    let morph = await ensure(take);
    if (!morph) throw conflict("this take has no morph yet (no basket)");
    const action = morph.actions.find((a) => a.id === request.actionId);
    if (!action) throw notFound("morph action", request.actionId);
    const state = actionStates(morph, { status: take.status, canTrim: trimTake !== undefined })[action.id];
    if (state && !state.enabled) throw conflict(state.reason ?? "action unavailable", { actionId: action.id, status: take.status });
    const dryRun = !deps.liveTx;
    let result: MorphActionResult;

    switch (action.kind) {
      case "trim": {
        const pct = request.value ?? action.input.default;
        if (!Number.isFinite(pct) || pct < action.input.min || pct > action.input.max) throw invalid(`trim must be between ${action.input.min}% and ${action.input.max}%`, { value: request.value });
        let report: ExecutionReport;
        try {
          report = await trimTake!(take.id, pct, `owner trimmed ${pct}% from the morph`, request.requestId ?? `morph:${action.id}:${randomUUID()}`);
        } catch (err) {
          logger.error("morph trim failed", { takeId: take.id, err });
          throw new ApiError("upstream_error", `trim failed: ${err instanceof Error ? err.message : String(err)}`, { takeId: take.id });
        }
        await applyStatus(take, report);
        result = { actionId: action.id, kind: action.kind, dryRun: report.dryRun, status: report.status, message: `${report.dryRun ? "Simulated" : "Sent"} a ${pct}% trim of every open leg${report.dryRun ? " (dry run: nothing was sent)" : ""}.` };
        break;
      }
      case "exit": {
        if (request.confirm !== true) throw invalid("exit needs confirm: true", { confirm: action.confirm });
        const outcome = (await host.exit(request.userId, take.id, "owner exited from the morph")) as { report?: ExecutionReport; take?: { status?: string } } | undefined;
        const reportDry = outcome?.report?.dryRun ?? dryRun;
        result = { actionId: action.id, kind: action.kind, dryRun: reportDry, ...(outcome?.take?.status ? { status: outcome.take.status } : {}), message: `${reportDry ? "Simulated the exit" : "Exit sent"} through the committed exit routes${reportDry ? " (dry run: nothing was sent)" : ""}.` };
        break;
      }
      case "setCheckInterval": {
        const seconds = request.value;
        if (seconds === undefined || !action.options.includes(seconds)) throw invalid("pick one of the offered check intervals", { options: action.options, value: request.value });
        await deps.repo.setIntake(take.id, { ...take.intake, checkIntervalSec: seconds });
        let note = "";
        if (deps.onCheckInterval) {
          try {
            await deps.onCheckInterval(take.id, seconds);
          } catch (err) {
            logger.warn("check interval hook failed", { takeId: take.id, err: String(err) });
            note = " The on-chain schedule picks it up at its next booking.";
          }
        } else note = " The rule module books its next check with it.";
        morph = MorphSchema.parse({ ...morph, state: { ...morph.state, checkIntervalSec: seconds }, revision: morph.revision + 1, updatedAt: nowIso() });
        await deps.store.put(morph);
        result = { actionId: action.id, kind: action.kind, dryRun, message: `Rules now check every ${seconds >= 86_400 ? `${+(seconds / 86_400).toFixed(1)} d` : seconds >= 3_600 ? `${+(seconds / 3_600).toFixed(1)} h` : `${Math.round(seconds / 60)} min`}.${note}` };
        break;
      }
      case "regenerate": {
        morph = await buildFor(take, { useLlm: true });
        result = { actionId: action.id, kind: action.kind, dryRun, message: `Rebuilt the panel (${morph.generator === "llm" ? "model layout" : "template layout"}).` };
        break;
      }
    }
    take = await loadTake(request.userId, request.takeId);
    morph = (await stored(take.id)) ?? morph;
    return { morph: await resolved(take, morph), result };
  }

  return {
    async build({ userId, takeId }) {
      const take = await loadTake(userId, takeId);
      if (take.legs.length === 0) return;
      await buildFor(take, { useLlm: true });
    },
    async get({ userId, takeId }) {
      const take = await loadTake(userId, takeId);
      const morph = await ensure(take);
      return morph ? resolved(take, morph) : null;
    },
    async regenerate({ userId, takeId }) {
      const take = await loadTake(userId, takeId);
      if (take.legs.length === 0) throw conflict("this take has no basket yet");
      return resolved(take, await buildFor(take, { useLlm: true }));
    },
    act,
  };
}
