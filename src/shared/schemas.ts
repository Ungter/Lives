// Shared zod schemas and inferred types. Every lane codes against this file; extend, never break.
// Source of truth: PROPOSAL.md (section numbers in comments). zod 3.25 API (what Hedera Agent Kit v4 and the AI SDK use).
import { z } from "zod";

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

export const NetworkSchema = z.enum(["testnet", "mainnet"]);
export type Network = z.infer<typeof NetworkSchema>;

/** Hedera entity ID such as 0.0.11706336. */
export const HederaIdSchema = z.string().regex(/^\d+\.\d+\.\d+$/, "expected a Hedera ID like 0.0.1234");
export type HederaId = z.infer<typeof HederaIdSchema>;

export const EvmAddressSchema = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "expected a 20-byte 0x address");
export type EvmAddress = z.infer<typeof EvmAddressSchema>;

/** 0x-prefixed hex bytes of any length (calldata, paths). */
export const HexSchema = z.string().regex(/^0x([0-9a-fA-F]{2})*$/, "expected 0x-prefixed hex bytes");
export type Hex = z.infer<typeof HexSchema>;

/** bytes32 take ID, as stored in takes.id and emitted by the vault. */
export const TakeIdSchema = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "expected a bytes32 take ID");
export type TakeId = z.infer<typeof TakeIdSchema>;

/** Hash string produced by lib/hash.ts: "sha256:<64 hex>". */
export const Sha256Schema = z.string().regex(/^sha256:[0-9a-f]{64}$/, "expected sha256:<hex>");
export type Sha256 = z.infer<typeof Sha256Schema>;

/** Non-negative integer amount in base units (tinybar, token smallest unit) as a decimal string; JSON-safe, no floats. */
export const AmountSchema = z.string().regex(/^\d+$/, "expected a non-negative integer string in base units");
export type Amount = z.infer<typeof AmountSchema>;

/** Catalog key of an asset (e.g. "HBAR", "SAUCE", "USDC", "HBARX"). The LLM may only pick values that exist in the catalog. */
export const AssetIdSchema = z.string().regex(/^[A-Za-z0-9._-]{1,32}$/, "expected a catalog asset key");
export type AssetId = z.infer<typeof AssetIdSchema>;

/** Price pair such as "HBAR/USD". */
export const PricePairSchema = z.string().regex(/^[A-Z0-9._-]+\/[A-Z0-9._-]+$/, "expected a pair like HBAR/USD");
export type PricePair = z.infer<typeof PricePairSchema>;

/** Lending market: Bonzo reserve symbol (e.g. "HBAR") or reserve address. */
export const MarketIdSchema = z.string().min(1).max(64);
export type MarketId = z.infer<typeof MarketIdSchema>;

/** 0 spot only, 1 + staking/LP, 2 + lending yield, 3 + borrowing (6.3). */
export const RiskDialSchema = z.number().int().min(0).max(3);
export type RiskDial = z.infer<typeof RiskDialSchema>;

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(JsonValueSchema), z.record(JsonValueSchema)]),
);
export const JsonObjectSchema = z.record(JsonValueSchema);
export type JsonObject = z.infer<typeof JsonObjectSchema>;

export const VenueIdSchema = z.enum([
  "hedera_core",
  "saucerswap_v1",
  "saucerswap_v2",
  "stader",
  "sodax",
  "bonzo",
  "hliquity",
  "vault",
  // Additional bridges (N10): explicit bridge in/out only; SODAX stays the default bridge.
  "layerzero",
  "ccip",
  "axelar",
]);
export type VenueId = z.infer<typeof VenueIdSchema>;

// ---------------------------------------------------------------------------
// Catalog (the allowlist the thesis compiler and planner pick from)
// ---------------------------------------------------------------------------

export const AssetKindSchema = z.enum(["native", "hts", "erc20", "lst", "lp", "stock", "stable", "event"]);
export type AssetKind = z.infer<typeof AssetKindSchema>;

export const CatalogAssetSchema = z.object({
  id: AssetIdSchema,
  symbol: z.string().min(1),
  name: z.string().min(1),
  kind: AssetKindSchema,
  decimals: z.number().int().min(0).max(36),
  /** Networks where the asset can be held or traded. */
  networks: z.array(NetworkSchema).min(1),
  /** HTS token ID per network (undefined for native HBAR). */
  tokenIds: z.object({ testnet: HederaIdSchema.optional(), mainnet: HederaIdSchema.optional() }).default({}),
  evmAddresses: z.object({ testnet: EvmAddressSchema.optional(), mainnet: EvmAddressSchema.optional() }).default({}),
  /** Pyth Hermes price feed ID (hex, no 0x) for USD valuation. */
  pythFeedId: z.string().optional(),
  /** Venues that can trade or hold it (subject to the network matrix). */
  venues: z.array(VenueIdSchema).default([]),
  /** Lowest risk dial that may hold the asset (0 spot ... 3 borrowing). */
  minRiskDial: RiskDialSchema.default(0),
  tags: z.array(z.string()).default([]),
});
export type CatalogAsset = z.infer<typeof CatalogAssetSchema>;

export const CatalogSchema = z.object({
  network: NetworkSchema,
  assets: z.array(CatalogAssetSchema),
});
export type Catalog = z.infer<typeof CatalogSchema>;

// ---------------------------------------------------------------------------
// Thesis (6.2)
// ---------------------------------------------------------------------------

export const ExposureSchema = z.object({
  factor: z.string().min(1),
  sign: z.union([z.literal(1), z.literal(-1)]),
  assets: z.array(AssetIdSchema).min(1),
});
export type Exposure = z.infer<typeof ExposureSchema>;

