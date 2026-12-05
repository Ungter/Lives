// Take intake service: compose -> (clarify) -> confirm -> execute / awaiting_approval -> exit, plus the read views.
// Every collaborator arrives through ServiceDeps, so tests inject fakes (no LLM, chain or database).
import { buildEnvelope } from "../hcs/envelope.js";
import { hashJson } from "../lib/hash.js";
import { createLogger, type Logger } from "../lib/log.js";
import { systemClock } from "../lib/clock.js";
import { makeTakeId, takeSeedForPost } from "../shared/ids.js";
import type { Clock, ExecutorPort, GraphEvents, HcsPublisher } from "../shared/ports.js";
import type {
  BasketPlan,
  CompileThesisInput,
  ExecutionReport,
  KillCondition,
  Leg,
  Network,
  PlanBasketInput,
  Profile,
  TakeStatus,
  Thesis,
  ThesisResult,
} from "../shared/schemas.js";
import type { ConditionalHooks } from "../conditional/controller.js";
import { CANCELLED_REASON } from "../conditional/spec.js";
import { ApiError, conflict, notFound } from "./errors.js";
import { hashscanTopicUrl, hashscanTxUrl } from "./links.js";
import type { TakeRepo } from "./repo.js";
import type { ComposeBody, ExecutionRecord, KillConditionRecord, TakeRecord, TriggerCondition } from "./types.js";

export interface ServiceDeps {
  repo: TakeRepo;
  executor: ExecutorPort;
  events: GraphEvents;
  hcs: HcsPublisher;
  network: Network;
  /** True when LIVE_TX=1: executions may send transactions. Otherwise the executor runs dry. */
  liveTx: boolean;
  compileThesis(input: CompileThesisInput): Promise<ThesisResult>;
  planBasket(input: PlanBasketInput): Promise<BasketPlan>;
  getProfile(userId: string): Promise<Profile>;
  /** Strips <graph>/<node markup from user text before it reaches the model (agent/evidence sanitizeUntrusted). */
  sanitize(text: string): string;
  clock?: Clock;
  logger?: Logger;
  /** Conditional takes (src/conditional): called after a take is armed and when the owner cancels it. */
  conditional?: ConditionalHooks;
}

export interface ExecutionView extends ExecutionRecord {
  hashscanUrl?: string;
}

export interface TakeView {
  id: string;
  text: string;
  status: TakeStatus;
  /** `awaiting_approval` while the owner has to approve an over-threshold take, else the take status. */
  displayStatus: string;
  approval: "none" | "awaiting_approval" | "approved";
  network: Network;
  amountUsd: number;
  riskDialOverride?: number;
  condition?: TriggerCondition;
  /** Open clarification questions (the take has no thesis yet). */
  questions: string[];
  rejectedReason?: string;
  hcsTopic?: string;
  hcsTopicUrl?: string;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
  thesis?: Thesis;
  thesisHash?: string;
  killConditions: KillConditionRecord[];
  legs: Leg[];
  executions: ExecutionView[];
  pnlUsd?: number;
}

export type TakeOutcome =
  | { kind: "draft"; take: TakeView }
  | { kind: "needsClarification"; take: TakeView; questions: string[] }
  | { kind: "armed" | "awaiting_approval"; take: TakeView }
  | { kind: "executed"; take: TakeView; report: ExecutionReport }
  | { kind: "exited"; take: TakeView; report?: ExecutionReport };

const WITH_EXECUTIONS: readonly TakeStatus[] = ["open", "partial", "closed"];

