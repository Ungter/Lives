// Findings -> conviction -> decision -> graph + HCS (EVIDENCE / CONVICTION with the snapshot hash) + live events.
import { z } from "zod";
import type { Db } from "../../db/client.js";
import { buildEnvelope } from "../../hcs/envelope.js";
import { createLogger, type Logger } from "../../lib/log.js";
import type { Clock, GraphEvents, HcsPublisher } from "../../shared/ports.js";
import {
  FindingSourceTypeSchema,
  GraphMetaSchema,
  GraphSourceSchema,
  type ActionDecision,
  type ConvictionInput,
  type GraphNode,
  type GraphOp,
  type GraphState,
  type HcsEnvelope,
  type JsonObject,
  type Profile,
} from "../../shared/schemas.js";
import { decideAction, scoreConviction, DEFAULT_K, type ApprovalContext } from "./conviction.js";
import { MAX_NODE_CONTENT, graphSnapshotHash, nextNodeId } from "./graph.js";
import { sanitizeUntrusted } from "./parse.js";
import { persistGraphOps, recordConviction } from "./store.js";

export const FindingInputSchema = z.object({
  content: z.string().min(1),
  source: GraphSourceSchema,
  polarity: z.union([z.literal(-1), z.literal(1)]),
  strength: z.number().min(0).max(1),
  /** Hypothesis IDs; unknown IDs are ignored. */
  bearsOn: z.array(z.string()).default([]),
  costUsd: z.number().nonnegative().optional(),
  /** x402 payment that bought the finding (GraphMeta.cost). */
  cost: GraphMetaSchema.shape.cost,
});
export type FindingInput = z.input<typeof FindingInputSchema>;

export interface DecisionDeps {
  db: Db;
  hcs?: HcsPublisher;
  events?: GraphEvents;
  clock?: Clock;
  logger?: Logger;
  /** Step size k for scoreConviction. */
  k?: number;
}

export interface HcsRecord {
  type: HcsEnvelope["type"];
  topicId: string;
  seq: number;
  dryRun: boolean;
}

export interface DecisionResult {
  findingIds: string[];
  decisionNodeId: string;
  previous: number;
  conviction: number;
  delta: number;
  decision: ActionDecision;
  /** `sha256:<hex>` of the graph snapshot after this decision (also in the HCS envelopes). */
  graphHash: `sha256:${string}`;
  state: GraphState;
  hcs: HcsRecord[];
  warnings: string[];
}

const iso = (clock?: Clock) => new Date(clock?.now() ?? Date.now());

/**
 * Persists new findings (sanitized) linked to the hypotheses they bear on, rescoring conviction deterministically from the labels,
 * deciding hold / trim / exit from the profile thresholds and recording a `decision` node linked to the findings. Publishes EVIDENCE and
 * CONVICTION envelopes carrying `hashes.graph`, and live graph / conviction events. Executing the decision is the caller's job
 * (the graph is advisory; balances are re-read from chain before acting).
 */