export const KillConditionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("priceCross"), pair: PricePairSchema, op: z.enum(["<", ">"]), level: z.number().positive() }),
  z.object({ kind: z.literal("healthFactorBelow"), market: MarketIdSchema, level: z.number().positive() }),
  z.object({ kind: z.literal("timeAfter"), unix: z.number().int().positive() }),
  z.object({ kind: z.literal("drawdownBelow"), bps: z.number().int().positive().max(10_000) }),
  z.object({ kind: z.literal("evidence"), convictionBelow: z.number().min(0).max(1) }),
]);
export type KillCondition = z.infer<typeof KillConditionSchema>;

export const ThesisEventSchema = z.object({ question: z.string().min(1), side: z.enum(["yes", "no"]) });
export type ThesisEvent = z.infer<typeof ThesisEventSchema>;

export const ThesisSchema = z.object({
  direction: z.enum(["long", "short", "relative"]),
  exposures: z.array(ExposureSchema).min(1),
  events: z.array(ThesisEventSchema).optional(),
  horizonDays: z.number().positive(),
  /** Model-stated, informational only. */
  confidence: z.number().min(0).max(1),
  /** Each becomes a hypothesis node in the evidence graph. */
  assumptions: z.array(z.string()),
  /** At least one machine-checkable condition is mandatory. */
  killConditions: z.array(KillConditionSchema).min(1),
});
export type Thesis = z.infer<typeof ThesisSchema>;

export const ThesisResultSchema = z.union([
  z.object({ ok: z.literal(true), thesis: ThesisSchema }),
  z.object({ ok: z.literal(false), needsClarification: z.object({ questions: z.array(z.string()).min(1) }) }),
  z.object({ ok: z.literal(false), rejected: z.object({ reason: z.string().min(1) }) }),
]);
export type ThesisResult = z.infer<typeof ThesisResultSchema>;

// ---------------------------------------------------------------------------
// Profile (6.11, section 8 profiles columns)
// ---------------------------------------------------------------------------

export const CapsSchema = z.object({
  /** USD-normalized caps (Pyth). */
  perTxUsd: z.number().nonnegative().default(250),
  perDayUsd: z.number().nonnegative().default(500),
  perTakeUsd: z.number().nonnegative().default(250),
  maxSlippageBps: z.number().int().min(0).max(10_000).default(100),
  maxPriceImpactBps: z.number().int().min(0).max(10_000).default(200),
  /** Basket weight limits enforced by the planner's normalizer (6.3). Fractions of the take. */
  maxLegWeight: z.number().min(0).max(1).default(0.5),
  maxVenueWeight: z.number().min(0).max(1).default(0.7),
  /** Native HBAR held back for gas and HSS scheduling. */
  reserveHbar: z.number().nonnegative().default(5),
  /** x402 data spend caps (USD). */
  dataPerRequestUsd: z.number().nonnegative().default(0.05),
  dataPerTakeUsd: z.number().nonnegative().default(1),
  dataPerDayUsd: z.number().nonnegative().default(3),
});
export type Caps = z.infer<typeof CapsSchema>;

/** Bounds of a rule module's self-check interval (seconds): 5 minutes to 30 days. Mirrored by RuleSchedule.sol. */
export const CHECK_INTERVAL_MIN_SEC = 300;
export const CHECK_INTERVAL_MAX_SEC = 30 * 86_400;

export const ProfileSchema = z.object({
  userId: z.string().min(1).default("default"),
  riskDial: RiskDialSchema.default(1),
  maxLeverage: z.number().min(1).max(10).default(1),
  bannedAssets: z.array(AssetIdSchema).default([]),
  /** Unknown venue ids are dropped, so a profile saved with a since-removed venue still loads. */
  preferredVenues: z.preprocess((v) => (Array.isArray(v) ? v.filter((id) => VenueIdSchema.safeParse(id).success) : v), z.array(VenueIdSchema).default([])),
  /** Conviction below tauTrim trims; below tauExit fully exits (6.10). tauExit < tauTrim. */
  tauTrim: z.number().min(0).max(1).default(0.4),
  tauExit: z.number().min(0).max(1).default(0.2),
  trimPct: z.number().min(0).max(100).default(25),
  caps: CapsSchema.default({}),
  /** Moves above this USD value need owner approval; below it the agent acts alone. */
  autonomyThresholdUsd: z.number().nonnegative().default(100),
  /** Default kill condition when the user gives none (6.2). */
  maxDrawdownBps: z.number().int().positive().max(10_000).default(2000),
  /**
   * How often a take's on-chain rule module wakes itself up through the Hedera Schedule Service to re-check its kill conditions (S4). Each
   * check costs HBAR (about 2.6 HBAR measured on testnet), so a shorter interval is a faster reaction at a higher cost. A take may override it.
   */
  checkIntervalSec: z.number().int().min(CHECK_INTERVAL_MIN_SEC).max(CHECK_INTERVAL_MAX_SEC).default(3_600),
  version: z.number().int().nonnegative().default(1),
  ownerSig: z.string().optional(),
});
export type Profile = z.infer<typeof ProfileSchema>;

export function defaultProfile(userId = "default"): Profile {
  return ProfileSchema.parse({ userId });
}

// ---------------------------------------------------------------------------
// Legs, exit routes, plan (6.3, 6.4, 6.7)
// ---------------------------------------------------------------------------

