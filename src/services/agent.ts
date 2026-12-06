// Evidence agent (M8/M9 loop): label findings -> score conviction in code -> decide hold / trim / exit -> act through the executor.
// The model only labels (polarity, strength, hypotheses); weights, thresholds and the decision are deterministic (agent/evidence).
// The graph is advisory: the executor re-reads balances from chain before acting, and a decision that needs owner approval is parked
// in watcher_state (`agent:pending:<takeId>`) until `approve` is called.
import {
  labelFinding,
  loadGraphState,
  nextNodeId,
  persistGraphOps,
  recordConviction,
  recordDecisionNode,
  recordFindings,
  DEFAULT_CONVICTION,
  type DecisionResult,
  type FindingInput, evaluateTrimGuard, shouldRearm, DEFAULT_TRIM_GUARD, TrimGuardConfig, TrimRecord } from "../agent/evidence/index.js";
import type { Db } from "../db/client.js";
import { activityPhase } from "../agent/activity.js";
import { systemClock } from "../lib/clock.js";
import { createLogger, type Logger } from "../lib/log.js";
import type { Clock, ExecutorPort, GraphEvents, HcsPublisher, LlmClient, PriceSource, Stoppable, PolicyEngine } from "../shared/ports.js";
import {
  ThesisSchema,
  type ActionDecision,
  type ExecutionReport,
  type ExitSource,
  type FindingSourceType,
  type GraphOp,
  type Network,
  type Plan,
  type Profile,
  type Thesis,
} from "../shared/schemas.js";
import type { ExecutorHandle, DecisionMeta } from "../executor/index.js";
import { loadWatchedTakes, usdPairFor, USD_STABLES, type FireInfo } from "../watcher/index.js";
import { TOOL_NAMES } from "../router/index.js";

export interface RawEvidence {
  /** Finding text. Untrusted: it is sanitized and fenced before the model sees it and before it enters the graph. */
  content: string;
  sourceType: FindingSourceType;
  sourceRef?: string;
  label?: string;
  costUsd?: number;
  /** x402 payment that bought this evidence (becomes the finding's meta.cost). */
  cost?: FindingInput["cost"];
}

export interface EvidenceAgentDeps {
  db: Db;
  llm: LlmClient;
  hcs?: HcsPublisher;
  events?: GraphEvents;
  executor: Pick<ExecutorHandle, "exitTake"> & Partial<Pick<ExecutorHandle, "trimTake">>;
  getProfile(userId: string): Promise<Profile>;
  clock?: Clock;
  logger?: Logger;
  /** Conviction step size k. */
  k?: number;
  /**
   * Policy engine consulted (preTool, monitor phase, actor agent) before every conviction trim or exit. deny: nothing runs;
   * needs_approval: the decision is parked for the owner. The executor gates every step again at postNormalize / postCore.
   */
  policy?: Pick<PolicyEngine, "evaluate">;
  /** Network the policy engine is bound to (default testnet). */
  network?: Network;
  /** Trim hysteresis, cooldown and floor (defaults: DEFAULT_TRIM_GUARD). */
  guard?: Partial<TrimGuardConfig>;
  /** How long a parked decision waits for the owner (default 24 h). */
  pendingTtlMs?: number;
  /** Called after every conviction update with the take's new conviction and tauExit (N12: Polymarket exits and order moves). Errors are logged, never thrown. */
  onConviction?: (info: { takeId: string; conviction: number; tauExit: number }) => Promise<void> | void;
  /** Runs one monitoring pass as a recorded agent run (its steps reach the take page: event bus + activity store). Default: unrecorded. */
  recordRun?: <T>(takeId: string, run: () => Promise<T>) => Promise<T>;
}

export type AgentAction = "none" | "exit" | "trim" | "awaiting_approval";

export interface AgentOutcome {
  takeId: string;
  decision: ActionDecision;
  previous: number;
  conviction: number;
  graphHash: string;
  acted: AgentAction;
  report?: ExecutionReport;
  warnings: string[];
  /** Decision node id (the id used by /takes/:id/pending/:decisionId/*). */
  decisionId?: string;
  /** Why a trim was held back (cooldown, same band, floor) or an action was blocked by policy. */
  note?: string;
}

