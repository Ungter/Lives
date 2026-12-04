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
  type FindingInput,
} from "../agent/evidence/index.js";
import type { Db } from "../db/client.js";
import { systemClock } from "../lib/clock.js";
import { createLogger, type Logger } from "../lib/log.js";
import type { Clock, ExecutorPort, GraphEvents, HcsPublisher, LlmClient, PriceSource, Stoppable } from "../shared/ports.js";
import {
  ThesisSchema,
  type ActionDecision,
  type ExecutionReport,
  type FindingSourceType,
  type GraphOp,
  type Network,
  type Plan,
  type Profile,
  type Thesis,
} from "../shared/schemas.js";
import type { ExecutorHandle } from "../executor/index.js";
import { loadWatchedTakes, usdPairFor, USD_STABLES, type FireInfo } from "../watcher/index.js";

export interface RawEvidence {
  /** Finding text. Untrusted: it is sanitized and fenced before the model sees it and before it enters the graph. */
  content: string;
  sourceType: FindingSourceType;
  sourceRef?: string;
  label?: string;
  costUsd?: number;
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
}

export interface PendingDecision {
  action: "exit" | "trim";
  trimPct?: number;
  decisionNode: string;
  rationale: string;
  at: string;
}

export interface EvidenceAgent {
  /** Creates the goal and one hypothesis per thesis assumption, with the starting conviction. Idempotent. Returns true when it seeded. */
  seedTake(takeId: string): Promise<boolean>;
  /** Labels the items, records them, rescoring conviction, and acts on the decision. Undefined when the take is not open or nothing is usable. */
  ingest(takeId: string, items: readonly RawEvidence[]): Promise<AgentOutcome | undefined>;
  /** Records the decision node of a rule-triggered exit (called by the watcher after the exit ran). */
  recordRuleExit(info: FireInfo): Promise<void>;
  pending(takeId: string): Promise<PendingDecision | undefined>;
  /** Owner approval of a parked decision: runs it. */
  approve(takeId: string): Promise<AgentOutcome["report"] | undefined>;
}

interface TakeRow {
  id: string;
  user_id: string;
  text: string;
  status: string;
  amount_usd: string;
  autonomy_level: "ask" | "threshold" | "auto" | null;
}

const pendingKey = (takeId: string) => `agent:pending:${takeId}`;

export function createEvidenceAgent(deps: EvidenceAgentDeps): EvidenceAgent {
  const logger = deps.logger ?? createLogger("agent");
  const clock = deps.clock ?? systemClock;
  const { db } = deps;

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

  async function run(takeId: string, decision: ActionDecision, decisionNode: string): Promise<{ acted: AgentAction; report?: ExecutionReport }> {
    if (decision.action === "hold") return { acted: "none" };
    if (decision.action === "exit") {
      const report = await deps.executor.exitTake(takeId, decision.rationale, "agent");
      return { acted: "exit", report };
    }
    if (!deps.executor.trimTake) {
      logger.warn("executor cannot trim; leaving the decision recorded only", { takeId });
      return { acted: "none" };
    }
    const report = await deps.executor.trimTake(takeId, decision.trimPct ?? 25, decision.rationale, `${takeId}:${decisionNode}`);
    return { acted: "trim", report };
  }

  async function ingest(takeId: string, items: readonly RawEvidence[]): Promise<AgentOutcome | undefined> {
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

    const base = { takeId, decision: result.decision, previous: result.previous, conviction: result.conviction, graphHash: result.graphHash, warnings: result.warnings };
    if (result.decision.action === "hold") return { ...base, acted: "none" };
    if (result.decision.requiresApproval) {
      const pending: PendingDecision = {
        action: result.decision.action,
        ...(result.decision.trimPct !== undefined ? { trimPct: result.decision.trimPct } : {}),
        decisionNode: result.decisionNodeId,
        rationale: result.decision.rationale,
        at: new Date(clock.now()).toISOString(),
      };
      await db.query(
        "INSERT INTO watcher_state (key, value, updated_at) VALUES ($1, $2::jsonb, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
        [pendingKey(takeId), JSON.stringify(pending)],
      );
      logger.info("decision needs owner approval", { takeId, action: pending.action });
      return { ...base, acted: "awaiting_approval" };
    }
    try {
      const acted = await run(takeId, result.decision, result.decisionNodeId);
      return { ...base, ...acted };
    } catch (err) {
      logger.error("acting on the decision failed", { takeId, err: String(err) });
      return { ...base, acted: "none", warnings: [...result.warnings, `action failed: ${String(err)}`] };
    }
  }

  async function pending(takeId: string): Promise<PendingDecision | undefined> {
    const res = await db.query<{ value: PendingDecision }>("SELECT value FROM watcher_state WHERE key = $1", [pendingKey(takeId)]);
    return res.rows[0]?.value;
  }

  return {
    seedTake,
    ingest,
    pending,
    async approve(takeId) {
      const p = await pending(takeId);
      if (!p) return undefined;
      const decision: ActionDecision = { action: p.action, ...(p.trimPct !== undefined ? { trimPct: p.trimPct } : {}), requiresApproval: false, rationale: `${p.rationale} (owner approved)` };
      const { report } = await run(takeId, decision, p.decisionNode);
      await db.query("DELETE FROM watcher_state WHERE key = $1", [pendingKey(takeId)]);
      return report;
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
    for (const take of await loadWatchedTakes(deps.db, deps.network)) {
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