/** Mirrors the vault's `ExitRoute { adapter, path, maxSlippageBps }`, plus a human-readable asset path. */
export const ExitRouteSchema = z.object({
  venue: VenueIdSchema,
  adapter: EvmAddressSchema.optional(),
  /** ABI/packed path bytes understood by the adapter. */
  path: HexSchema.optional(),
  /** Asset hops of the unwind, e.g. ["HBARX", "HBAR", "USDC"]. */
  assets: z.array(AssetIdSchema).min(1),
  maxSlippageBps: z.number().int().min(0).max(10_000),
});
export type ExitRoute = z.infer<typeof ExitRouteSchema>;

export const LegStatusSchema = z.enum(["planned", "executing", "open", "exited", "failed"]);
export type LegStatus = z.infer<typeof LegStatusSchema>;

export const LegSchema = z.object({
  id: z.string().min(1),
  venue: VenueIdSchema,
  /** Venue action: swap, stake, supply, borrow, addLiquidity, ... */
  action: z.string().min(1),
  asset: AssetIdSchema,
  /** Fraction of the take notional, 0..1 (after the deterministic normalizer). */
  weight: z.number().min(0).max(1),
  amountUsd: z.number().nonnegative().optional(),
  /** Why this leg expresses the thesis. */
  reason: z.string().min(1),
  /** Sign check: why this leg gains if the thesis is right. */
  gainsIfRight: z.string().min(1),
  exitRoute: ExitRouteSchema.optional(),
  /** Plan step IDs that implement the leg. */
  stepIds: z.array(z.string()).default([]),
  status: LegStatusSchema.default("planned"),
  /** Actual amounts from receipts, filled by the executor (6.4 accounting). */
  entryAmounts: z.record(AmountSchema).optional(),
});
export type Leg = z.infer<typeof LegSchema>;

export const StepKindSchema = z.enum(["native", "evm", "asyncIntent"]);
export type StepKind = z.infer<typeof StepKindSchema>;

export const PreconditionSchema = z.object({
  kind: z.enum(["associated", "approved", "balanceAtLeast", "simulationOk", "policyApproved", "stepDone", "custom"]),
  description: z.string(),
  params: JsonObjectSchema.default({}),
});
export type Precondition = z.infer<typeof PreconditionSchema>;

export const CompensationSchema = z.object({
  /** What the engine does when the step (or a later one) fails: reroute to USDC, keep as cash, unwind, none. */
  action: z.enum(["none", "rerouteToUsdc", "keepAsCash", "unwind", "custom"]),
  description: z.string(),
  params: JsonObjectSchema.default({}),
});
export type Compensation = z.infer<typeof CompensationSchema>;

export const PlanStepSchema = z.object({
  id: z.string().min(1),
  kind: StepKindSchema,
  venue: VenueIdSchema,
  action: z.string().min(1),
  /** Venue-specific JSON params. The executor hands them to the matching VenueAdapter / tool. */
  params: JsonObjectSchema.default({}),
  /** IDs of steps that must succeed first (DAG). */
  dependsOn: z.array(z.string()).default([]),
  preconditions: z.array(PreconditionSchema).default([]),
  compensation: CompensationSchema,
  /** EVM steps must be simulated (mirror /contracts/call estimate) before sending. */
  requiresSimulation: z.boolean(),
  /** Unique per step; no step retries without it (executions.idempotency_key). */
  idempotencyKey: z.string().min(1),
  legId: z.string().optional(),
  /** USD value of the step, used by the policy layer. */
  usdValue: z.number().nonnegative().optional(),
});
export type PlanStep = z.infer<typeof PlanStepSchema>;

export const PlanSchema = z.object({
  version: z.literal(1).default(1),
  takeId: TakeIdSchema,
  network: NetworkSchema,
  notionalUsd: z.number().nonnegative(),
  steps: z.array(PlanStepSchema).min(1),
  createdAt: z.string().datetime().optional(),
});
export type Plan = z.infer<typeof PlanSchema>;

/** Output of planBasket. */
export const BasketPlanSchema = z.object({ plan: PlanSchema, legs: z.array(LegSchema).min(1) });
export type BasketPlan = z.infer<typeof BasketPlanSchema>;

// ---------------------------------------------------------------------------
// Take (7, section 8)
// ---------------------------------------------------------------------------

export const TakeStatusSchema = z.enum(["draft", "armed", "open", "partial", "closed", "rejected", "expired"]);
export type TakeStatus = z.infer<typeof TakeStatusSchema>;

export const TakeSourceSchema = z.enum(["app", "x"]);
export type TakeSource = z.infer<typeof TakeSourceSchema>;

export const TakeSchema = z.object({
  id: TakeIdSchema,
  userId: z.string().min(1),
  source: TakeSourceSchema.default("app"),
  sourcePostId: z.string().optional(),
  text: z.string().min(1),
  status: TakeStatusSchema,
  hcsTopic: HederaIdSchema.optional(),
  network: NetworkSchema,
  amountUsd: z.number().positive(),
  riskDialOverride: RiskDialSchema.optional(),
  thesis: ThesisSchema.optional(),
  plan: PlanSchema.optional(),
  legs: z.array(LegSchema).default([]),
  createdAt: z.string().datetime(),
  closedAt: z.string().datetime().optional(),
});
export type Take = z.infer<typeof TakeSchema>;

export const ExitReasonSourceSchema = z.enum(["agent", "owner", "rule"]);
export type ExitSource = z.infer<typeof ExitReasonSourceSchema>;

// ---------------------------------------------------------------------------
// Evidence graph (6.10)
// ---------------------------------------------------------------------------

