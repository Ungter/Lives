// Interfaces every lane codes against. Implementations live in the lane directories;
// tests use the mocks next to them. Extend, never break (docs/modules.md).
import type { z } from "zod";
import type {
  BuildTxRequest,
  ExecutionReport,
  ExitRoute,
  ExitSource,
  GraphEvent,
  HcsEnvelope,
  Leg,
  Network,
  Plan,
  PolicyContext,
  PolicyDecision,
  PolicyStage,
  PriceTick,
  PricePair,
  Quote,
  QuoteRequest,
  SpendRecord,
  TakeStatusReport,
  TxRequest,
  VenueId,
} from "./schemas.js";

export type Unsubscribe = () => void;

/** Handle of a background loop (watcher, liquidation monitor, API server). `stop` is idempotent. */
export interface Stoppable {
  stop(): Promise<void>;
}

// ---------------------------------------------------------------------------
// LLM
// ---------------------------------------------------------------------------

/** "agent" = AGENT_MODEL (thesis, planning, labelling); "small" = SMALL_MODEL (mentions, news relevance, fold summaries). */
export type ModelTier = "agent" | "small";

export interface GenerateObjectOptions<T> {
  /** Output schema; invalid output is retried (maxRetries) and then rejected with an error. */
  schema: z.ZodType<T, z.ZodTypeDef, unknown>;
  schemaName?: string;
  system: string;
  prompt: string;
  tier?: ModelTier;
  /** Retries after a schema violation. Default 2. */
  maxRetries?: number;
  temperature?: number;
}

export interface GenerateTextOptions {
  system: string;
  prompt: string;
  tier?: ModelTier;
  temperature?: number;
}

export interface LlmClient {
  generateObject<T>(options: GenerateObjectOptions<T>): Promise<T>;
  generateText(options: GenerateTextOptions): Promise<string>;
}

// ---------------------------------------------------------------------------
// Venues
// ---------------------------------------------------------------------------

export interface IntentStatus {
  state: "pending" | "settled" | "failed";
  txHashes?: string[];
  detail?: string;
}

/** One adapter per venue. Async-intent venues (SODAX) set `executionKind` to "asyncIntent" and implement `intent`. */
export interface VenueAdapter {
  readonly id: VenueId;
  readonly networks: readonly Network[];
  /** Action names this adapter understands (swap, stake, supply, ...). */
  readonly actions: readonly string[];
  readonly executionKind: "evm" | "asyncIntent";
  quote(request: QuoteRequest): Promise<Quote>;
  /** Pure encoding of the contract call: {target, calldata, value}; never sends. */
  buildTx(request: BuildTxRequest): Promise<TxRequest>;
  /** Unwind path committed to the vault at open (6.7). */
  exitRoute(leg: Pick<Leg, "asset" | "action" | "venue">, network: Network): Promise<ExitRoute>;
  /** Async-intent venues only. */
  intent?: {
    submit(request: BuildTxRequest): Promise<{ intentId: string }>;
    status(intentId: string): Promise<IntentStatus>;
    /** Cancels an open intent (SODAX limit order). Optional; LIVE_TX=1 only. */
    cancel?(intentId: string): Promise<void>;
  };
}

// ---------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------

export interface PolicyEngine {
  /** Never throws for a rule violation; returns deny / needs_approval instead. */
  evaluate(stage: PolicyStage, ctx: PolicyContext): Promise<PolicyDecision>;
  /** Post-tool spend tracking (daily and per-take caps). */
  recordSpend(record: SpendRecord): Promise<void>;
}

// ---------------------------------------------------------------------------
// Executor
// ---------------------------------------------------------------------------

export interface ExecutePlanOptions {
  /** Default true unless env LIVE_TX=1. Dry-run simulates and logs but sends nothing. */
  dryRun?: boolean;
  signal?: AbortSignal;
  /** Resume after steps already settled (idempotency keys make this safe). */
  resume?: boolean;
}

export interface ExecutorPort {
  executePlan(takeId: string, plan: Plan, options?: ExecutePlanOptions): Promise<ExecutionReport>;
  exitTake(takeId: string, reason: string, source: ExitSource): Promise<ExecutionReport>;
  status(takeId: string): Promise<TakeStatusReport>;
}

// ---------------------------------------------------------------------------
// HCS
// ---------------------------------------------------------------------------

export interface PublishResult {
  topicId: string;
  /** Topic sequence number (synthetic in dry-run). */
  seq: number;
  dryRun: boolean;
}

export interface HcsPublisher {
  /** Creates a per-take topic with submitKey = operator key (dry-run: synthetic ID). */
  createTakeTopic(takeId: string): Promise<{ topicId: string; dryRun: boolean }>;
  /**
   * Publishes to the take topic for envelope.takeId, or the agent topic (HCS_AGENT_TOPIC_ID) when the envelope has no takeId.
   * `options.topicId` overrides the routing.
   */
  publish(envelope: HcsEnvelope, options?: { topicId?: string }): Promise<PublishResult>;
}

// ---------------------------------------------------------------------------
// Prices
// ---------------------------------------------------------------------------

export interface PriceSource {
  latest(pair: PricePair): Promise<PriceTick>;
  /** Streams updates for the pairs; returns an unsubscribe function. */
  subscribe(pairs: readonly PricePair[], onTick: (tick: PriceTick) => void, onError?: (err: Error) => void): Unsubscribe;
}

// ---------------------------------------------------------------------------
// Embeddings, graph events, clock
// ---------------------------------------------------------------------------

export interface Embeddings {
  /** EMBEDDINGS_DIMENSIONS (1536). */
  readonly dimensions: number;
  embed(texts: readonly string[]): Promise<number[][]>;
}

export interface GraphEvents {
  publish(takeId: string, event: GraphEvent): void;
  subscribe(takeId: string, handler: (event: GraphEvent) => void): Unsubscribe;
  /** Events since a sequence for reconnecting clients. */
  replay?(takeId: string, sinceSeq?: number): GraphEvent[];
}

export interface Clock {
  /** Epoch milliseconds. */
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}
