// Request schemas and response view types of the HTTP API (zod at every boundary).
import { z } from "zod";
import {
  CHECK_INTERVAL_MAX_SEC,
  CHECK_INTERVAL_MIN_SEC,
  PricePairSchema,
  ProfileSchema,
  RiskDialSchema,
  TakeIdSchema,
  TakeStatusSchema,
  type GraphNode,
  type KillCondition,
  type Leg,
  type Network,
  type Plan,
  type TakeStatus,
  type Thesis,
} from "../shared/schemas.js";
import type { SkepticState } from "../agent/skeptic/schema.js";

/** Optional entry condition of a take ("if HBAR < 0.05"): stored as an `armed` take with a trigger spec (6.1). */
export const TriggerConditionSchema = z.object({
  pair: PricePairSchema,
  op: z.enum(["<", ">"]),
  level: z.number().positive().finite(),
  expiresAt: z.string().datetime().optional(),
});
export type TriggerCondition = z.infer<typeof TriggerConditionSchema>;

export const ComposeBodySchema = z.object({
  text: z.string().trim().min(3).max(2_000),
  amountUsd: z.number().positive().finite().max(1_000_000),
  riskDial: RiskDialSchema.optional(),
  condition: TriggerConditionSchema.optional(),
  /** This take's rule-module check interval (seconds); default: the profile's checkIntervalSec. */
  checkIntervalSec: z.number().int().min(CHECK_INTERVAL_MIN_SEC).max(CHECK_INTERVAL_MAX_SEC).optional(),
});
export type ComposeBody = z.infer<typeof ComposeBodySchema>;

export const ClarifyBodySchema = z.object({ answer: z.string().trim().min(1).max(2_000) });
export const ExitBodySchema = z.object({ reason: z.string().trim().min(1).max(500).optional() }).default({});
/** POST /takes/:id/confirm body (optional): the owner's explicit confirmation of Skeptic objections (medium severity). */
export const ConfirmBodySchema = z.object({ acknowledgeSkeptic: z.boolean().optional() }).default({});

export const TakeIdParamSchema = TakeIdSchema;

export const ListQuerySchema = z.object({
  status: TakeStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

/** PUT /profile body: the whole editable profile (defaults fill omitted fields). userId and version are server-owned. */
export const ProfileUpdateSchema = ProfileSchema.omit({ userId: true, version: true })
  .strict()
  .refine((p) => p.tauExit < p.tauTrim, { message: "tauExit must be below tauTrim", path: ["tauExit"] });
export type ProfileUpdate = z.infer<typeof ProfileUpdateSchema>;

// ---------------------------------------------------------------------------
// Persistence-side records (see repo.ts)
// ---------------------------------------------------------------------------

export type Approval = "none" | "awaiting_approval" | "approved";

/** Intake bookkeeping that has no column in 001_init (stored by the repo; see repo.pg.ts). */
export interface Intake {
  condition?: TriggerCondition;
  /** Open clarification questions; non-empty while the take waits for POST /takes/:id/clarify. */
  questions: string[];
  clarifications: string[];
  approval: Approval;
  rejectedReason?: string;
  /** Skeptic review of the current proposal and the owner's confirmation of it (N6). Absent when the Skeptic is off. */
  skeptic?: SkepticState;
  /** The take's rule-module check interval (seconds) when the owner chose one at compose; otherwise the profile's checkIntervalSec. */
  checkIntervalSec?: number;
}

export const emptyIntake = (): Intake => ({ questions: [], clarifications: [], approval: "none" });

export interface TakeRecord {
  id: string;
  userId: string;
  source: "app" | "x";
  text: string;
  status: TakeStatus;
  network: Network;
  amountUsd: number;
  riskDialOverride?: number;
  hcsTopic?: string;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
  thesis?: Thesis;
  thesisHash?: string;
  plan?: Plan;
  legs: Leg[];
  intake: Intake;
}

export interface KillConditionRecord {
  id: string;
  condition: KillCondition;
  enforcement: "onchain" | "offchain";
  status: "active" | "triggered" | "cleared";
  moduleAddress?: string;
  triggeredAt?: string;
}

export interface ExecutionRecord {
  stepId: string;
  kind: "native" | "evm" | "asyncIntent";
  status: string;
  txId?: string;
  dryRun: boolean;
  error?: string;
  receipt?: unknown;
  createdAt: string;
}

export interface GraphEdge {
  from: string;
  to: string;
  relation?: string;
}

export interface GraphSnapshot {
  nodes: GraphNode[];
  edges: GraphEdge[];
  conviction: number;
  history: { value: number; delta: number; findingId?: string; at: string }[];
}

export interface LocalHcsRecord {
  topic: string;
  seq: number;
  type: string;
  hash: string;
  dryRun: boolean;
  envelope?: unknown;
  createdAt: string;
}

export interface TakeSummary {
  id: string;
  text: string;
  status: TakeStatus;
  displayStatus: string;
  network: Network;
  amountUsd: number;
  direction?: string;
  legCount: number;
  createdAt: string;
  closedAt?: string;
}