export const GraphNodeTypeSchema = z.enum(["goal", "subgoal", "hypothesis", "finding", "dead_end", "decision"]);
export type GraphNodeType = z.infer<typeof GraphNodeTypeSchema>;

export const GraphNodeStatusSchema = z.enum(["active", "supported", "disproved", "resolved", "superseded"]);
export type GraphNodeStatus = z.infer<typeof GraphNodeStatusSchema>;

export const FindingSourceTypeSchema = z.enum([
  "oracle",
  "onchain",
  "news",
  "x_post",
  "web",
  "x402",
  "model",
  "user",
]);
export type FindingSourceType = z.infer<typeof FindingSourceTypeSchema>;

export const GraphSourceSchema = z.object({
  type: FindingSourceTypeSchema,
  /** URL, tx ID, post ID, oracle pair, ... */
  ref: z.string().optional(),
  label: z.string().optional(),
});
export type GraphSource = z.infer<typeof GraphSourceSchema>;

/** Conviction inputs and bookkeeping that apply to findings. The LLM labels polarity and strength; code scores. */
export const GraphMetaSchema = z.object({
  polarity: z.union([z.literal(-1), z.literal(1)]).optional(),
  strength: z.number().min(0).max(1).optional(),
  /** Hypothesis node IDs the finding bears on. */
  bearsOn: z.array(z.string()).optional(),
  /** x402 data cost attributed to the finding. */
  costUsd: z.number().nonnegative().optional(),
  /** x402 payment behind the finding (N4): atomic amount, asset ("USDC" / "HBAR"), settlement tx id and endpoint. */
  cost: z
    .object({
      amount: z.string(),
      token: z.string(),
      txId: z.string().optional(),
      usd: z.number().nonnegative().optional(),
      endpoint: z.string().optional(),
    })
    .optional(),
  /** Set when a fold replaced bulky content with a stub. */
  foldedSummary: z.string().optional(),
});
export type GraphMeta = z.infer<typeof GraphMetaSchema>;

export const GraphNodeSchema = z.object({
  id: z.string().min(1),
  takeId: z.string().min(1),
  type: GraphNodeTypeSchema,
  content: z.string(),
  source: GraphSourceSchema.optional(),
  status: GraphNodeStatusSchema.default("active"),
  /** false when folded out of the visible context. */
  visible: z.boolean().default(true),
  parents: z.array(z.string()).default([]),
  meta: GraphMetaSchema.default({}),
  createdAt: z.string().datetime().optional(),
});
export type GraphNode = z.infer<typeof GraphNodeSchema>;

const GraphNodeDraftSchema = z.object({
  id: z.string().min(1).optional(),
  type: GraphNodeTypeSchema,
  content: z.string(),
  source: GraphSourceSchema.optional(),
  status: GraphNodeStatusSchema.optional(),
  parents: z.array(z.string()).optional(),
  meta: GraphMetaSchema.optional(),
});

export const GraphOpSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("add"), node: GraphNodeDraftSchema }),
  z.object({
    op: z.literal("edit"),
    id: z.string().min(1),
    patch: z.object({
      content: z.string().optional(),
      status: GraphNodeStatusSchema.optional(),
      meta: GraphMetaSchema.optional(),
      source: GraphSourceSchema.optional(),
    }),
  }),
  z.object({ op: z.literal("link"), from: z.string().min(1), to: z.string().min(1), relation: z.string().optional() }),
  z.object({ op: z.literal("remove"), id: z.string().min(1) }),
  z.object({ op: z.literal("fold"), ids: z.array(z.string().min(1)).min(1), summary: z.string().min(1) }),
  z.object({ op: z.literal("unfold"), ids: z.array(z.string().min(1)).min(1) }),
]);
export type GraphOp = z.infer<typeof GraphOpSchema>;

// ---------------------------------------------------------------------------
// Agent activity: the steps an agent run takes, streamed to the web and kept per take (src/agent/activity.ts)
// ---------------------------------------------------------------------------

export const AgentPhaseSchema = z.enum(["intake", "thesis", "plan", "skeptic", "morph", "execute", "rules", "monitor"]);
export type AgentPhase = z.infer<typeof AgentPhaseSchema>;

/** phase: a stage of the run (its children carry parentId); thinking: a model turn; tool: one tool call; message/result/error: notes. */
export const AgentStepKindSchema = z.enum(["phase", "thinking", "tool", "message", "result", "error"]);
export type AgentStepKind = z.infer<typeof AgentStepKindSchema>;

export const AgentStepStatusSchema = z.enum(["running", "done", "error"]);
export type AgentStepStatus = z.infer<typeof AgentStepStatusSchema>;

/** One step. A step is sent again whenever it changes (running, then done or error): consumers upsert by `id`. */
export const AgentStepSchema = z.object({
  id: z.string().min(1),
  /** One agent run: a compose, a clarify, a confirm, a monitoring pass. */
  runId: z.string().min(1),
  takeId: z.string().optional(),
  /** Order of creation within the run. */
  seq: z.number().int().nonnegative(),
  /** The phase step this step belongs to. */
  parentId: z.string().optional(),
  ts: z.string().datetime(),
  phase: AgentPhaseSchema,
  kind: AgentStepKindSchema,
  /** Short label, e.g. "Searching the web", "Read coindesk.com". */
  title: z.string().min(1).max(160),
  /** What happened, one or two sentences. */
  summary: z.string().max(600).optional(),
  tool: z.object({ name: z.string().min(1), input: z.string().max(600).optional(), output: z.string().max(600).optional() }).optional(),
  status: AgentStepStatusSchema,
  durationMs: z.number().int().nonnegative().optional(),
});
export type AgentStep = z.infer<typeof AgentStepSchema>;

