// Audit trail of a review: the SKEPTIC_REVIEW envelope for the take's HCS topic and the evidence-graph nodes.
// Objections that still stand after the final round become `finding` nodes (polarity -1: they argue against the take); objections that
// the revision round resolved become `dead_end` nodes. Neither moves conviction: conviction only changes through recordFindings().
import { buildEnvelope } from "../../hcs/envelope.js";
import type { Db } from "../../db/client.js";
import type { GraphEvents } from "../../shared/ports.js";
import type { GraphNode, GraphOp, HcsEnvelope, JsonObject } from "../../shared/schemas.js";
import { MAX_NODE_CONTENT, nextNodeId } from "../evidence/graph.js";
import { persistGraphOps, type PersistResult } from "../evidence/store.js";
import { sameObjection } from "./review.js";
import type { ObjectionRecord, SkepticReview } from "./schema.js";

const BRIEF_DETAIL = 200;
const STRENGTH = { low: 0.2, medium: 0.5, high: 0.8 } as const;

const brief = (text: string, n = BRIEF_DETAIL): string => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

function objectionJson(o: ObjectionRecord): JsonObject {
  return { kind: o.kind, severity: o.severity, ...(o.legId ? { legId: o.legId } : {}), origin: o.origin, detail: brief(o.detail) };
}

/** SKEPTIC_REVIEW on the take's topic: objections and the Proposer's response per round, the verdict and the review hash. */
export function skepticReviewEnvelope(takeId: string, review: SkepticReview, ts?: string | Date): HcsEnvelope {
  return buildEnvelope({
    type: "SKEPTIC_REVIEW",
    takeId,
    hashes: { thesis: review.thesisHash as `sha256:${string}`, review: review.hash as `sha256:${string}` },
    body: {
      phase: "review",
      status: review.status,
      revised: review.revised,
      unavailable: review.unavailable,
      blocking: review.blocking.length,
      confirmation: review.confirmation.length,
      notes: review.notes.length,
      rounds: review.rounds.map((round) => ({
        objections: round.objections.map(objectionJson),
        responses: round.responses.map((r) => ({ index: r.index, stance: r.stance, rationale: brief(r.rationale, 160) })),
      })),
    },
    ...(ts ? { ts } : {}),
  });
}

/** Graph ops for a review: one node per distinct objection. `existing` lets a repeated review skip nodes it already wrote. */
export function reviewGraphOps(review: SkepticReview, nodes: Readonly<Record<string, GraphNode>>): GraphOp[] {
  const ref = `skeptic:${review.hash}`;
  if (Object.values(nodes).some((n) => n.source?.ref === ref)) return [];
  const goal = Object.values(nodes).find((n) => n.type === "goal");
  const final = review.rounds[review.rounds.length - 1]!.objections;
  const first = review.rounds[0]!;
  const taken = new Map<"finding" | "dead_end", Set<string>>([["finding", new Set()], ["dead_end", new Set()]]);
  const ops: GraphOp[] = [];
  const add = (type: "finding" | "dead_end", content: string, o: ObjectionRecord): void => {
    const skip = taken.get(type)!;
    const id = nextNodeId(nodes, type, skip);
    skip.add(id);
    ops.push({
      op: "add",
      node: {
        id,
        type,
        content: brief(content, MAX_NODE_CONTENT),
        source: { type: "model", ref, label: "skeptic" },
        ...(goal ? { parents: [goal.id] } : {}),
        meta: type === "finding" ? { polarity: -1, strength: STRENGTH[o.severity] } : {},
      },
    });
  };
  for (const o of final) add("finding", `Skeptic (${o.severity} ${o.kind}${o.legId ? `, leg ${o.legId}` : ""}): ${o.detail}`, o);
  if (review.revised) {
    first.objections.forEach((o, i) => {
      if (final.some((f) => sameObjection(f, o))) return;
      const reply = first.responses[i];
      add("dead_end", `Skeptic objection resolved by the revision round (${o.severity} ${o.kind}${o.legId ? `, leg ${o.legId}` : ""}): ${o.detail}${reply ? ` Proposer: ${reply.stance}, ${reply.rationale}` : ""}`, o);
    });
  }
  return ops;
}

export interface RecordGraphDeps {
  db: Db;
  events?: GraphEvents;
  now?: Date;
}

/** Writes the review's nodes to the take's evidence graph (idempotent per review hash). */
export async function recordReviewGraph(deps: RecordGraphDeps, takeId: string, review: SkepticReview): Promise<PersistResult> {
  return persistGraphOps(deps.db, takeId, (state) => reviewGraphOps(review, state.nodes), { ...(deps.events ? { events: deps.events } : {}), ...(deps.now ? { now: deps.now } : {}) });
}