export interface PendingDecision {
  /** Decision node id; unique per take. */
  id: string;
  action: "exit" | "trim";
  trimPct?: number;
  decisionNode: string;
  rationale: string;
  at: string;
  expiresAt: string;
  /** approval_scheduled / blocked_by_policy: an owner-approved decision whose step still needed approval (scheduled for the owner, or stopped by the policy). */
  status: "pending" | "approved" | "rejected" | "expired" | "superseded" | "approval_scheduled" | "blocked_by_policy";
  /** Why it is parked: the autonomy level / threshold, or a policy needs_approval. */
  reason: "autonomy" | "policy";
  conviction?: number;
  findingIds: string[];
  graphHash?: string;
}

export interface EvidenceAgent {
  /** Creates the goal and one hypothesis per thesis assumption, with the starting conviction. Idempotent. Returns true when it seeded. */
  seedTake(takeId: string): Promise<boolean>;
  /** Labels the items, records them, rescoring conviction, and acts on the decision. Undefined when the take is not open or nothing is usable. */
  ingest(takeId: string, items: readonly RawEvidence[]): Promise<AgentOutcome | undefined>;
  /** Records the decision node of a rule-triggered exit (called by the watcher after the exit ran). */
  recordRuleExit(info: FireInfo): Promise<void>;
  /** The newest still-pending (not expired) parked decision. */
  pending(takeId: string): Promise<PendingDecision | undefined>;
  /** Every decision of the take that was parked, newest first (any status). Expired ones are marked first. */
  listPending(takeId: string): Promise<PendingDecision[]>;
  /** Owner approval of a parked decision (default: the newest): runs it exactly once. */
  approve(takeId: string, decisionId?: string): Promise<AgentOutcome["report"] | undefined>;
  /** Like approve, with the decision. Undefined when nothing pending (or expired). */
  approveDecision(takeId: string, decisionId?: string): Promise<{ decision: PendingDecision; report?: ExecutionReport; note?: string } | undefined>;
  /** Owner rejection: nothing runs. Undefined when nothing pending. */
  reject(takeId: string, decisionId?: string): Promise<PendingDecision | undefined>;
  /** Marks parked decisions past their expiry as expired. Returns how many. */
  expirePending(): Promise<number>;
}

interface TakeRow {
  id: string;
  user_id: string;
  text: string;
  status: string;
  amount_usd: string;
  autonomy_level: "ask" | "threshold" | "auto" | null;
}

const DEFAULT_PENDING_TTL_MS = 24 * 3_600_000;

/** What the executor and the HCS TRIM / EXIT envelope need to know about the conviction decision that is being acted on. */
interface DecisionCtx {
  decisionId: string;
  conviction: number;
  tauTrim: number;
  tauExit: number;
  findingIds: string[];
  graphHash: string;
}

interface PendingRow {
  take_id: string;
  decision_id: string;
  action: "exit" | "trim";
  trim_pct: string | null;
  rationale: string;
  conviction: string | null;
  finding_ids: string[];
  graph_hash: string | null;
  reason: "autonomy" | "policy";
  status: PendingDecision["status"];
  created_at: Date;
  expires_at: Date;
}