export async function recordFindings(
  deps: DecisionDeps,
  takeId: string,
  rawFindings: readonly FindingInput[],
  profile: Profile,
  approval: ApprovalContext = {},
): Promise<DecisionResult> {
  const logger = deps.logger ?? createLogger("evidence");
  if (rawFindings.length === 0) throw new RangeError("recordFindings needs at least one finding");
  const findings = rawFindings.map((f) => {
    const parsed = FindingInputSchema.parse(f);
    const content = sanitizeUntrusted(parsed.content).trim().slice(0, MAX_NODE_CONTENT);
    if (content.length === 0) throw new RangeError("finding is empty after sanitizing");
    return { ...parsed, content };
  });
  const when = iso(deps.clock);

  let previous = 0;
  let conviction = 0;
  let decision!: ActionDecision;
  let decisionNodeId = "";
  const findingIds: string[] = [];

  const persisted = await persistGraphOps(
    deps.db,
    takeId,
    (state) => {
      previous = state.conviction;
      const taken = new Set<string>();
      const ops: GraphOp[] = [];
      const inputs: ConvictionInput[] = [];
      for (const f of findings) {
        const id = nextNodeId(state.nodes, "finding", taken);
        taken.add(id);
        findingIds.push(id);
        const bearsOn = [...new Set(f.bearsOn)].filter((h) => state.nodes[h]?.type === "hypothesis");
        ops.push({
          op: "add",
          node: {
            id,
            type: "finding",
            content: f.content,
            source: f.source,
            meta: { polarity: f.polarity, strength: f.strength, ...(bearsOn.length ? { bearsOn } : {}), ...(f.costUsd !== undefined ? { costUsd: f.costUsd } : {}), ...(f.cost ? { cost: f.cost } : {}) },
          },
        });
        for (const h of bearsOn) ops.push({ op: "link", from: id, to: h, relation: "bears_on" });
        inputs.push({ findingId: id, polarity: f.polarity, strength: f.strength, sourceType: FindingSourceTypeSchema.parse(f.source.type) });
      }
      conviction = scoreConviction(previous, inputs, deps.k);
      decision = decideAction(conviction, profile, approval);
      decisionNodeId = nextNodeId(state.nodes, "decision");
      ops.push({
        op: "add",
        node: {
          id: decisionNodeId,
          type: "decision",
          content: describeDecision(decision, previous, conviction),
          status: "resolved",
          parents: [...findingIds],
        },
      });
      return ops;
    },
    { events: deps.events, now: when },
  );
  if (persisted.rejected.length > 0) {
    throw new Error(`graph rejected ${persisted.rejected.length} op(s): ${persisted.rejected.map((r) => r.reason).join("; ")}`);
  }

  const delta = conviction - previous;
  await recordConviction(deps.db, takeId, conviction, delta, findingIds.at(-1));
  const state: GraphState = { ...persisted.state, conviction };
  const graphHash = graphSnapshotHash(state);
  deps.events?.publish(takeId, { kind: "conviction", takeId, ts: when.toISOString(), value: conviction, delta, findingId: findingIds.at(-1) });

  const warnings: string[] = [];
  const hcs: HcsRecord[] = [];
  if (deps.hcs) {
    const envelopes: HcsEnvelope[] = [
      buildEnvelope({
        type: "EVIDENCE",
        takeId,
        ts: when,
        hashes: { graph: graphHash },
        body: {
          findings: findings.map((f, i) => ({
            id: findingIds[i]!,
            sourceType: f.source.type,
            ...(f.source.ref ? { ref: f.source.ref.slice(0, 200) } : {}),
            polarity: f.polarity,
            strength: f.strength,
          })),
        },
      }),
      buildEnvelope({
        type: "CONVICTION",
        takeId,
        ts: when,
        hashes: { graph: graphHash },
        body: convictionBody(previous, conviction, delta, decision, decisionNodeId, deps.k ?? DEFAULT_K),
      }),
    ];
    for (const envelope of envelopes) {
      try {
        const res = await deps.hcs.publish(envelope);
        hcs.push({ type: envelope.type, ...res });
        deps.events?.publish(takeId, { kind: "hcs", takeId, ts: when.toISOString(), type: envelope.type, topicId: res.topicId, seq: res.seq });
      } catch (err) {
        logger.warn("HCS publish failed", { type: envelope.type, takeId, err: String(err) });
        warnings.push(`${envelope.type} not published: ${String(err)}`);
      }
    }
  }
  return { findingIds, decisionNodeId, previous, conviction, delta, decision, graphHash, state, hcs, warnings };
}

function describeDecision(decision: ActionDecision, previous: number, conviction: number): string {
  const head = decision.action === "trim" ? `trim ${decision.trimPct}%` : decision.action;
  const approval = decision.requiresApproval ? " (needs owner approval)" : "";
  return `${head}${approval}: conviction ${previous.toFixed(3)} -> ${conviction.toFixed(3)}. ${decision.rationale}`;
}

function convictionBody(previous: number, value: number, delta: number, decision: ActionDecision, decisionNodeId: string, k: number): JsonObject {
  return {
    previous,
    value,
    delta,
    k,
    action: decision.action,
    ...(decision.trimPct !== undefined ? { trimPct: decision.trimPct } : {}),
    requiresApproval: decision.requiresApproval,
    decisionNode: decisionNodeId,
  };
}

/**
 * Records a decision node outside the conviction path (for example the watcher's rule-triggered exit), links it to `parents`
 * (existing node ids), and emits the graph_ops event. Returns the node.
 */
export async function recordDecisionNode(
  deps: Pick<DecisionDeps, "db" | "events" | "clock">,
  takeId: string,
  content: string,
  parents: readonly string[] = [],
): Promise<GraphNode> {
  let id = "";
  const result = await persistGraphOps(
    deps.db,
    takeId,
    (state) => {
      id = nextNodeId(state.nodes, "decision");
      const existing = parents.filter((p) => p in state.nodes);
      return [{ op: "add", node: { id, type: "decision", content: sanitizeUntrusted(content).slice(0, MAX_NODE_CONTENT), status: "resolved", parents: existing } }];
    },
    { events: deps.events, now: iso(deps.clock) },
  );
  const node = result.state.nodes[id];
  if (!node) throw new Error(`decision node rejected: ${result.rejected.map((r) => r.reason).join("; ")}`);
  return node;
}
