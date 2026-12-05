// Scheduled-transaction approvals (N7, PROPOSAL 6.5): record shapes, the executor-facing port and the store contract.
import { z } from "zod";
import {
  AmountSchema,
  HederaIdSchema,
  PlanSchema,
  PolicyReasonSchema,
  PolicyStageSchema,
  TxRequestSchema,
  type PolicyReason,
  type PolicyStage,
} from "../shared/schemas.js";

export const ApprovalStatusSchema = z.enum(["pending", "executed", "expired", "deleted", "rejected"]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;
/** A resolved approval never changes again. */
export const isResolved = (s: ApprovalStatus): boolean => s !== "pending";

const NativeActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("associate"), accountId: HederaIdSchema, tokenIds: z.array(HederaIdSchema).min(1) }),
  z.object({ kind: z.literal("transferHbar"), to: HederaIdSchema, tinybars: AmountSchema }),
  z.object({ kind: z.literal("transferToken"), to: HederaIdSchema, tokenId: HederaIdSchema, amount: AmountSchema }),
  z.object({ kind: z.literal("submitMessage"), topicId: HederaIdSchema, message: z.string().min(1) }),
]);

/** The inner transaction the schedule wraps: a ContractExecuteTransaction or a native transaction, always from the OWNER account. */
export const ScheduledActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("evm"), tx: TxRequestSchema, gas: z.number().int().positive() }),
  z.object({ kind: z.literal("native"), action: NativeActionSchema }),
]);
export type ScheduledAction = z.infer<typeof ScheduledActionSchema>;

export const ApprovalSourceSchema = z.enum(["step", "decision", "trigger", "owner"]);
export type ApprovalSource = z.infer<typeof ApprovalSourceSchema>;

/** Signature collection of a threshold-key owner (N8): refreshed from the mirror node's schedule signatures. */
export const SignatureProgressSchema = z.object({
  /** Signatures the owner key needs (the threshold). */
  required: z.number().int().positive(),
  /** Keys in the owner's key list. */
  total: z.number().int().positive(),
  collected: z.number().int().nonnegative(),
  /** Public keys (raw hex) that signed. */
  signed: z.array(z.string()),
  updatedAt: z.string(),
});
export type SignatureProgress = z.infer<typeof SignatureProgressSchema>;

/** An owner action of a TakeVault proposed by the agent (N8): the vault function and a one-line summary. */
export const OwnerActionMetaSchema = z.object({ name: z.string(), summary: z.string(), vault: z.string() });
export type OwnerActionMeta = z.infer<typeof OwnerActionMetaSchema>;

/** An owner-approved conviction trim / exit waiting for the owner's signature (S6 x N7). */
export const DecisionPayloadSchema = z.object({
  action: z.enum(["trim", "exit"]),
  pct: z.number().positive().max(100),
  reason: z.string(),
  /** Trim request id: the idempotency key of the trim's unwind steps. */
  requestId: z.string().optional(),
});
export type DecisionPayload = z.infer<typeof DecisionPayloadSchema>;

export const ApprovalPayloadSchema = z.object({
  action: ScheduledActionSchema,
  /** Account that must sign (ScheduleSign) and whose account the inner transaction acts from. */
  owner: HederaIdSchema,
  /** Pays for the ScheduleCreate and holds the admin key (so it can ScheduleDelete). */
  operator: HederaIdSchema,
  memo: z.string(),
  source: ApprovalSourceSchema.default("step"),
  decisionId: z.string().optional(),
  stage: PolicyStageSchema,
  reasons: z.array(PolicyReasonSchema).default([]),
  venue: z.string().optional(),
  stepAction: z.string().optional(),
  usdValue: z.number().nonnegative().optional(),
  assets: z.array(z.string()).optional(),
  /** Planned in/out amounts (the quote floor), recorded as the step's amounts when the schedule executes. */
  amounts: z.record(AmountSchema).optional(),
  /** Whole plan of the take, so the saga can resume it once the schedule resolved. */
  plan: PlanSchema.optional(),
  /** sha256 of the frozen ScheduleCreate bytes built at request time (dry run: the bytes that would have been submitted). */
  scheduleCreateHash: z.string(),
  /** Seconds the schedule lives (APPROVAL_EXPIRY_SEC, clamped to the network maximum). */
  expirySec: z.number().int().positive(),
  scheduleTxId: z.string().optional(),
  note: z.string().optional(),
    /** The conviction decision (source "decision", S6): what to run again, through the executor, once the schedule resolved. */
  decision: DecisionPayloadSchema.optional(),
  /** Set for approvals of vault owner actions (source "owner", N8). */
  ownerAction: OwnerActionMetaSchema.optional(),
  /** Threshold-key owners: how many of the required signatures the schedule has collected. */
  signatures: SignatureProgressSchema.optional(),
});
export type ApprovalPayload = z.infer<typeof ApprovalPayloadSchema>;