export function createEvidenceAgent(deps: EvidenceAgentDeps): EvidenceAgent {
  const logger = deps.logger ?? createLogger("agent");
  const clock = deps.clock ?? systemClock;
  const { db } = deps;
  const guardConfig: TrimGuardConfig = { ...DEFAULT_TRIM_GUARD, ...deps.guard };
  const pendingTtlMs = deps.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS;
  const network = deps.network ?? "testnet";
  const nowIso = () => new Date(clock.now()).toISOString();

  async function loadTake(takeId: string): Promise<TakeRow | undefined> {
    const res = await db.query<TakeRow>(
      `SELECT t.id, t.user_id, t.text, t.status, t.amount_usd, u.autonomy_level
         FROM takes t LEFT JOIN users u ON u.id = t.user_id WHERE t.id = $1`,
      [takeId],
    );
    return res.rows[0];
  }

  async function loadThesis(takeId: string): Promise<Thesis | undefined> {
    const res = await db.query<{ json: unknown }>("SELECT json FROM theses WHERE take_id = $1 ORDER BY created_at DESC LIMIT 1", [takeId]);
    const parsed = ThesisSchema.safeParse(res.rows[0]?.json);
    return parsed.success ? parsed.data : undefined;
  }

  const thesisLine = (take: TakeRow, thesis: Thesis | undefined): string =>
    thesis ? `${thesis.direction} ${thesis.exposures.map((e) => `${e.sign > 0 ? "+" : "-"}${e.factor}`).join(", ")} over ${thesis.horizonDays} days (take: ${take.text.slice(0, 200)})` : take.text.slice(0, 300);

  async function seedTake(takeId: string): Promise<boolean> {
    const take = await loadTake(takeId);
    if (!take) return false;
    const thesis = await loadThesis(takeId);
    let seeded = false;
    await persistGraphOps(
      db,
      takeId,
      (state) => {
        if (Object.values(state.nodes).some((n) => n.type === "goal")) return [];
        seeded = true;
        const goalId = nextNodeId(state.nodes, "goal");
        const taken = new Set<string>();
        const ops: GraphOp[] = [
          { op: "add", node: { id: goalId, type: "goal", content: take.text.slice(0, 500) } },
        ];
        for (const assumption of thesis?.assumptions ?? []) {
          const id = nextNodeId(state.nodes, "hypothesis", taken);
          taken.add(id);
          ops.push({ op: "add", node: { id, type: "hypothesis", content: assumption, parents: [goalId] } });
        }
        return ops;
      },
      { events: deps.events, now: new Date(clock.now()) },
    );
    if (seeded) {
      await recordConviction(db, takeId, DEFAULT_CONVICTION, 0);
      deps.events?.publish(takeId, { kind: "conviction", takeId, ts: new Date(clock.now()).toISOString(), value: DEFAULT_CONVICTION, delta: 0 });
    }
    return seeded;
  }

  // --- executed-action log (hysteresis, cooldown, floor) ------------------------------------------------------------------

  async function trimHistory(takeId: string): Promise<TrimRecord[]> {
    const res = await db.query<{ pct: string; rearmed: boolean; acted_at: Date }>(
      "SELECT pct, rearmed, acted_at FROM conviction_actions WHERE take_id = $1 AND action = 'trim' ORDER BY acted_at, id",
      [takeId],
    );
    return res.rows.map((r) => ({ pct: Number(r.pct), rearmed: r.rearmed, atMs: new Date(r.acted_at).getTime() }));
  }

  async function logAction(takeId: string, ctx: DecisionCtx, action: "trim" | "exit", pct: number, via: "auto" | "approved"): Promise<void> {
    await db.query(
      "INSERT INTO conviction_actions (take_id, decision_id, action, pct, conviction, via, acted_at) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [takeId, ctx.decisionId, action, pct, ctx.conviction, via, nowIso()],
    );
  }

  /** Re-arms trimming once conviction has recovered above tauTrim + band. */
  async function rearmIfRecovered(takeId: string, conviction: number, tauTrim: number): Promise<void> {
    if (!shouldRearm(conviction, tauTrim, guardConfig.rearmBand)) return;
    await db.query("UPDATE conviction_actions SET rearmed = true WHERE take_id = $1 AND action = 'trim' AND NOT rearmed", [takeId]);
  }

  /** `via: "approved"`: the owner approved the parked decision, so a step-level needs_approval goes to the approval service (N7) rather than blocking. */
  const metaOf = (ctx: DecisionCtx, via: "auto" | "approved" = "auto"): DecisionMeta => ({
    conviction: ctx.conviction,
    tauTrim: ctx.tauTrim,
    tauExit: ctx.tauExit,
    findingIds: ctx.findingIds,
    graphHash: ctx.graphHash,
    ...(via === "approved" ? { ownerApproved: { decisionId: ctx.decisionId } } : {}),
  });

  /** A step of the report that waits for the owner's schedule signature (N7): live `approval_pending`, or a dry-run approval record. */
  function pendingApproval(report: ExecutionReport): { approvalId: string; note: string } | undefined {
    for (const s of report.steps) {
      const approvalId = typeof s.receipt?.approvalId === "string" ? s.receipt.approvalId : undefined;
      if (approvalId && s.receipt?.awaitingApproval === true) return { approvalId, note: `the policy still needs the owner's signature: approval ${approvalId} is waiting${report.dryRun ? " (dry run)" : ""}` };
    }
    return undefined;
  }

  // --- parked decisions ----------------------------------------------------------------------------------------------------

  const rowToPending = (r: PendingRow): PendingDecision => ({
    id: r.decision_id,
    action: r.action,
    ...(r.trim_pct !== null ? { trimPct: Number(r.trim_pct) } : {}),
    decisionNode: r.decision_id,
    rationale: r.rationale,
    at: new Date(r.created_at).toISOString(),
    expiresAt: new Date(r.expires_at).toISOString(),
    status: r.status,
    reason: r.reason,
    ...(r.conviction !== null ? { conviction: Number(r.conviction) } : {}),
    findingIds: Array.isArray(r.finding_ids) ? r.finding_ids : [],
    ...(r.graph_hash ? { graphHash: r.graph_hash } : {}),
  });

  async function expirePending(): Promise<number> {
    const res = await db.query("UPDATE pending_decisions SET status = 'expired', resolved_at = $1 WHERE status = 'pending' AND expires_at <= $1", [nowIso()]);
    return res.rowCount ?? 0;
  }

  async function listPending(takeId: string): Promise<PendingDecision[]> {
    await expirePending();
    const res = await db.query<PendingRow>("SELECT * FROM pending_decisions WHERE take_id = $1 ORDER BY created_at DESC, decision_id DESC", [takeId]);
    return res.rows.map(rowToPending);
  }

  async function pending(takeId: string): Promise<PendingDecision | undefined> {
    return (await listPending(takeId)).find((p) => p.status === "pending");
  }

  /** Parks a decision for the owner. An exit supersedes parked trims; a parked exit or an identical parked decision is kept. */
  async function park(takeId: string, ctx: DecisionCtx, decision: ActionDecision, reason: "autonomy" | "policy"): Promise<void> {
    await expirePending();
    const open = (await db.query<PendingRow>("SELECT * FROM pending_decisions WHERE take_id = $1 AND status = 'pending'", [takeId])).rows;
    if (open.some((p) => p.action === "exit" || p.action === decision.action)) {
      if (decision.action !== "exit" || open.some((p) => p.action === "exit")) return;
    }
    await db.query("UPDATE pending_decisions SET status = 'superseded', resolved_at = $2 WHERE take_id = $1 AND status = 'pending'", [takeId, nowIso()]);
    await db.query(
      `INSERT INTO pending_decisions (take_id, decision_id, action, trim_pct, rationale, conviction, tau_trim, tau_exit, finding_ids, graph_hash, reason, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13)
       ON CONFLICT (take_id, decision_id) DO NOTHING`,
      [
        takeId,
        ctx.decisionId,
        decision.action,
        decision.trimPct ?? null,
        decision.rationale,
        ctx.conviction,
        ctx.tauTrim,
        ctx.tauExit,
        JSON.stringify(ctx.findingIds),
        ctx.graphHash,
        reason,
        nowIso(),
        new Date(clock.now() + pendingTtlMs).toISOString(),
      ],
    );
    logger.info("decision parked for owner approval", { takeId, action: decision.action, reason });
  }

  // --- acting --------------------------------------------------------------------------------------------------------------

  /** blockedByPolicy: the policy stopped the run (denied, or needs_approval with no approval service to schedule it). */
  type RunResult = { acted: AgentAction; report?: ExecutionReport; note?: string; parkedBy?: "policy"; blockedByPolicy?: true };

  /** First step error that is a policy verdict ("policy_denied(stage): ..." / "needs_approval(stage): ..."), if any. */
  function policyVerdict(report: ExecutionReport): { kind: "denied" | "needs_approval"; message: string } | undefined {
    for (const s of report.steps) {
      if (s.error?.startsWith("needs_approval(")) return { kind: "needs_approval", message: s.error };
      if (s.error?.startsWith("policy_denied(")) return { kind: "denied", message: s.error };
    }
    return undefined;
  }

  /** The policy engine's view of a conviction exit / trim before anything is built (preTool, monitor phase, actor agent). */
  async function precheck(takeId: string, action: "exit" | "trim", via: "auto" | "approved"): Promise<{ verdict: "ok" | "denied" | "needs_approval"; note?: string }> {
    if (!deps.policy) return { verdict: "ok" };
    const d = await deps.policy.evaluate("preTool", {
      network,
      phase: "monitor",
      takeId,
      toolName: TOOL_NAMES.vaultExit,
      actor: "agent",
      params: { exit: true, ...(action === "trim" ? { trim: true } : {}) },
    });
    const why = d.reasons.filter((r) => r.severity !== "info").map((r) => `${r.rule}: ${r.message}`).join("; ");
    if (d.outcome === "deny") return { verdict: "denied", note: `policy denied the ${action}: ${why}` };
    // An owner's explicit approval answers a needs_approval verdict.
    if (d.outcome === "needs_approval" && via === "auto") return { verdict: "needs_approval", note: `policy requires approval for the ${action}: ${why}` };
    return { verdict: "ok" };
  }

  async function run(takeId: string, decision: ActionDecision, ctx: DecisionCtx, via: "auto" | "approved"): Promise<RunResult> {
    if (decision.action === "hold") return { acted: "none" };
    const pre = await precheck(takeId, decision.action, via);
    if (pre.verdict === "denied") return { acted: "none", note: pre.note, blockedByPolicy: true };
    if (pre.verdict === "needs_approval") return { acted: "awaiting_approval", note: pre.note, parkedBy: "policy" };

    if (decision.action === "exit") {
      const report = await deps.executor.exitTake(takeId, decision.rationale, "agent", metaOf(ctx, via));
      const verdict = policyVerdict(report);
      if (verdict?.kind === "needs_approval" && via === "auto") return { acted: "awaiting_approval", report, note: verdict.message, parkedBy: "policy" };
      if (verdict) return { acted: "none", report, note: verdict.message, blockedByPolicy: true };
      const waiting = via === "approved" ? pendingApproval(report) : undefined;
      if (waiting) return { acted: "awaiting_approval", report, note: waiting.note, parkedBy: "policy" };
      await logAction(takeId, ctx, "exit", 100, via);
      return { acted: "exit", report };
    }

    if (!deps.executor.trimTake) {
      logger.warn("executor cannot trim; leaving the decision recorded only", { takeId });
      return { acted: "none" };
    }
    // The floor always applies. Hysteresis and cooldown guard automatic trims; an owner's approval waives them.
    const history = await trimHistory(takeId);
    const guard = evaluateTrimGuard(
      { conviction: ctx.conviction, tauTrim: ctx.tauTrim, requestedPct: decision.trimPct ?? 25, history, nowMs: clock.now() },
      via === "approved" ? { ...guardConfig, cooldownMs: 0, rearmBand: 0 } : guardConfig,
    );
    if (!guard.allowed) return { acted: "none", note: guard.detail };
    const report = await deps.executor.trimTake(takeId, guard.pct, decision.rationale, `${takeId}:${ctx.decisionId}`, metaOf(ctx, via));
    const verdict = policyVerdict(report);
    if (verdict?.kind === "needs_approval" && via === "auto") return { acted: "awaiting_approval", report, note: verdict.message, parkedBy: "policy" };
    if (verdict) return { acted: "none", report, note: verdict.message, blockedByPolicy: true };
    const waiting = via === "approved" ? pendingApproval(report) : undefined;
    if (waiting) return { acted: "awaiting_approval", report, note: waiting.note, parkedBy: "policy" };
    await logAction(takeId, ctx, "trim", guard.pct, via);
    return { acted: "trim", report };
  }

  async function ingest(takeId: string, items: readonly RawEvidence[]): Promise<AgentOutcome | undefined> {
    const record = deps.recordRun ?? (<T>(_takeId: string, run: () => Promise<T>) => run());
    return record(takeId, () =>
      activityPhase("monitor", `Reading ${items.length} new piece${items.length === 1 ? "" : "s"} of evidence`, () => ingestPass(takeId, items), (outcome) =>
        outcome ? `Conviction ${outcome.previous.toFixed(2)} -> ${outcome.conviction.toFixed(2)}; ${outcome.acted === "none" ? "holding" : outcome.acted}` : "Nothing usable for this take",
      ),
    );
  }

  async function ingestPass(takeId: string, items: readonly RawEvidence[]): Promise<AgentOutcome | undefined> {
    const take = await loadTake(takeId);
    if (!take || (take.status !== "open" && take.status !== "partial")) {
      logger.debug("evidence ignored: take is not open", { takeId, status: take?.status });
      return undefined;
    }
    await seedTake(takeId);
    const [thesis, state, profile] = await Promise.all([loadThesis(takeId), loadGraphState(db, takeId), deps.getProfile(take.user_id)]);
    const hypotheses = Object.values(state.nodes)
      .filter((n) => n.type === "hypothesis" && n.status !== "disproved")
      .map((n) => ({ id: n.id, content: n.content }));
    const line = thesisLine(take, thesis);

    const findings: FindingInput[] = [];
    for (const item of items) {
      try {
        const label = await labelFinding(deps.llm, { content: item.content, sourceType: item.sourceType, sourceRef: item.sourceRef, thesis: line, hypotheses });
        if (label.strength <= 0) continue;
        findings.push({
          content: item.content,
          source: { type: item.sourceType, ...(item.sourceRef ? { ref: item.sourceRef } : {}), ...(item.label ? { label: item.label } : {}) },
          polarity: label.polarity,
          strength: label.strength,
          bearsOn: label.bearsOn,
          ...(item.costUsd !== undefined ? { costUsd: item.costUsd } : {}),
            ...(item.cost ? { cost: item.cost } : {}),
        });
      } catch (err) {
        logger.warn("could not label a finding; skipped", { takeId, err: String(err) });
      }
    }
    if (findings.length === 0) return undefined;

    const result: DecisionResult = await recordFindings(
      { db, hcs: deps.hcs, events: deps.events, clock, logger, k: deps.k },
      takeId,
      findings,
      profile,
      { positionUsd: Number(take.amount_usd), autonomyLevel: take.autonomy_level ?? "threshold" },
    );
    await rearmIfRecovered(takeId, result.conviction, profile.tauTrim);
    if (deps.onConviction) {
      await Promise.resolve(deps.onConviction({ takeId, conviction: result.conviction, tauExit: profile.tauExit })).catch((err: unknown) => logger.warn("conviction hook failed", { takeId, err: String(err) }));
    }

    const base = {
      takeId,
      decision: result.decision,
      previous: result.previous,
      conviction: result.conviction,
      graphHash: result.graphHash,
      warnings: result.warnings,
      decisionId: result.decisionNodeId,
    };
    if (result.decision.action === "hold") return { ...base, acted: "none" };

    const ctx: DecisionCtx = {
      decisionId: result.decisionNodeId,
      conviction: result.conviction,
      tauTrim: profile.tauTrim,
      tauExit: profile.tauExit,
      findingIds: result.findingIds,
      graphHash: result.graphHash,
    };
    let decision = result.decision;
    if (decision.action === "trim") {
      // Hysteresis / cooldown / floor first: a trim that may not run is neither parked nor executed.
      const guard = evaluateTrimGuard(
        { conviction: result.conviction, tauTrim: profile.tauTrim, requestedPct: decision.trimPct ?? 25, history: await trimHistory(takeId), nowMs: clock.now() },
        guardConfig,
      );
      if (!guard.allowed) {
        logger.info("trim held back", { takeId, reason: guard.reason });
        return { ...base, acted: "none", note: guard.detail };
      }
      decision = { ...decision, trimPct: guard.pct };
    }
    if (decision.requiresApproval) {
      await park(takeId, ctx, decision, "autonomy");
      return { ...base, acted: "awaiting_approval" };
    }
    try {
      const acted = await run(takeId, decision, ctx, "auto");
      if (acted.acted === "awaiting_approval") await park(takeId, ctx, decision, "policy");
      return { ...base, ...acted, warnings: acted.note ? [...result.warnings, acted.note] : result.warnings };
    } catch (err) {
      logger.error("acting on the decision failed", { takeId, err: String(err) });
      return { ...base, acted: "none", warnings: [...result.warnings, `action failed: ${String(err)}`] };
    }
  }

  /** Atomically claims one pending decision (newest when `decisionId` is omitted) so it can resolve only once. */
  async function claim(takeId: string, decisionId: string | undefined, status: "approved" | "rejected"): Promise<PendingDecision | undefined> {
    await expirePending();
    const res = await db.query<PendingRow>(
      `UPDATE pending_decisions SET status = $4, resolved_at = $3
        WHERE take_id = $1 AND status = 'pending'
          AND decision_id = COALESCE($2, (SELECT decision_id FROM pending_decisions WHERE take_id = $1 AND status = 'pending' ORDER BY created_at DESC, decision_id DESC LIMIT 1))
        RETURNING *`,
      [takeId, decisionId ?? null, nowIso(), status],
    );
    return res.rows[0] ? rowToPending(res.rows[0]) : undefined;
  }

  async function approveDecision(takeId: string, decisionId?: string): Promise<{ decision: PendingDecision; report?: ExecutionReport; note?: string } | undefined> {
    const p = await claim(takeId, decisionId, "approved");
    if (!p) return undefined;
    const take = await loadTake(takeId);
    if (!take || (take.status !== "open" && take.status !== "partial")) {
      return { decision: p, note: `take is ${take?.status ?? "missing"}; nothing to do` };
    }
    const decision: ActionDecision = { action: p.action, ...(p.trimPct !== undefined ? { trimPct: p.trimPct } : {}), requiresApproval: false, rationale: `${p.rationale} (owner approved)` };
    const profile = await deps.getProfile(take.user_id);
    const ctx: DecisionCtx = {
      decisionId: p.id,
      conviction: p.conviction ?? DEFAULT_CONVICTION,
      tauTrim: profile.tauTrim,
      tauExit: profile.tauExit,
      findingIds: p.findingIds,
      graphHash: p.graphHash ?? "",
    };
    try {
      const out = await run(takeId, decision, ctx, "approved");
      // An approved decision must not stay 'approved' with nothing executed: record where it went (an approval scheduled for the owner, or blocked by policy).
      const settled = out.blockedByPolicy ? "blocked_by_policy" : out.acted === "awaiting_approval" ? "approval_scheduled" : undefined;
      if (settled) await db.query("UPDATE pending_decisions SET status = $3, resolved_at = $4 WHERE take_id = $1 AND decision_id = $2 AND status = 'approved'", [takeId, p.id, settled, nowIso()]);
      return { decision: settled ? { ...p, status: settled } : p, report: out.report, ...(out.note ? { note: out.note } : {}) };
    } catch (err) {
      // The executor threw before doing anything durable: hand the decision back so it can be retried.
      await db.query("UPDATE pending_decisions SET status = 'pending', resolved_at = NULL WHERE take_id = $1 AND decision_id = $2 AND status = 'approved'", [takeId, p.id]);
      throw err;
    }
  }

  return {
    seedTake,
    ingest,
    pending,
    listPending,
    expirePending,
    approveDecision,
    async approve(takeId, decisionId) {
      return (await approveDecision(takeId, decisionId))?.report;
    },
    async reject(takeId, decisionId) {
      const p = await claim(takeId, decisionId, "rejected");
      if (p) {
        await recordDecisionNode({ db, events: deps.events, clock }, takeId, `Owner rejected ${p.action}${p.trimPct !== undefined ? ` ${p.trimPct}%` : ""}: ${p.rationale}`, [p.id]).catch((err: unknown) =>
          logger.warn("could not record the rejection", { takeId, err: String(err) }),
        );
      }
      return p;
    },
    async recordRuleExit(info) {
      const kinds = info.triggered.map((t) => t.condition.kind).join(", ");
      await recordDecisionNode(
        { db, events: deps.events, clock },
        info.takeId,
        `Rule exit (${kinds}): ${info.reason}. Executor status: ${info.report.status}.`,
      );
    },
  };
}

