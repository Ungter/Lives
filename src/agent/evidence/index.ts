// Evidence graph (Self-Context) and conviction engine (PROPOSAL 6.10). Entry module: see docs/modules.md, lane C.
export { parseGraphOps, sanitizeUntrusted, wrapUntrusted } from "./parse.js";
export {
  applyGraphOps,
  emptyGraphState,
  graphSnapshotHash,
  hypothesisStatus,
  nextNodeId,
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
export {
  decideAction,
  labelFinding,
  scoreConviction,
  DEFAULT_K,
  FindingLabelSchema,
  SOURCE_WEIGHTS,
  type ApprovalContext,
  type FindingLabel,
  type LabelFindingInput,
} from "./conviction.js";
export {
  FindingInputSchema,
  recordDecisionNode,
  recordFindings,
  type DecisionDeps,
  type DecisionResult,
  type FindingInput,
  type HcsRecord,
} from "./decisions.js";
export {
  evaluateTrimGuard,
  remainingFraction,
  shouldRearm,
  DEFAULT_TRIM_GUARD,
  type TrimGuardConfig,
  type TrimGuardResult,
  type TrimRecord,
} from "./guards.js";
export {
  createGraphEvents,
  createPgGraphEvents,
  encodeWire,
  GRAPH_EVENTS_CHANNEL,
  type GraphEventEntry,
  type GraphEventHub,
  type GraphEventsOptions,
  type PgGraphEvents,
  type PgGraphEventsOptions,
} from "./events.js";
