// The Skeptic's review loop: objections (separate devil's-advocate prompt) -> Proposer response -> at most ONE revision round -> verdict.
// The model only supplies objections and answers. What those objections MEAN for execution is decided in verdict.ts.
import { systemClock } from "../../lib/clock.js";
import { hashJson } from "../../lib/hash.js";
import { createLogger, type Logger } from "../../lib/log.js";
import type { AgentTool, Clock, LlmClient } from "../../shared/ports.js";
import { objectionMemories, proposerPrompt, skepticPrompt, clean, PROPOSER_SYSTEM, SKEPTIC_SYSTEM } from "./prompt.js";
import {
  ResponseOutputSchema,
  SkepticOutputSchema,
  type ObjectionRecord,
  type Proposal,
  type ProposerResponse,
  type ReviewRound,
  type ReviewTakeInput,
  type SkepticReview,
} from "./schema.js";
import { codeObjections, isBlocking, verdictOf, type Verdict } from "./verdict.js";

export interface SkepticDeps {
  llm: LlmClient;
  clock?: Clock;
  logger?: Logger;
  /** Research tools the Skeptic may call (market_snapshot, web_search, fetch_page). */
  tools?: readonly AgentTool[];
}

export interface ReviewTakeResult {
  /** Model objections (sanitized, validated) plus the ones deterministic code raised. */
  objections: ObjectionRecord[];
  verdict: Verdict;
  /** True when the model call failed: the result then carries a medium objection asking the owner. */
  unavailable: boolean;
}

const MAX_ERROR_CHARS = 160;