/** Executor whose executePlan seeds the evidence graph once the take is open (so findings have a goal and hypotheses to bear on). */
export function withEvidenceSeeding<T extends ExecutorPort>(executor: T, agent: Pick<EvidenceAgent, "seedTake">, logger: Logger = createLogger("agent")): T {
  return {
    ...executor,
    executePlan: async (takeId: string, plan: Plan, options) => {
      const report = await executor.executePlan(takeId, plan, options);
      if (report.status === "open" || report.status === "partial") {
        await agent.seedTake(takeId).catch((err: unknown) => logger.warn("graph seeding failed", { takeId, err: String(err) }));
      }
      return report;
    },
  };
}

/** Executor whose exitTake also cancels the take's Polymarket orders and sells its positions (N12; best effort, never blocks the exit). */
export function withPolymarketExit<T extends ExecutorPort>(executor: T, polymarket: { exitTake(takeId: string, reason: string): Promise<unknown> }, logger: Logger = createLogger("agent")): T {
  return {
    ...executor,
    exitTake: async (takeId: string, reason: string, source: ExitSource, ...rest: unknown[]) => {
      const report = await (executor.exitTake as (...a: unknown[]) => Promise<ExecutionReport>)(takeId, reason, source, ...rest);
      await polymarket.exitTake(takeId, reason).catch((err: unknown) => logger.warn("polymarket exit failed", { takeId, err: String(err) }));
      return report;
    },
  };
}