export const GraphEventSchema = z.discriminatedUnion("kind", [
  /** A step of an agent run on this take (compose, confirm, monitoring). */
  z.object({ kind: z.literal("agent_step"), takeId: z.string(), ts: z.string(), step: AgentStepSchema }),
  z.object({ kind: z.literal("graph_ops"), takeId: z.string(), ts: z.string(), ops: z.array(GraphOpSchema), nodes: z.array(GraphNodeSchema) }),
  z.object({ kind: z.literal("conviction"), takeId: z.string(), ts: z.string(), value: z.number(), delta: z.number(), findingId: z.string().optional() }),
  z.object({ kind: z.literal("take_status"), takeId: z.string(), ts: z.string(), status: TakeStatusSchema }),
  z.object({ kind: z.literal("hcs"), takeId: z.string(), ts: z.string(), type: z.string(), topicId: z.string(), seq: z.number().int() }),
]);
export type GraphEvent = z.infer<typeof GraphEventSchema>;

// ---------------------------------------------------------------------------
// HCS envelope (6.12)
// ---------------------------------------------------------------------------

export const HcsMessageTypeSchema = z.enum([
  "IDENTITY",
  "POLICY_SET",
  /** Post-tool audit of one agent tool call (HAK hook), separate from the policy set itself. */
  "TOOL_AUDIT",
  "TAKE_OPENED",
  "THESIS",
  "PLAN",
  "LEG_EXECUTED",
  "FLASH_EXECUTED",
  "RULE_DEPLOYED",
  "EVIDENCE",
  "CONVICTION",
  "TRIM",
  "EXIT",
  "POSTMORTEM",
  "MEMORY_DIFF",
  "X402_PAYMENT",
  "BRIDGE_OUT",
  "BRIDGE_IN",
  "SKEPTIC_REVIEW",
  "APPROVAL_REQUESTED",
  "APPROVAL_RESOLVED",
  "REPUTATION",
  "SKILL_SAVED",
  "SCHEDULE_ARMED",
  "X_REPLY",
]);
export type HcsMessageType = z.infer<typeof HcsMessageTypeSchema>;

export const HcsRefsSchema = z
  .object({
    post: z.string().optional(),
    txs: z.array(z.string()).optional(),
    vault: z.string().optional(),
  })
  .catchall(JsonValueSchema);
export type HcsRefs = z.infer<typeof HcsRefsSchema>;

export const HcsEnvelopeSchema = z.object({
  v: z.literal(1),
  type: HcsMessageTypeSchema,
  takeId: z.string().optional(),
  ts: z.string().datetime(),
  refs: HcsRefsSchema.optional(),
  /** Named content hashes, e.g. { thesis, plan, graph } as "sha256:<hex>". */
  hashes: z.record(Sha256Schema).optional(),
  body: JsonObjectSchema,
});
export type HcsEnvelope = z.infer<typeof HcsEnvelopeSchema>;

// ---------------------------------------------------------------------------
// Policy (6.5)
// ---------------------------------------------------------------------------

export const PolicyStageSchema = z.enum(["preTool", "postNormalize", "postCore", "postTool"]);
export type PolicyStage = z.infer<typeof PolicyStageSchema>;

export const ToolPhaseSchema = z.enum(["intake", "plan", "execute", "monitor", "factory"]);
export type ToolPhase = z.infer<typeof ToolPhaseSchema>;

export const TxRequestSchema = z.object({
  /** Contract to call. */
  target: EvmAddressSchema,
  calldata: HexSchema,
  /** Native value in TINYBARS (8 dp) as a decimal string. lib/rpc.ts converts to weibar for JSON-RPC sends. */
  value: AmountSchema.default("0"),
});
export type TxRequest = z.infer<typeof TxRequestSchema>;

export const PolicyContextSchema = z.object({
  network: NetworkSchema,
  phase: ToolPhaseSchema.optional(),
  takeId: z.string().optional(),
  toolName: z.string().optional(),
  venue: VenueIdSchema.optional(),
  action: z.string().optional(),
  /** Normalized tool parameters (postNormalize onward). */
  params: JsonObjectSchema.optional(),
  /** Decoded transaction (postCore). */
  tx: TxRequestSchema.optional(),
  assets: z.array(AssetIdSchema).optional(),
  usdValue: z.number().nonnegative().optional(),
  slippageBps: z.number().optional(),
  leverage: z.number().optional(),
  profile: ProfileSchema.optional(),
  /** Whether the caller is a user-initiated action (owner) or the autonomous agent. */
  actor: z.enum(["agent", "owner"]).default("agent"),
  /** Post-tool: result summary. */
  result: JsonObjectSchema.optional(),
});
export type PolicyContext = z.infer<typeof PolicyContextSchema>;

export const PolicyReasonSchema = z.object({
  rule: z.string(),
  message: z.string(),
  severity: z.enum(["info", "warn", "block"]).default("block"),
});
export type PolicyReason = z.infer<typeof PolicyReasonSchema>;

export const PolicyDecisionSchema = z.object({
  stage: PolicyStageSchema,
  outcome: z.enum(["allow", "deny", "needs_approval"]),
  reasons: z.array(PolicyReasonSchema).default([]),
  /** Parameter overrides the policy applied (e.g. clamped slippage). */
  adjustedParams: JsonObjectSchema.optional(),
});
export type PolicyDecision = z.infer<typeof PolicyDecisionSchema>;