export interface ApprovalRecord {
  id: string;
  takeId: string;
  stepId: string;
  idempotencyKey: string;
  scheduleId?: string;
  innerTxHash: string;
  status: ApprovalStatus;
  dryRun: boolean;
  payload: ApprovalPayload;
  executedTimestamp?: string;
  resolvedReason?: string;
  createdAt: string;
  expiresAt: string;
  resolvedAt?: string;
  resumedAt?: string;
}

/** What the executor hands over when a policy answers needs_approval for a step. */
export interface ApprovalRequestInput {
  takeId: string;
  stepId: string;
  idempotencyKey: string;
  /** The executor's effective dry-run flag (LIVE_TX unset forces true). */
  dryRun: boolean;
  action: ScheduledAction;
  stage: PolicyStage;
  reasons: readonly PolicyReason[];
  venue?: string;
  stepAction?: string;
  usdValue?: number;
  assets?: readonly string[];
  amounts?: Record<string, string>;
  plan?: z.infer<typeof PlanSchema>;
  source?: ApprovalSource;
  decisionId?: string;
  /** With source "decision": what the saga runs again once the schedule resolved. */
  decision?: DecisionPayload;
  /** Explicit owner account; default: the take owner's bound account, or the testnet borrower stand-in. */
  owner?: string;
    /** Vault owner action (source "owner"). */
  ownerAction?: OwnerActionMeta;
}

/** The part of an approval the executor needs: where it stands and what the step is worth once it executed. */
export interface ApprovalTicket {
  id: string;
  status: ApprovalStatus;
  dryRun: boolean;
  scheduleId?: string;
  expiresAt: string;
  innerTxHash: string;
  executedTimestamp?: string;
  resolvedReason?: string;
  amounts?: Record<string, string>;
  /** False when an earlier request for the same step already existed (a retry). */
  created: boolean;
}

/** Optional executor dependency: without it a needs_approval step simply stays blocked (the previous behaviour). */
export interface ExecutorApprovals {
  request(input: ApprovalRequestInput): Promise<ApprovalTicket>;
  /** Re-reads the schedule on the mirror node and resolves the approval when it executed, expired or was deleted. */
  refresh(id: string): Promise<ApprovalTicket>;
  /** Account the approval will ask to sign: dry-run simulations of the step run from it. */
  ownerOf?(takeId: string): Promise<string | undefined>;
}

/** No schedule can be built (no operator key, no owner account): the caller falls back to the plain needs_approval block. */
export class ApprovalUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApprovalUnavailableError";
  }
}

export interface NewApproval {
  id: string;
  takeId: string;
  stepId: string;
  idempotencyKey: string;
  scheduleId?: string;
  innerTxHash: string;
  dryRun: boolean;
  payload: ApprovalPayload;
  createdAt: string;
  expiresAt: string;
}

export interface ApprovalFilter {
  takeId?: string;
  status?: ApprovalStatus;
  /** Only resolved live approvals whose saga has not been resumed yet. */
  unresumed?: boolean;
  limit?: number;
}

export interface ApprovalStore {
  /** Inserts, unless an active (pending / executed) approval for the idempotency key exists: that one is returned with created=false. */
  insert(input: NewApproval): Promise<{ record: ApprovalRecord; created: boolean }>;
  get(id: string): Promise<ApprovalRecord | undefined>;
  /** Newest first. */
  list(filter?: ApprovalFilter): Promise<ApprovalRecord[]>;
  /** How many approvals (any status) exist for the key: makes ids deterministic and unique. */
  countForKey(idempotencyKey: string): Promise<number>;
  /** Compare-and-set pending -> status. Undefined when the approval was not pending (someone else resolved it first). */
  resolve(id: string, status: Exclude<ApprovalStatus, "pending">, patch: { reason?: string; executedTimestamp?: string; at: string }): Promise<ApprovalRecord | undefined>;
  /** Live schedule created for a pending record. */
  setSchedule(id: string, patch: { scheduleId: string; scheduleTxId?: string }): Promise<ApprovalRecord | undefined>;
  markResumed(id: string, at: string): Promise<void>;
  /** Records the signature collection progress of a threshold-key owner (N8). Any status: the final count stays on the row. */
  setSignatures(id: string, progress: SignatureProgress): Promise<ApprovalRecord | undefined>;
}