export interface MarketSamplerDeps {
  db: Db;
  prices: PriceSource;
  agent: Pick<EvidenceAgent, "ingest">;
  network: Network;
  /** Emit a price finding each time the weighted move since entry crosses another step of this size. Default 300 bps. */
  stepBps?: number;
  intervalMs?: number;
  clock?: Clock;
  logger?: Logger;
  /** Paid news / sentiment (x402, N4): polled per take after the oracle pass; its items are untrusted `x402` findings carrying their cost. */
  news?: { poll(take: { id: string; assets: readonly string[] }): Promise<readonly RawEvidence[]> };
}

/**
 * Oracle evidence without a model in the loop of *what* to look at: every interval, mark each open take's non-stable legs against the
 * entry prices the watcher stored and, when the move crosses a new step, hand one oracle finding to the agent (which labels it).
 */
export function startMarketSampler(deps: MarketSamplerDeps): Stoppable & { sampleOnce(): Promise<number> } {
  const logger = deps.logger ?? createLogger("agent:sampler");
  const clock = deps.clock ?? systemClock;
  const step = deps.stepBps ?? 300;
  const abort = new AbortController();
  let running: Promise<void> = Promise.resolve();

  async function sampleOnce(): Promise<number> {
    let emitted = 0;
    const takes = await loadWatchedTakes(deps.db, deps.network);
    for (const take of takes) {
      const entryRow = await deps.db.query<{ value: { prices?: Record<string, number> } }>("SELECT value FROM watcher_state WHERE key = $1", [`entry:${take.id}`]);
      const entry = entryRow.rows[0]?.value.prices;
      if (!entry) continue;
      let weighted = 0;
      let weight = 0;
      const parts: string[] = [];
      for (const leg of take.legs.filter((l) => l.status === "open")) {
        const asset = leg.asset.toUpperCase();
        const entryPrice = entry[asset];
        if (USD_STABLES.has(asset) || !entryPrice) continue;
        try {
          const tick = await deps.prices.latest(usdPairFor(asset));
          const move = (tick.price - entryPrice) / entryPrice;
          weighted += move * leg.weight;
          weight += leg.weight;
          parts.push(`${asset} ${entryPrice.toPrecision(4)} -> ${tick.price.toPrecision(4)} USD`);
        } catch (err) {
          logger.debug("price unavailable for sampling", { asset, err: String(err) });
        }
      }
      if (weight === 0) continue;
      const moveBps = Math.round((weighted / weight) * 10_000);
      const bucket = Math.trunc(moveBps / step);
      const key = `agent:sample:${take.id}`;
      const last = await deps.db.query<{ value: { bucket: number } }>("SELECT value FROM watcher_state WHERE key = $1", [key]);
      if (bucket === (last.rows[0]?.value.bucket ?? 0)) continue;
      await deps.db.query(
        "INSERT INTO watcher_state (key, value, updated_at) VALUES ($1, $2::jsonb, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
        [key, JSON.stringify({ bucket, moveBps })],
      );
      await deps.agent.ingest(take.id, [
        {
          content: `Oracle (Pyth) marks the basket ${moveBps >= 0 ? "+" : ""}${(moveBps / 100).toFixed(2)}% since entry: ${parts.join("; ")}.`,
          sourceType: "oracle",
          sourceRef: "pyth",
        },
      ]);
      emitted += 1;
    }
    if (deps.news) {
      for (const take of takes) {
        const assets = [...new Set(take.legs.filter((l) => l.status === "open").map((l) => l.asset.toUpperCase()).filter((a) => !USD_STABLES.has(a)))];
        try {
          const items = await deps.news.poll({ id: take.id, assets });
          if (items.length === 0) continue;
          await deps.agent.ingest(take.id, items);
          emitted += 1;
        } catch (err) {
          logger.warn("paid news pass failed", { takeId: take.id, err: String(err) });
        }
      }
    }
    return emitted;
  }

  const loop = async (): Promise<void> => {
    while (!abort.signal.aborted) {
      await sampleOnce().catch((err: unknown) => logger.warn("market sampling failed", { err: String(err) }));
      await clock.sleep(deps.intervalMs ?? 60_000, abort.signal).catch(() => undefined);
    }
  };
  running = loop();
  return {
    sampleOnce,
    async stop() {
      abort.abort();
      await running;
    },
  };
}