export const SpendRecordSchema = z.object({
  takeId: z.string().optional(),
  usd: z.number().nonnegative(),
  asset: AssetIdSchema.optional(),
  kind: z.enum(["trade", "data", "gas", "flash"]).default("trade"),
  txId: z.string().optional(),
  ts: z.string().datetime().optional(),
});
export type SpendRecord = z.infer<typeof SpendRecordSchema>;

/** Output of compileProfileToPolicy: the numbers the policy engine and the vault limits use. */
export const PolicyParamsSchema = z.object({
  allowedPhases: z.array(ToolPhaseSchema),
  maxLeverage: z.number(),
  bannedAssets: z.array(AssetIdSchema),
  perTxUsd: z.number(),
  perDayUsd: z.number(),
  perTakeUsd: z.number(),
  maxSlippageBps: z.number(),
  autonomyThresholdUsd: z.number(),
  allowedVenues: z.array(VenueIdSchema),
  /** Hash of the compiled policy; published as POLICY_SET. */
  hash: Sha256Schema,
});
export type PolicyParams = z.infer<typeof PolicyParamsSchema>;

export const ToolDescriptorSchema = z.object({
  name: z.string(),
  description: z.string(),
  phases: z.array(ToolPhaseSchema),
  networks: z.array(NetworkSchema),
  readOnly: z.boolean(),
});
export type ToolDescriptor = z.infer<typeof ToolDescriptorSchema>;

// ---------------------------------------------------------------------------
// Venues, quotes, prices (6.6)
// ---------------------------------------------------------------------------

export const QuoteRequestSchema = z.object({
  network: NetworkSchema,
  action: z.string().min(1),
  assetIn: AssetIdSchema,
  assetOut: AssetIdSchema.optional(),
  /** Base units of assetIn. */
  amountIn: AmountSchema,
  slippageBps: z.number().int().min(0).max(10_000).optional(),
  params: JsonObjectSchema.optional(),
});
export type QuoteRequest = z.infer<typeof QuoteRequestSchema>;

export const QuoteSchema = z.object({
  venue: VenueIdSchema,
  action: z.string(),
  assetIn: AssetIdSchema,
  assetOut: AssetIdSchema.optional(),
  amountIn: AmountSchema,
  amountOut: AmountSchema,
  /** amountOut after slippage. */
  minAmountOut: AmountSchema,
  priceImpactBps: z.number(),
  /** Asset hops of the route. */
  route: z.array(AssetIdSchema),
  gasEstimate: z.number().int().nonnegative().optional(),
  /** Unix ms after which the quote should be refreshed. */
  expiresAt: z.number().optional(),
  /** Venue-specific extras the adapter needs again in buildTx (e.g. encoded path). */
  details: JsonObjectSchema.optional(),
});
export type Quote = z.infer<typeof QuoteSchema>;

export const BuildTxRequestSchema = z.object({
  network: NetworkSchema,
  action: z.string().min(1),
  /** The vault (or operator) that sends and receives. */
  account: EvmAddressSchema,
  quote: QuoteSchema.optional(),
  params: JsonObjectSchema.optional(),
});
export type BuildTxRequest = z.infer<typeof BuildTxRequestSchema>;

export const PriceSourceNameSchema = z.enum(["pyth", "chainlink", "saucerswap", "mock", "sodax"]);
export type PriceSourceName = z.infer<typeof PriceSourceNameSchema>;

export const PriceTickSchema = z.object({
  pair: PricePairSchema,
  price: z.number().positive(),
  /** Confidence interval half-width in the same units as price. */
  confidence: z.number().nonnegative(),
  /** Unix seconds of the publish time (stale-data checks use this). */
  publishTime: z.number().int().nonnegative(),
  source: PriceSourceNameSchema,
});
export type PriceTick = z.infer<typeof PriceTickSchema>;

// ---------------------------------------------------------------------------
// Execution (6.4)
// ---------------------------------------------------------------------------

export const StepStatusSchema = z.enum(["pending", "simulated", "submitted", "settled", "failed", "skipped", "compensated"]);
export type StepStatus = z.infer<typeof StepStatusSchema>;

export const StepResultSchema = z.object({
  stepId: z.string(),
  status: StepStatusSchema,
  txId: z.string().optional(),
  dryRun: z.boolean().default(false),
  error: z.string().optional(),
  /** Actual amounts in/out from the receipt (not quotes). */
  amounts: z.record(AmountSchema).optional(),
  receipt: JsonObjectSchema.optional(),
});
export type StepResult = z.infer<typeof StepResultSchema>;

export const ExecutionReportSchema = z.object({
  takeId: z.string(),
  status: TakeStatusSchema,
  steps: z.array(StepResultSchema),
  dryRun: z.boolean(),
  hcs: z.array(z.object({ type: HcsMessageTypeSchema, topicId: z.string(), seq: z.number().int() })).default([]),
});
export type ExecutionReport = z.infer<typeof ExecutionReportSchema>;

export const TakeStatusReportSchema = z.object({
  takeId: z.string(),
  status: TakeStatusSchema,
  legs: z.array(LegSchema),
  steps: z.array(StepResultSchema),
  pnlUsd: z.number().optional(),
  hcsTopic: z.string().optional(),
  updatedAt: z.string().datetime(),
});
export type TakeStatusReport = z.infer<typeof TakeStatusReportSchema>;

// ---------------------------------------------------------------------------
// Watcher (6.9)
// ---------------------------------------------------------------------------