export function createTakeService(deps: ServiceDeps) {
  const { repo, executor, events, hcs } = deps;
  const clock = deps.clock ?? systemClock;
  const logger = deps.logger ?? createLogger("api");
  const nowIso = () => new Date(clock.now()).toISOString();

  async function loadTake(userId: string, takeId: string): Promise<TakeRecord> {
    const take = await repo.getTake(takeId);
    if (!take || take.userId !== userId) throw notFound("take", takeId);
    return take;
  }

  async function view(take: TakeRecord): Promise<TakeView> {
    const [killConditions, executions] = await Promise.all([repo.killConditions(take.id), repo.executions(take.id)]);
    let pnlUsd: number | undefined;
    if (WITH_EXECUTIONS.includes(take.status)) {
      try {
        pnlUsd = (await executor.status(take.id)).pnlUsd;
      } catch (err) {
        logger.warn("executor status unavailable", { takeId: take.id, err });
      }
    }
    return {
      id: take.id,
      text: take.text,
      status: take.status,
      displayStatus:
        take.intake.approval === "awaiting_approval" ? "awaiting_approval" : take.intake.rejectedReason === CANCELLED_REASON ? "cancelled" : take.status,
      approval: take.intake.approval,
      network: take.network,
      amountUsd: take.amountUsd,
      riskDialOverride: take.riskDialOverride,
      condition: take.intake.condition,
      questions: take.intake.questions,
      rejectedReason: take.intake.rejectedReason,
      hcsTopic: take.hcsTopic,
      hcsTopicUrl: take.hcsTopic ? hashscanTopicUrl(take.network, take.hcsTopic) : undefined,
      createdAt: take.createdAt,
      updatedAt: take.updatedAt,
      closedAt: take.closedAt,
      thesis: take.thesis,
      thesisHash: take.thesisHash,
      killConditions,
      legs: take.legs,
      executions: executions.map((e) => ({
        ...e,
        hashscanUrl: e.txId && !e.dryRun ? hashscanTxUrl(take.network, e.txId) : undefined,
      })),
      pnlUsd,
    };
  }

  async function reload(userId: string, takeId: string): Promise<TakeView> {
    return view(await loadTake(userId, takeId));
  }

  async function changeStatus(takeId: string, status: TakeStatus): Promise<void> {
    await repo.setStatus(takeId, status);
    events.publish(takeId, { kind: "take_status", takeId, ts: nowIso(), status });
  }

  /** Runs thesis compilation and planning for a take that has no thesis yet. */
  async function compileAndPlan(userId: string, take: TakeRecord): Promise<TakeOutcome> {
    const profile = await deps.getProfile(userId);
    const riskDial = take.riskDialOverride ?? profile.riskDial;
    let result: ThesisResult;
    let basket: BasketPlan | undefined;
    try {
      result = await deps.compileThesis({
        text: take.text,
        profile,
        riskDial,
        network: take.network,
        clarification: take.intake.clarifications.length > 0 ? take.intake.clarifications.join("\n") : undefined,
        memories: [],
      });
      if (result.ok) {
        basket = await deps.planBasket({
          takeId: take.id as PlanBasketInput["takeId"],
          thesis: result.thesis,
          profile,
          riskDial,
          network: take.network,
          amountUsd: take.amountUsd,
        });
        if (basket.plan.takeId !== take.id) throw new Error("planner returned a plan for a different take");
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error("compose failed", { takeId: take.id, err });
      await repo.setIntake(take.id, { ...take.intake, questions: [], rejectedReason: `compose failed: ${message}` });
      await changeStatus(take.id, "rejected");
      throw new ApiError("upstream_error", `could not build a proposal: ${message}`, { takeId: take.id });
    }

    if (!result.ok && "needsClarification" in result) {
      await repo.setIntake(take.id, { ...take.intake, questions: result.needsClarification.questions });
      return { kind: "needsClarification", take: await reload(userId, take.id), questions: result.needsClarification.questions };
    }
    if (!result.ok || !basket) {
      const reason = !result.ok && "rejected" in result ? result.rejected.reason : "thesis rejected";
      await repo.setIntake(take.id, { ...take.intake, questions: [], rejectedReason: reason });
      await changeStatus(take.id, "rejected");
      throw new ApiError("thesis_rejected", reason, { takeId: take.id });
    }

    const killConditions: KillCondition[] = result.thesis.killConditions;
    await repo.saveCompiled(take.id, {
      thesis: result.thesis,
      thesisHash: hashJson(result.thesis),
      killConditions,
      legs: basket.legs,
      plan: basket.plan,
    });
    await repo.setIntake(take.id, { ...take.intake, questions: [], rejectedReason: undefined });
    return { kind: "draft", take: await reload(userId, take.id) };
  }

  async function compose(userId: string, body: ComposeBody, meta: { source?: "app" | "x"; postId?: string } = {}): Promise<TakeOutcome> {
    await repo.ensureUser(userId);
    const text = deps.sanitize(body.text).trim();
    if (text.length < 3) throw new ApiError("validation_error", "take text is empty after sanitizing");
    // An X take's id is derived from its post, so a retried mention maps to the same take (insertTake then fails on the duplicate).
    const id = makeTakeId(meta.postId ? takeSeedForPost(meta.postId) : undefined);
    await repo.insertTake({
      id,
      userId,
      text,
      network: deps.network,
      amountUsd: body.amountUsd,
      riskDialOverride: body.riskDial,
      intake: { questions: [], clarifications: [], approval: "none", condition: body.condition },
        ...(meta.source ? { source: meta.source } : {}),
      ...(meta.postId ? { postId: meta.postId } : {}),
    });
    return compileAndPlan(userId, (await repo.getTake(id))!);
  }

  async function clarify(userId: string, takeId: string, answer: string): Promise<TakeOutcome> {
    const take = await loadTake(userId, takeId);
    if (take.status !== "draft" || take.thesis || take.intake.questions.length === 0) {
      throw conflict("take is not waiting for a clarification", { status: take.status });
    }
    const intake = { ...take.intake, clarifications: [...take.intake.clarifications, deps.sanitize(answer).trim()] };
    await repo.setIntake(take.id, intake);
    return compileAndPlan(userId, { ...take, intake });
  }

  /** Publishes THESIS on the take's HCS topic (creating the topic when needed). Dry-run unless LIVE_TX=1. */
  async function publishThesis(take: TakeRecord): Promise<void> {
    if (!take.thesis) return;
    // A failed execution leaves the take in draft; a retried confirm must not publish THESIS twice.
    if ((await repo.localHcs(take.id)).some((m) => m.type === "THESIS")) return;
    try {
      const { topicId } = await hcs.createTakeTopic(take.id);
      await repo.setHcsTopic(take.id, topicId);
      await hcs.publish(
        buildEnvelope({
          type: "THESIS",
          takeId: take.id,
          hashes: { thesis: take.thesisHash ?? hashJson(take.thesis) },
          body: {
            direction: take.thesis.direction,
            horizonDays: take.thesis.horizonDays,
            exposures: take.thesis.exposures.map((e) => `${e.sign > 0 ? "+" : "-"}${e.factor}`),
            killConditions: take.thesis.killConditions.map((k) => k.kind),
            amountUsd: take.amountUsd,
          },
          ts: nowIso(),
        }),
        { topicId },
      );
    } catch (err) {
      logger.error("thesis publish failed", { takeId: take.id, err });
      throw new ApiError("upstream_error", `could not publish THESIS to HCS: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function execute(userId: string, take: TakeRecord): Promise<TakeOutcome> {
    if (!take.plan) throw conflict("take has no plan");
    await repo.setIntake(take.id, { ...take.intake, approval: take.intake.approval === "awaiting_approval" ? "approved" : take.intake.approval });
    let report: ExecutionReport;
    try {
      report = await executor.executePlan(take.id, take.plan, { dryRun: !deps.liveTx });
    } catch (err) {
      logger.error("execution failed", { takeId: take.id, err });
      throw new ApiError("upstream_error", `execution failed: ${err instanceof Error ? err.message : String(err)}`, { takeId: take.id });
    }
    const stored = await repo.getTake(take.id);
    if (stored && stored.status !== report.status) await changeStatus(take.id, report.status);
    return { kind: "executed", take: await reload(userId, take.id), report };
  }

  async function confirm(userId: string, takeId: string): Promise<TakeOutcome> {
    const take = await loadTake(userId, takeId);
    if (take.intake.approval === "awaiting_approval") return { kind: "awaiting_approval", take: await view(take) };
    if (take.status !== "draft") throw conflict(`take is ${take.status}; only draft takes can be confirmed`, { status: take.status });
    if (!take.thesis || !take.plan) {
      throw conflict(take.intake.questions.length > 0 ? "answer the clarification questions first" : "take has no proposal to confirm", {
        questions: take.intake.questions,
      });
    }

    const { autonomyLevel } = await repo.ensureUser(userId);
    const profile = await deps.getProfile(userId);
    await publishThesis(take);

    if (take.intake.condition) {
      await changeStatus(take.id, "armed");
      await deps.conditional?.onArmed({ ...take, status: "armed" });
      return { kind: "armed", take: await reload(userId, take.id) };
    }
    const needsApproval =
      autonomyLevel === "ask" || (autonomyLevel === "threshold" && take.amountUsd > profile.autonomyThresholdUsd);
    if (needsApproval) {
      await repo.setIntake(take.id, { ...take.intake, approval: "awaiting_approval" });
      return { kind: "awaiting_approval", take: await reload(userId, take.id) };
    }
    return execute(userId, take);
  }

  /** Owner approval of an over-threshold take. Single-user dev mode: the signed-approval (HashPack / scheduled tx) seam is here. */
  async function approve(userId: string, takeId: string): Promise<TakeOutcome> {
    const take = await loadTake(userId, takeId);
    if (take.intake.approval !== "awaiting_approval" || take.status !== "draft") {
      throw conflict("take is not awaiting approval", { status: take.status, approval: take.intake.approval });
    }
    return execute(userId, take);
  }

  async function exit(userId: string, takeId: string, reason?: string): Promise<TakeOutcome> {
    const take = await loadTake(userId, takeId);
    if (take.status === "open" || take.status === "partial") {
      let report: ExecutionReport;
      try {
        report = await executor.exitTake(take.id, reason ?? "owner requested exit", "owner");
      } catch (err) {
        logger.error("exit failed", { takeId, err });
        throw new ApiError("upstream_error", `exit failed: ${err instanceof Error ? err.message : String(err)}`, { takeId });
      }
      const stored = await repo.getTake(take.id);
      if (stored && stored.status !== report.status) await changeStatus(take.id, report.status);
      return { kind: "exited", take: await reload(userId, take.id), report };
    }
    if (take.status === "armed") {
      await deps.conditional?.onCancel(take);
      await changeStatus(take.id, "closed");
      return { kind: "exited", take: await reload(userId, take.id) };
    }
    if (take.status === "draft") {
      await repo.setIntake(take.id, { ...take.intake, approval: "none", questions: [] });
      await changeStatus(take.id, "rejected");
      return { kind: "exited", take: await reload(userId, take.id) };
    }
    throw conflict(`take is ${take.status}; nothing to exit`, { status: take.status });
  }

  /** Owner cancels a conditional take that has not fired (pending or armed): cancels its SODAX limit order, then rejects the take. */
    async function cancel(userId: string, takeId: string): Promise<TakeOutcome> {
    const take = await loadTake(userId, takeId);
    const waiting = take.status === "armed" || (take.status === "draft" && take.intake.condition !== undefined);
    if (!waiting) throw conflict(`take is ${take.status}; only armed or pending conditional takes can be cancelled`, { status: take.status });
    await deps.conditional?.onCancel(take);
    await repo.setIntake(take.id, { ...take.intake, approval: "none", questions: [], rejectedReason: CANCELLED_REASON });
    await changeStatus(take.id, "rejected");
    return { kind: "exited", take: await reload(userId, take.id) };
    }

    return {
    compose,
    clarify,
    confirm,
    approve,
    exit,
    cancel,
    loadTake,
    async get(userId: string, takeId: string): Promise<TakeView> {
      return view(await loadTake(userId, takeId));
    },
    async list(userId: string, options: { status?: TakeStatus; limit: number }) {
      await repo.ensureUser(userId);
      return repo.listTakes(userId, options);
    },
  };
}

export type TakeService = ReturnType<typeof createTakeService>;
