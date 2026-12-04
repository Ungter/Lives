// Services: the composition root and the long-running processes (integrate). Entry: `npm run dev` -> ./dev.ts.
export { createRuntime, type Runtime, type RuntimeOptions } from "./runtime.js";
export { buildApiDeps, startApiService, memoriesFor } from "./api.js";
export {
  createEvidenceAgent,
  startMarketSampler,
  withEvidenceSeeding,
  type AgentOutcome,
  type EvidenceAgent,
  type EvidenceAgentDeps,
  type PendingDecision,
  type RawEvidence,
} from "./agent.js";
export { startWatcherServices, type WatcherServices, type WatcherServiceOptions } from "./watcher.js";
export { createFlashExecutorDecoder, createSaucerSwapPositionDecoder, createStaderDecoder, type CalldataDecoder } from "./decoders.js";
export { createPgTriggerStore, startEntryTriggers, type EntryTriggers, type TriggerStore } from "./triggers.js";
export { createManualPriceSource, type ManualPriceSource } from "./prices.js";
export { createAgentToolkit, createToolDeps, toolkitConfiguration } from "./toolkit.js";