/** Inputs for pure kill-condition evaluation. */
export const KillSnapshotSchema = z.object({
  /** Unix seconds. */
  now: z.number().int(),
  prices: z.record(PriceTickSchema).default({}),
  healthFactors: z.record(z.number()).default({}),
  drawdownBps: z.number().optional(),
  conviction: z.number().min(0).max(1).optional(),
  /** Maximum age (seconds) of a price before it is ignored as stale. */
  maxPriceAgeSec: z.number().positive().default(120),
});
export type KillSnapshot = z.infer<typeof KillSnapshotSchema>;

export const KillEvaluationSchema = z.object({
  condition: KillConditionSchema,
  triggered: z.boolean(),
  /** false when the input needed to decide was missing or stale; never triggers in that case. */
  decidable: z.boolean(),
  reason: z.string(),
  observed: z.number().optional(),
});
export type KillEvaluation = z.infer<typeof KillEvaluationSchema>;

// ---------------------------------------------------------------------------
// Memory (6.11)
// ---------------------------------------------------------------------------

export const MemoryKindSchema = z.enum(["lesson", "episode", "preference"]);
export type MemoryKind = z.infer<typeof MemoryKindSchema>;
export const MemoryProvenanceSchema = z.enum(["user_stated", "inferred", "untrusted_source"]);
export type MemoryProvenance = z.infer<typeof MemoryProvenanceSchema>;

export const MemoryInputSchema = z.object({
  userId: z.string().min(1),
  kind: MemoryKindSchema,
  text: z.string().min(1),
  confidence: z.number().min(0).max(1).default(0.5),
  provenance: MemoryProvenanceSchema,
  takeId: z.string().optional(),
  /** Outcome signal used by retrieval (e.g. realized P&L sign), -1..1. */
  outcome: z.number().min(-1).max(1).optional(),
  /** Supersedes (sets valid_to on) these memory IDs. */
  supersedes: z.array(z.string()).optional(),
});
export type MemoryInput = z.infer<typeof MemoryInputSchema>;

export const MemorySchema = MemoryInputSchema.extend({
  id: z.string(),
  validFrom: z.string().datetime(),
  validTo: z.string().datetime().nullable(),
});
export type Memory = z.infer<typeof MemorySchema>;

export const RetrieveQuerySchema = z.object({
  userId: z.string().min(1),
  query: z.string().min(1),
  k: z.number().int().positive().max(50).default(5),
  kinds: z.array(MemoryKindSchema).optional(),
});
export type RetrieveQuery = z.infer<typeof RetrieveQuerySchema>;

export const ScoredMemorySchema = z.object({
  memory: MemorySchema,
  score: z.number(),
  parts: z.object({ bm25: z.number(), cosine: z.number(), recency: z.number(), outcome: z.number() }),
});
export type ScoredMemory = z.infer<typeof ScoredMemorySchema>;

// Nightly consolidation diff (6.11, 6.12): what the model proposes and what memory_diffs.diff stores.

export const MemoryDiffAddSchema = z.object({
  kind: MemoryKindSchema,
  text: z.string().trim().min(1).max(1_000),
  confidence: z.number().min(0).max(1).default(0.5),
  /** The model's claim; code clamps it (user_stated needs a user correction that day, third-party takes are untrusted_source). */
  provenance: MemoryProvenanceSchema.default("inferred"),
  takeId: z.string().optional(),
  /** Set by code from the take's realized P&L, never by the model. */
  outcome: z.number().min(-1).max(1).optional(),
});
export type MemoryDiffAdd = z.infer<typeof MemoryDiffAddSchema>;

/** Replaces a valid memory by a new row (the old row gets valid_to). Kind and provenance are inherited. */
export const MemoryDiffUpdateSchema = z.object({
  id: z.string().uuid(),
  text: z.string().trim().min(1).max(1_000),
  confidence: z.number().min(0).max(1).optional(),
  reason: z.string().max(300).default(""),
  /** Text of the replaced memory (filled by code for the diff view). */
  before: z.string().optional(),
});
export type MemoryDiffUpdate = z.infer<typeof MemoryDiffUpdateSchema>;

/** Closes a valid memory (valid_to = now) without a replacement. Used for both `superseded` and `pruned`. */
export const MemoryDiffRetireSchema = z.object({
  id: z.string().uuid(),
  reason: z.string().max(300).default(""),
  before: z.string().optional(),
});
export type MemoryDiffRetire = z.infer<typeof MemoryDiffRetireSchema>;

export const ProfileChangeFieldSchema = z.enum([
  "riskDial",
  "maxLeverage",
  "bannedAssets",
  "caps",
  "autonomyThresholdUsd",
  "maxDrawdownBps",
  "tauTrim",
  "tauExit",
  "preferredVenues",
  "trimPct",
]);
export type ProfileChangeField = z.infer<typeof ProfileChangeFieldSchema>;

export const ProfileChangeValueSchema = z.union([z.number(), z.string(), z.array(z.string()), z.record(z.string(), z.number())]);
export type ProfileChangeValue = z.infer<typeof ProfileChangeValueSchema>;

export const ProfileChangeSchema = z.object({
  field: ProfileChangeFieldSchema,
  value: ProfileChangeValueSchema,
  reason: z.string().max(300).default(""),
  /** Profile value when the diff was made (filled by code). */
  current: ProfileChangeValueSchema.optional(),
});
export type ProfileChange = z.infer<typeof ProfileChangeSchema>;

export const MemoryDiffSchema = z.object({
  added: z.array(MemoryDiffAddSchema).max(20).default([]),
  updated: z.array(MemoryDiffUpdateSchema).max(20).default([]),
  superseded: z.array(MemoryDiffRetireSchema).max(20).default([]),
  pruned: z.array(MemoryDiffRetireSchema).max(20).default([]),
  /** Profile edits; hard-rule fields (and trim/exit thresholds) become owner-confirmed proposals, never applied by consolidation. */
  profileChanges: z.array(ProfileChangeSchema).max(10).default([]),
});
export type MemoryDiff = z.infer<typeof MemoryDiffSchema>;

