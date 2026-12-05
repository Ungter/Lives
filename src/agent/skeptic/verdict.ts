// Deterministic consequences of a review (PROPOSAL 6.15 / 7 "Skeptic review"). Pure functions of objection kind and severity:
// nothing the model says in prose, and nothing the take text says, can change the outcome except by changing those two fields,
// and the checks in `codeObjections` hold whatever the model answers.
import { isCheckableOnChain } from "../thesis/rules.js";
import type { Thesis } from "../../shared/schemas.js";
import type { ObjectionRecord, ObjectionKind, ReviewStatus } from "./schema.js";

/** A high-severity objection of one of these kinds blocks execution until the proposal is revised. */
export const BLOCKING_KINDS: readonly ObjectionKind[] = ["wrong_sign_leg", "missing_kill_condition"];

export interface Verdict {
  status: ReviewStatus;
  /** high + wrong_sign_leg / missing_kill_condition: execution is refused until the proposal is revised. */
  blocking: ObjectionRecord[];
  /** medium (and high of other kinds): the owner must confirm explicitly. */
  confirmation: ObjectionRecord[];
  /** low: shown as a note. */
  notes: ObjectionRecord[];
}

export function isBlocking(o: Pick<ObjectionRecord, "kind" | "severity">): boolean {
  return o.severity === "high" && BLOCKING_KINDS.includes(o.kind);
}

export function verdictOf(objections: readonly ObjectionRecord[]): Verdict {
  const blocking: ObjectionRecord[] = [];
  const confirmation: ObjectionRecord[] = [];
  const notes: ObjectionRecord[] = [];
  for (const o of objections) {
    if (isBlocking(o)) blocking.push(o);
    else if (o.severity === "low") notes.push(o);
    else confirmation.push(o);
  }
  const status: ReviewStatus = blocking.length > 0 ? "blocked" : confirmation.length > 0 ? "needs_confirmation" : notes.length > 0 ? "note" : "clear";
  return { status, blocking, confirmation, notes };
}

/**
 * Checks code can make without a model. A thesis with no kill condition that is checkable on chain is blocked even when the Skeptic
 * model returns no objections at all (or was talked into "approving").
 */
export function codeObjections(thesis: Thesis): ObjectionRecord[] {
  const out: ObjectionRecord[] = [];
  if (!thesis.killConditions.some(isCheckableOnChain)) {
    out.push({
      kind: "missing_kill_condition",
      severity: "high",
      detail: "The thesis has no kill condition that can be checked on chain (price cross, health factor, deadline or drawdown).",
      origin: "code",
    });
  }
  return out;
}

export const hasHighSeverity = (objections: readonly ObjectionRecord[]): boolean => objections.some((o) => o.severity === "high");
