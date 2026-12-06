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
import { objectionMemories, skepticReviewEnvelope, unavailableReview, type Proposal, type ReviseFn, type SkepticPort, type SkepticReview, type SkepticRun, type SkepticState } from "../agent/skeptic/index.js";
import type { ConditionalHooks } from "../conditional/controller.js";
import { CANCELLED_REASON } from "../conditional/spec.js";
import { activityPhase, currentActivity } from "../agent/activity.js";
import type { MorphService } from "../morphs/port.js";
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
  /** Skeptic agent (N6): reviews every proposal between plan and confirm. Absent = no review (SKEPTIC_ENABLED=0). */
  skeptic?: SkepticPort;
  /** Morph builder: the take's live panel, built after the basket. Absent = no morph. */
  morphs?: MorphService;
}

/** The stored review plus the owner's confirmation, as the API shows it. */
export type SkepticView = SkepticReview & { confirmedAt?: string; fadeId?: string };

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
  /** Skeptic review of the current proposal (N6). `status` blocked refuses confirm; needs_confirmation asks for acknowledgeSkeptic. */
  skeptic?: SkepticView;
}

export type TakeOutcome =
  | { kind: "draft"; take: TakeView }
  | { kind: "needsClarification"; take: TakeView; questions: string[] }
  | { kind: "armed" | "awaiting_approval"; take: TakeView }
  | { kind: "executed"; take: TakeView; report: ExecutionReport }
  | { kind: "exited"; take: TakeView; report?: ExecutionReport };

const WITH_EXECUTIONS: readonly TakeStatus[] = ["open", "partial", "closed"];

const skepticView = (state: SkepticState): SkepticView => ({ ...state.review, ...(state.confirmedAt ? { confirmedAt: state.confirmedAt } : {}), ...(state.fadeId ? { fadeId: state.fadeId } : {}) });

