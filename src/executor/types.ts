// Executor dependency and transport types (PROPOSAL 6.4).
import type { Env } from "../config/env.js";
import type { Db } from "../db/client.js";
import type { Logger } from "../lib/log.js";
import type { MirrorClient } from "../lib/mirror.js";
import type { HederaPublicClient } from "../lib/rpc.js";
import type { Clock, ExecutorPort, GraphEvents, HcsPublisher, PolicyEngine, PriceSource, VenueAdapter } from "../shared/ports.js";
import type { Catalog, Compensation, ExecutionReport, JsonObject, Network, PlanStep, StepResult, TxRequest } from "../shared/schemas.js";

/** Signed balance change of one account in one transaction (from the record). */
export interface BalanceChange {
  account: string;
  /** "HBAR" (tinybars) or an HTS token ID (base units). */
  asset: string;
  amount: string;
}

export interface SendResult {
  txId: string;
  success: boolean;
  /** SDK status name, e.g. SUCCESS or CONTRACT_REVERT_EXECUTED. */
  status: string;
  balanceChanges: BalanceChange[];
  /** Fee charged to the payer in tinybars; added back when computing actual trade amounts. */
  feeTinybar?: string;
  receipt?: JsonObject;
}

export type NativeAction =
  | { kind: "associate"; accountId: string; tokenIds: string[] }
  /** `to`: a Hedera ID ("0.0.N") or an EVM address (e.g. a CREATE2 rule module funded with its HBAR reserve). */
  | { kind: "transferHbar"; to: string; tinybars: string }
  | { kind: "transferToken"; to: string; tokenId: string; amount: string }
  | { kind: "submitMessage"; topicId: string; message: string };

/** Everything that can put a transaction on the network. Only used when LIVE_TX=1 and the run is not a dry run. */
export interface TxSender {
  /** Payer account ("0.0.N"). */
  readonly accountId: string;
  /** Pre-allocated so a crash between send and bookkeeping can be reconciled from the mirror node. */
  newTransactionId(): string;
  sendEvm(tx: TxRequest, options: { gas: number; transactionId: string }): Promise<SendResult>;
  sendNative(action: NativeAction, options: { transactionId: string }): Promise<SendResult>;
  /** HIP-551 atomic batch. Absent when the installed SDK has no BatchTransaction. */
  sendNativeBatch?(actions: readonly NativeAction[], options: { transactionId: string }): Promise<SendResult>;
  /** Result of a transaction ID from the mirror node; undefined when it never reached consensus. */
  lookup(transactionId: string): Promise<SendResult | undefined>;
}

export interface PollOptions {
  intervalMs: number;
  maxIntervalMs: number;
  timeoutMs: number;
}

export interface CompensationContext {
  takeId: string;
  step: PlanStep;
  result: StepResult;
  dryRun: boolean;
}

export type Compensator = (ctx: CompensationContext) => Promise<{ ok: boolean; detail?: string }>;

export interface ExecutorDeps {
  env: Env;
  network: Network;
  db: Db;
  venues: readonly VenueAdapter[];
  policy: PolicyEngine;
  hcs: HcsPublisher;
  mirror: MirrorClient;
  rpc?: HederaPublicClient;
  events?: GraphEvents;
  clock?: Clock;
  logger?: Logger;
  /** Transport used for live sends. Default: SDK sender built from the operator env on first live send. */
  sender?: TxSender;
  /** Oracle for exit `minOut` and mark-to-market. */
  prices?: PriceSource;
  /** Decimals for oracle maths. */
  catalog?: Catalog;
  /** EVM address that sends calls and receives proceeds (operator or vault); also the simulation `from`. Default: the operator account. */
  account?: string;
  /** Hedera accounts whose balance changes count as the take's actual in/out. Default: the payer account. */
  accounts?: readonly string[];
  /** Overrides for compensation actions (default: none/keepAsCash are no-ops, rerouteToUsdc/unwind swap through the venue). */
  compensators?: Partial<Record<Compensation["action"], Compensator>>;
  poll?: Partial<PollOptions>;
  /** Gas multiplier applied to the mirror estimate. Default 1.2. */
  gasBuffer?: number;
  /**
   * Dry runs only: a simulation revert of a step that depends on an earlier step is recorded as "unverified" (receipt.simulationUnverified)
   * instead of failing the plan. A dry run sends nothing, so balances and allowances that earlier steps would create do not exist and
   * the revert cannot be attributed to the dependent step. Steps without dependencies always gate. Default false (strict).
   */
  dryRunDependentReverts?: boolean;
  /**
   * TakeVault routing (PROPOSAL 6.7, S1). When set, plans open the take on the vault with its exit routes first, venue legs that have a
   * vault adapter run through `vault.execute(takeId, adapter, data)`, and a full exit calls `vault.exit`. Unset: behaviour is unchanged.
   */
  vault?: import("../vault/routing.js").VaultRouting;
  /**
   * Scheduled-transaction approvals (N7). When set, a policy needs_approval on a risk-adding step with a Hedera transaction is wrapped in a
   * ScheduleCreate for the owner to sign instead of blocking the plan; the saga resumes once the schedule executed. Unset: unchanged.
   */
  approvals?: import("../approvals/types.js").ExecutorApprovals;
  /** Use the oracle price (minus maxSlippageBps) as exit minOut when prices and catalog exist. Default true. */
  oracleMinOut?: boolean;
  /** Maps a token ID / "HBAR" in receipts to a catalog asset key. Default: HBAR stays, others unchanged (catalog lookup when given). */
  resolveAsset?: (ref: string) => string;
}

/** ExecutorPort plus the operations the API and tools need beyond the shared contract. */
export interface ExecutorHandle extends ExecutorPort {
  /** Persists plan legs (venue, exit route, weights) so exitTake can unwind them. Keeps status and entry amounts of existing rows. */
  upsertLegs(takeId: string, legs: readonly import("../shared/schemas.js").Leg[]): Promise<void>;
  /** Unwinds `pct` percent of every open leg through its committed exit route. Idempotent per `requestId`. */
  trimTake(takeId: string, pct: number, reason: string, requestId: string, meta?: DecisionMeta): Promise<ExecutionReport>;
  /** Same as ExecutorPort.exitTake; `meta` (conviction-driven exits) lands in the EXIT envelope with the graph snapshot hash. */
  exitTake(takeId: string, reason: string, source: import("../shared/schemas.js").ExitSource, meta?: DecisionMeta): Promise<ExecutionReport>;
}

/** Evidence behind a conviction-driven trim / exit: goes into the TRIM / EXIT envelope body and `hashes.graph`. */
export interface DecisionMeta {
  conviction: number;
  tauTrim?: number;
  tauExit?: number;
  findingIds: readonly string[];
  /** `sha256:<hex>` of the graph snapshot after the decision. */
  graphHash: string;
  /**
   * The owner already approved this decision in the app (S6). A needs_approval verdict on its unwind steps is then scheduled for the
   * owner's signature through the approval service (N7, source "decision") instead of blocking the exit / trim.
   */
  ownerApproved?: { decisionId: string };
}

export interface StepOutcome {
  result: StepResult;
  /** USD to record as spend once settled. */
  spendUsd: number;
}
