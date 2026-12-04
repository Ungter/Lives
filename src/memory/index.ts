// Profile + hybrid-retrieval memory (lane C, M9, PROPOSAL 6.11). Entry module: see docs/modules.md.
export {
  HARD_RULE_FIELDS,
  OwnerConfirmationRequired,
  SOFT_FIELDS,
  diffProfile,
  getProfile,
  saveProfile,
  type HardRuleField,
  type ProfileDiff,
  type SoftField,
} from "./profile.js";
export {
  DEFAULT_RECENCY_HALF_LIFE_DAYS,
  DEFAULT_WEIGHTS,
  MAX_MEMORY_CHARS,
  MemoryPolicyError,
  UNTRUSTED_MAX_CONFIDENCE,
  getMemory,
  remember,
  retrieve,
  toTsQuery,
  type MemoryDeps,
  type MemoryInputLike,
  type RetrieveQueryLike,
  type RetrieveWeights,
} from "./memory.js";