/** One line for the thesis phase: direction, exposures and horizon, or why it stopped. */
function thesisSummary(result: ThesisResult): string {
  if (result.ok) {
    const t = result.thesis;
    return `${t.direction} ${t.exposures.map((e) => `${e.sign > 0 ? "+" : "-"}${e.factor}`).join(", ")}, ${t.horizonDays} days, ${t.killConditions.length} exit rule${t.killConditions.length === 1 ? "" : "s"}`;
  }
  return "needsClarification" in result ? `Needs ${result.needsClarification.questions.length} answer(s) from you` : `Rejected: ${result.rejected.reason}`;
}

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
      ...(take.intake.skeptic ? { skeptic: skepticView(take.intake.skeptic) } : {}),
    };
  }

  async function reload(userId: string, takeId: string): Promise<TakeView> {
    return view(await loadTake(userId, takeId));
  }

  async function changeStatus(takeId: string, status: TakeStatus): Promise<void> {
    await repo.setStatus(takeId, status);
    events.publish(takeId, { kind: "take_status", takeId, ts: nowIso(), status });
  }

  /** Runs thesis compilation and planning for a take that has no thesis yet, then the Skeptic review (N6) when one is configured. */
  async function compileAndPlan(userId: string, take: TakeRecord): Promise<TakeOutcome> {
    const profile = await deps.getProfile(userId);
    const riskDial = take.riskDialOverride ?? profile.riskDial;
    const compile = (memories: string[]): Promise<ThesisResult> =>
        activityPhase(
          "thesis",
          memories.length > 0 ? "Revising the thesis" : "Reading your hunch",
          () =>
            deps.compileThesis({
              text: take.text,
              profile,
              riskDial,
              network: take.network,
              clarification: take.intake.clarifications.length > 0 ? take.intake.clarifications.join("\n") : undefined,
              memories,
            }),
          thesisSummary,
        );
      const planFor = (thesis: Thesis): Promise<BasketPlan> =>
        activityPhase(
          "plan",
          "Building the basket",
          async () => {
            const planned = await deps.planBasket({
              takeId: take.id as PlanBasketInput["takeId"],
              thesis,
              profile,
              riskDial,
              network: take.network,
              amountUsd: take.amountUsd,
            });
            if (planned.plan.takeId !== take.id) throw new Error("planner returned a plan for a different take");
            return planned;
          },
          (b) => (b.legs.length === 0 ? "No leg passed the checks" : `${b.legs.length} leg${b.legs.length > 1 ? "s" : ""}: ${b.legs.map((l) => `${Math.round(l.weight * 100)}% ${l.asset} on ${l.venue}`).join(", ")}`),
        );
      let result: ThesisResult;
      let basket: BasketPlan | undefined;
      try {
        result = await compile([]);
        if (result.ok) basket = await planFor(result.thesis);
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

    // Skeptic review (N6): between plan and confirm, with ONE bounded revision round.
    let proposal: Proposal = { thesis: result.thesis, plan: basket.plan, legs: basket.legs };
    let skeptic: SkepticState | undefined;
    let reviewed: SkepticRun | undefined;
    const reviewedTake = { id: take.id, text: take.text, amountUsd: take.amountUsd, network: take.network };
    if (deps.skeptic) {
      const revise: ReviseFn = async (objections) => {
        try {
          const again = await compile(objectionMemories(objections));
          if (!again.ok) return undefined;
          const replanned = await planFor(again.thesis);
          return { thesis: again.thesis, plan: replanned.plan, legs: replanned.legs };
        } catch (err) {
          logger.warn("skeptic revision failed", { takeId: take.id, err: String(err) });
          return undefined;
        }
      };
      try {
        const skepticPort = deps.skeptic;
        reviewed = await activityPhase(
          "skeptic",
          "Skeptic review",
          () => skepticPort.review({ take: reviewedTake, ...proposal, profile }, revise),
          (run) => {
            const n = run.review.rounds.at(-1)?.objections.length ?? 0;
            const verdict = run.review.status === "clear" ? "no blocking objections" : run.review.status === "blocked" ? "blocked: the proposal has to change" : "needs your confirmation";
            return `${n} objection${n === 1 ? "" : "s"}, ${verdict}${run.review.revised ? " (after one revision)" : ""}`;
          },
        );
        proposal = reviewed.proposal;
        skeptic = { review: reviewed.review };
      } catch (err) {
        // Fail closed: a Skeptic that cannot run asks the owner to confirm.
        logger.error("skeptic review failed", { takeId: take.id, err });
        skeptic = { review: unavailableReview(proposal, err instanceof Error ? err.message : String(err), clock) };
      }
    }

    const killConditions: KillCondition[] = proposal.thesis.killConditions;
    await repo.saveCompiled(take.id, {
      thesis: proposal.thesis,
      thesisHash: hashJson(proposal.thesis),
      killConditions,
      legs: proposal.legs,
      plan: proposal.plan,
    });
    if (skeptic && deps.skeptic && reviewed) {
      const after = await deps.skeptic.afterReview({ userId, take: reviewedTake, run: reviewed });
      if (after.fadeId) skeptic = { ...skeptic, fadeId: after.fadeId };
    }
    await repo.setIntake(take.id, { ...take.intake, questions: [], rejectedReason: undefined, skeptic });
    if (skeptic) await publishSkepticReview(take.id, skeptic.review);
    await buildMorph(userId, take.id);
    return { kind: "draft", take: await reload(userId, take.id) };
  }

  /** The take's morph (its live panel). Best effort: a failure is recorded on the phase and logged, never blocks the take. */
  async function buildMorph(userId: string, takeId: string): Promise<void> {
    const morphs = deps.morphs;
    if (!morphs) return;
    try {
      await activityPhase("morph", "Building your basket's morph", () => morphs.build({ userId, takeId }));
    } catch (err) {
      logger.warn("morph build failed", { takeId, err: String(err) });
    }
  }

  /** SKEPTIC_REVIEW on the take's topic (created here when needed). Best effort: an HCS failure is logged, never blocks the take. */
  async function publishSkepticReview(takeId: string, review: SkepticReview): Promise<void> {
    try {
      const { topicId } = await hcs.createTakeTopic(takeId);
      await repo.setHcsTopic(takeId, topicId);
      await hcs.publish(skepticReviewEnvelope(takeId, review, nowIso()), { topicId });
    } catch (err) {
      logger.warn("skeptic review publish failed", { takeId, err: String(err) });
    }
  }

  /**
   * Execution gate for the Skeptic's verdict. blocked: refused until the proposal is revised. needs_confirmation: refused until the
   * owner acknowledges (confirm with acknowledgeSkeptic). Returns the take with the stored confirmation.
   */
  async function checkSkeptic(take: TakeRecord, acknowledge: boolean): Promise<TakeRecord> {
    const state = take.intake.skeptic;
    if (!state) return take;
    if (state.review.status === "blocked") {
      throw conflict("the Skeptic blocked this take; its proposal has to be revised before it can run", { skeptic: skepticView(state) });
    }
    if (state.review.status === "needs_confirmation" && !state.confirmedAt) {
      if (!acknowledge) {
        throw conflict("the Skeptic raised objections that need your explicit confirmation (confirm again with acknowledgeSkeptic: true)", { skeptic: skepticView(state) });
      }
      const intake = { ...take.intake, skeptic: { ...state, confirmedAt: nowIso() } };
      await repo.setIntake(take.id, intake);
      return { ...take, intake };
    }
    return take;
  }

  async function compose(userId: string, body: ComposeBody, meta: { source?: "app" | "x"; postId?: string } = {}): Promise<TakeOutcome> {
    await repo.ensureUser(userId);
    const text = deps.sanitize(body.text).trim();
    if (text.length < 3) throw new ApiError("validation_error", "take text is empty after sanitizing");
    // An X take's id is derived from its post, so a retried mention maps to the same take (insertTake then fails on the duplicate).
    const id = makeTakeId(meta.postId ? takeSeedForPost(meta.postId) : undefined);
    currentActivity()?.setTake(id);
    await repo.insertTake({
      id,
      userId,
      text,
      network: deps.network,
      amountUsd: body.amountUsd,
      riskDialOverride: body.riskDial,
      intake: { questions: [], clarifications: [], approval: "none", condition: body.condition, ...(body.checkIntervalSec ? { checkIntervalSec: body.checkIntervalSec } : {}) },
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
      const plan = take.plan;
      report = await activityPhase(
        "execute",
        deps.liveTx ? "Executing the basket" : "Simulating the basket (dry run)",
        () => executor.executePlan(take.id, plan, { dryRun: !deps.liveTx }),
        (r) => `${r.steps.filter((x) => x.status === "settled" || x.status === "simulated").length} of ${r.steps.length} steps ${r.dryRun ? "simulated" : "settled"}; take ${r.status}`,
      );
    } catch (err) {
      logger.error("execution failed", { takeId: take.id, err });
      throw new ApiError("upstream_error", `execution failed: ${err instanceof Error ? err.message : String(err)}`, { takeId: take.id });
    }
    const stored = await repo.getTake(take.id);
    if (stored && stored.status !== report.status) await changeStatus(take.id, report.status);
    return { kind: "executed", take: await reload(userId, take.id), report };
  }

  async function confirm(userId: string, takeId: string, options: { acknowledgeSkeptic?: boolean } = {}): Promise<TakeOutcome> {
    let take = await loadTake(userId, takeId);
    if (take.intake.approval === "awaiting_approval") return { kind: "awaiting_approval", take: await view(take) };
    if (take.status !== "draft") throw conflict(`take is ${take.status}; only draft takes can be confirmed`, { status: take.status });
    if (!take.thesis || !take.plan) {
      throw conflict(take.intake.questions.length > 0 ? "answer the clarification questions first" : "take has no proposal to confirm", {
        questions: take.intake.questions,
      });
    }

    take = await checkSkeptic(take, options.acknowledgeSkeptic === true);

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
    await checkSkeptic(take, false);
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