function sanitizeObjections(raw: readonly { kind: ObjectionRecord["kind"]; severity: ObjectionRecord["severity"]; legId?: string | undefined; detail: string }[], legIds: ReadonlySet<string>): ObjectionRecord[] {
  const seen = new Set<string>();
  const out: ObjectionRecord[] = [];
  for (const o of raw) {
    const detail = clean(o.detail, 600);
    if (detail.length === 0) continue;
    const legId = o.legId !== undefined && legIds.has(o.legId) ? o.legId : undefined;
    const key = `${o.kind}|${legId ?? ""}|${detail.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: o.kind, severity: o.severity, ...(legId ? { legId } : {}), detail, origin: "skeptic" });
  }
  return out;
}

/** Same kind + leg: the objection survived a revision round. */
const sameObjection = (a: ObjectionRecord, b: ObjectionRecord): boolean => a.kind === b.kind && (a.legId ?? "") === (b.legId ?? "");
export { sameObjection };

/**
 * One review pass: asks the Skeptic model for objections and adds the code-side checks. When the model cannot be reached or keeps
 * returning invalid output the result carries a medium "other" objection (the owner must confirm); a model failure never clears a take.
 */
export async function reviewTake(input: ReviewTakeInput, deps: SkepticDeps): Promise<ReviewTakeResult> {
  const logger = deps.logger ?? createLogger("skeptic");
  const legIds = new Set(input.legs.map((l) => l.id));
  let modelObjections: ObjectionRecord[] = [];
  let unavailable = false;
  try {
    const out = await deps.llm.generateObject({
      schema: SkepticOutputSchema,
      schemaName: "skeptic_objections",
      system: SKEPTIC_SYSTEM,
      prompt: skepticPrompt(input),
      tier: "agent",
      temperature: 0.2,
      activity: "Skeptic reviewing the proposal",
      ...(deps.tools?.length ? { tools: deps.tools, maxSteps: 6 } : {}),
    });
    modelObjections = sanitizeObjections(out.objections, legIds);
  } catch (err) {
    unavailable = true;
    const reason = clean(err instanceof Error ? err.message : String(err), MAX_ERROR_CHARS);
    logger.warn("skeptic unavailable", { takeId: input.take.id, err: reason });
    modelObjections = [
      { kind: "other", severity: "medium", detail: `The Skeptic could not review this take (${reason}). Confirm only if you have checked it yourself.`, origin: "code" },
    ];
  }
  // Code objections come first and are never deduplicated away by a model objection of the same kind.
  const objections = [...codeObjections(input.thesis), ...modelObjections];
  return { objections, verdict: verdictOf(objections), unavailable };
}

/** The Proposer answers each objection. Index-aligned with `objections`; an unanswered one counts as accepted. */
export async function respondToObjections(input: ReviewTakeInput, objections: readonly ObjectionRecord[], deps: SkepticDeps): Promise<ProposerResponse[]> {
  const logger = deps.logger ?? createLogger("skeptic");
  const fallback = (rationale: string): ProposerResponse[] => objections.map((_, index) => ({ index, stance: "accept", rationale }));
  if (objections.length === 0) return [];
  try {
    const out = await deps.llm.generateObject({
      schema: ResponseOutputSchema,
      schemaName: "proposer_responses",
      system: PROPOSER_SYSTEM,
      prompt: proposerPrompt(input, objections),
      tier: "agent",
      temperature: 0.2,
      activity: "Answering the Skeptic's objections",
    });
    return objections.map((_, index) => {
      const found = out.responses.find((r) => r.index === index);
      return found ? { index, stance: found.stance, rationale: clean(found.rationale, 400) || "(no rationale)" } : { index, stance: "accept", rationale: "(no response; treated as accepted)" };
    });
  } catch (err) {
    logger.warn("proposer response failed", { takeId: input.take.id, err: String(err) });
    return fallback("(proposer unavailable; treated as accepted)");
  }
}

/** Builds the proposal revision from the objections to fix (the caller re-runs thesis compilation and planning). Undefined = no revision possible. */
export type ReviseFn = (objections: ObjectionRecord[], current: Proposal) => Promise<Proposal | undefined>;

export interface SkepticRun {
  review: SkepticReview;
  /** The proposal the final round reviewed: the revision when one was made, else the input. */
  proposal: Proposal;
}

/** The objections the revision round must address: everything blocking, plus medium+ the Proposer did not rebut. */
export function objectionsToFix(round: Pick<ReviewRound, "objections" | "responses">): ObjectionRecord[] {
  return round.objections.filter((o, i) => isBlocking(o) || (o.severity !== "low" && round.responses[i]?.stance !== "rebut"));
}

export function buildReview(rounds: ReviewRound[], proposal: Proposal, unavailable: boolean, revised: boolean, clock: Clock): SkepticReview {
  const final = rounds[rounds.length - 1]!;
  const verdict = verdictOf(final.objections);
  const body = {
    v: 1 as const,
    status: verdict.status,
    rounds,
    revised,
    unavailable,
    thesisHash: hashJson(proposal.thesis),
    reviewedAt: new Date(clock.now()).toISOString(),
    blocking: verdict.blocking,
    confirmation: verdict.confirmation,
    notes: verdict.notes,
  };
  return { ...body, hash: hashJson(body) };
}

/** A review that asks the owner to confirm because the Skeptic step itself failed (used when the port throws). */
export function unavailableReview(proposal: Proposal, reason: string, clock: Clock = systemClock): SkepticReview {
  const objections: ObjectionRecord[] = [
    ...codeObjections(proposal.thesis),
    { kind: "other", severity: "medium", detail: `The Skeptic could not review this take (${clean(reason, MAX_ERROR_CHARS)}). Confirm only if you have checked it yourself.`, origin: "code" },
  ];
  return buildReview([{ objections, responses: [] }], proposal, true, false, clock);
}

/**
 * Review + Proposer response + at most one revision round. A blocking objection is retried ONCE through `revise`
 * (thesis/planner re-run with the objections); if the second review still blocks, the take stays blocked. A Proposer rebuttal never
 * waives a blocking objection. Never throws.
 */
export async function runReview(input: ReviewTakeInput, deps: SkepticDeps, revise?: ReviseFn): Promise<SkepticRun> {
  const logger = deps.logger ?? createLogger("skeptic");
  const clock = deps.clock ?? systemClock;
  const first = await reviewTake(input, deps);
  const responses = await respondToObjections(input, first.objections, deps);
  const round1: ReviewRound = { objections: first.objections, responses };
  let proposal: Proposal = { thesis: input.thesis, plan: input.plan, legs: input.legs };
  const rounds: ReviewRound[] = [round1];
  let unavailable = first.unavailable;
  let revised = false;

  const toFix = objectionsToFix(round1);
  if (toFix.length > 0 && revise && !first.unavailable) {
    let next: Proposal | undefined;
    try {
      next = await revise(toFix, proposal);
    } catch (err) {
      logger.warn("revision round failed", { takeId: input.take.id, err: String(err) });
    }
    if (next) {
      proposal = next;
      revised = true;
      const second = await reviewTake({ ...input, ...next }, deps);
      unavailable = unavailable || second.unavailable;
      rounds.push({ objections: second.objections, responses: [] });
    }
  }
  return { review: buildReview(rounds, proposal, unavailable, revised, clock), proposal };
}