// ---------------------------------------------------------------------------
// Flash executor (6.18)
// ---------------------------------------------------------------------------

export const FlashStrategySchema = z.enum(["leverageLoop", "deleverage", "collateralSwap", "liquidation"]);
export type FlashStrategy = z.infer<typeof FlashStrategySchema>;

export const BonzoAccountStateSchema = z.object({
  account: EvmAddressSchema,
  totalCollateralBase: AmountSchema,
  totalDebtBase: AmountSchema,
  availableBorrowsBase: AmountSchema,
  liquidationThreshold: z.number(),
  ltv: z.number(),
  /** Health factor as a decimal (1.0 = liquidation threshold). null when there is no debt. */
  healthFactor: z.number().nullable(),
});
export type BonzoAccountState = z.infer<typeof BonzoAccountStateSchema>;

export const FlashRequestSchema = z.object({
  strategy: FlashStrategySchema,
  account: EvmAddressSchema.optional(),
  /** Debt/collateral asset keys involved. */
  assets: z.array(AssetIdSchema).min(1),
  /** Base units of the flash-borrowed asset. */
  amount: AmountSchema,
  targetHealthFactor: z.number().positive().optional(),
  minProfit: AmountSchema.optional(),
  maxLeverage: z.number().positive().optional(),
  slippageBps: z.number().int().min(0).max(10_000).default(100),
  takeId: z.string().optional(),
  /** Liquidation target (0x address or Hedera account ID); from the liquidation monitor. */
  borrower: z.string().min(1).optional(),
});
export type FlashRequest = z.infer<typeof FlashRequestSchema>;

export const FlashPlanSchema = z.object({
  request: FlashRequestSchema,
  tx: TxRequestSchema,
  premium: AmountSchema,
  premiumBps: z.number(),
  expectedProfit: z.string().optional(),
  hfBefore: z.number().nullable(),
  hfAfterExpected: z.number().nullable(),
  minOut: AmountSchema,
  simulationOk: z.boolean().optional(),
});
export type FlashPlan = z.infer<typeof FlashPlanSchema>;

export const FlashRunSchema = z.object({
  id: z.string(),
  strategy: FlashStrategySchema,
  takeId: z.string().nullable(),
  status: z.enum(["planned", "simulated", "submitted", "settled", "failed", "dry_run"]),
  txId: z.string().optional(),
  premium: AmountSchema.optional(),
  hfBefore: z.number().nullable().optional(),
  hfAfter: z.number().nullable().optional(),
  profit: z.string().optional(),
  error: z.string().optional(),
});
export type FlashRun = z.infer<typeof FlashRunSchema>;

// ---------------------------------------------------------------------------
// Inputs to the lane entry points (see docs/modules.md)
// ---------------------------------------------------------------------------

/** Market data handed to the thesis compiler (6.2). */
export const MarketSnapshotSchema = z.object({
  prices: z.record(PriceTickSchema).default({}),
  change24hPct: z.record(z.number()).default({}),
  liquidityUsd: z.record(z.number()).default({}),
  asOf: z.string().datetime().optional(),
});
export type MarketSnapshot = z.infer<typeof MarketSnapshotSchema>;

export const CompileThesisInputSchema = z.object({
  /** Already sanitized take text (sanitizeUntrusted). */
  text: z.string().min(1),
  sourcePost: z.string().optional(),
  profile: ProfileSchema,
  riskDial: RiskDialSchema,
  network: NetworkSchema,
  snapshot: MarketSnapshotSchema.optional(),
  /** User's answer to an earlier needsClarification, if any. */
  clarification: z.string().optional(),
  /** Retrieved lessons rendered as text. */
  memories: z.array(z.string()).default([]),
});
export type CompileThesisInput = z.infer<typeof CompileThesisInputSchema>;

export const PlanBasketInputSchema = z.object({
  takeId: TakeIdSchema,
  thesis: ThesisSchema,
  profile: ProfileSchema,
  riskDial: RiskDialSchema,
  network: NetworkSchema,
  amountUsd: z.number().positive(),
  snapshot: MarketSnapshotSchema.optional(),
});
export type PlanBasketInput = z.infer<typeof PlanBasketInputSchema>;

export const GraphStateSchema = z.object({
  takeId: z.string(),
  nodes: z.record(GraphNodeSchema),
  /** Edges as (from -> to). `parents` on a node mirrors incoming edges. */
  edges: z.array(z.object({ from: z.string(), to: z.string(), relation: z.string().optional() })).default([]),
  conviction: z.number().min(0).max(1).default(0.5),
});
export type GraphState = z.infer<typeof GraphStateSchema>;

export const ConvictionInputSchema = z.object({
  findingId: z.string(),
  polarity: z.union([z.literal(-1), z.literal(1)]),
  strength: z.number().min(0),
  sourceType: FindingSourceTypeSchema,
});
export type ConvictionInput = z.infer<typeof ConvictionInputSchema>;

export const ActionDecisionSchema = z.object({
  action: z.enum(["hold", "trim", "exit"]),
  trimPct: z.number().min(0).max(100).optional(),
  /** true when the profile's autonomy level or the policy layer requires the owner to confirm first. */
  requiresApproval: z.boolean(),
  rationale: z.string(),
});
export type ActionDecision = z.infer<typeof ActionDecisionSchema>;
