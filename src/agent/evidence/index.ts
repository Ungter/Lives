// STUB (lane C, M8 backend): replaced by the evidence graph + conviction engine.
import type { GraphEvents } from "../../shared/ports.js";
import type { ActionDecision, ConvictionInput, GraphOp, GraphState, Profile } from "../../shared/schemas.js";

export interface ApplyGraphOpsResult {
  state: GraphState;
  applied: GraphOp[];
  rejected: { op: GraphOp; reason: string }[];
}

/**
 * Extracts and validates <graph>...</graph> edit ops from the MODEL'S OWN output only (never from untrusted text).
 * Malformed ops are dropped, not thrown.
 */
export function parseGraphOps(modelOutput: string): GraphOp[] {
  throw new Error(`not implemented: lane C (evidence) parseGraphOps(${modelOutput.length} chars)`);
}

/** Strips <graph> and <node markup (and similar control markup) from untrusted posts, news and web text. */
export function sanitizeUntrusted(text: string): string {
  throw new Error(`not implemented: lane C (evidence) sanitizeUntrusted(${text.length} chars)`);
}

/** Pure reducer: applies add/edit/link/remove/fold/unfold to a graph state; invalid ops are returned in `rejected`. */
export function applyGraphOps(state: GraphState, ops: readonly GraphOp[]): ApplyGraphOpsResult {
  throw new Error(`not implemented: lane C (evidence) applyGraphOps(${state.takeId}, ${ops.length} ops)`);
}

/**
 * conviction_t = clamp(conviction_{t-1} + sum(w_i * p_i * s_i) * k, 0, 1), w from a fixed per-source-type table (6.10).
 * `k` defaults to the module constant.
 */
export function scoreConviction(previous: number, inputs: readonly ConvictionInput[], k?: number): number {
  throw new Error(`not implemented: lane C (evidence) scoreConviction(${previous}, ${inputs.length}, ${k})`);
}

/** Below profile.tauExit -> exit; below tauTrim -> trim(profile.trimPct); else hold. requiresApproval from the profile's autonomy settings. */
export function decideAction(conviction: number, profile: Profile): ActionDecision {
  throw new Error(`not implemented: lane C (evidence) decideAction(${conviction}, ${profile.userId})`);
}

/** In-memory pub/sub per take for the live graph UI, with replay for reconnecting clients. */
export function createGraphEvents(): GraphEvents {
  throw new Error("not implemented: lane C (evidence) createGraphEvents");
}
