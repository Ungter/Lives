// STUB (lane C, M8 backend): replaced by the evidence graph + conviction engine.
import type { GraphEvents } from "../../shared/ports.js";
import type { ActionDecision, ConvictionInput, Profile } from "../../shared/schemas.js";

export { parseGraphOps, sanitizeUntrusted, wrapUntrusted } from "./parse.js";
export {
  applyGraphOps,
  emptyGraphState,
  graphSnapshotHash,
  hypothesisStatus,
  serializeGraph,
  snapshotOf,
  MAX_NODE_CONTENT,
  type ApplyGraphOpsResult,
  type ApplyOptions,
} from "./graph.js";
export {
  appendTurn,
  foldOldTurns,
  foldTurn,
  isBulky,
  loadHistory,
  renderHistory,
  renderTurn,
  stubFor,
  summarizeTurn,
  unfoldTurn,
  unfoldTurns,
  type HistoryTurn,
} from "./history.js";
export {
  convictionSeries,
  latestConviction,
  loadGraphState,
  persistGraphOps,
  recordConviction,
  DEFAULT_CONVICTION,
  type PersistOptions,
  type PersistResult,
} from "./store.js";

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
