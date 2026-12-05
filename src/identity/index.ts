// ERC-8004 identity + reputation and the HCS-14 UAID (N5).
export { ERC8004_HEDERA_TESTNET, agentRef, agentRegistryId, registriesFor, type Erc8004Registries } from "./registries.js";
export { identityRegistryAbi, reputationRegistryAbi } from "./abis.js";
export { UaidError, aidHash, base58Encode, canonicalizeAgentData, createUaid, parseUaid, verifyUaid, type AgentDataInput, type ParsedUaid } from "./uaid.js";
export {
  AGENT_PROFILE,
  DEFAULT_PROFILES,
  PRIMARY_IDENTITY_KEY,
  REGISTRATION_TYPE,
  RegistrationFileSchema,
  SKEPTIC_PROFILE,
  WELL_KNOWN_REGISTRATION_PATH,
  agentUriFor,
  buildRegistrationFile,
  parseRegistrationDataUri,
  registrationDataUri,
  registrationHash,
  registrationText,
  type AgentIdentityProfile,
  type RegistrationContext,
  type RegistrationFile,
} from "./registration.js";
export {
  createIdentityDecoder,
  decodeIdentityCall,
  encodeGiveFeedback,
  encodeRegister,
  encodeSetAgentURI,
  giveFeedbackTx,
  keccakText,
  registerTx,
  setAgentUriTx,
  type FeedbackArgs,
} from "./calldata.js";
export { SIGNATURE_SCHEME, identityRecordHash, signIdentityRecord, signingText, verifyIdentityRecord, type IdentityRecordBody, type SignedIdentityRecord, type VerifyResult } from "./signing.js";
export {
  buildReputationRecord,
  feedbackFileText,
  horizonTag,
  outcomeKind,
  reputationId,
  signalOf,
  type FeedbackContext,
  type FeedbackPayload,
  type OutcomeKind,
  type ReputationRecord,
  type ReputationStatus,
  type Signal,
  type TakeOutcome,
} from "./reputation.js";
export { createMemoryIdentityStore, createPgIdentityStore, type IdentityRow, type IdentityStore } from "./store.js";
export { createPgOutcomeSource, realizedFrom, type OutcomeSource } from "./outcomes.js";
export {
  IdentityError,
  createIdentityService,
  type IdentityService,
  type IdentityServiceDeps,
  type IdentityView,
  type PublishResult,
  type RegisterResult,
  type SendOutcome,
  type SweepSummary,
} from "./service.js";
export { registerIdentityRoutes, type IdentityRouteDeps } from "./routes.js";
export { vaultTemplateCodehash } from "./vault.js";
