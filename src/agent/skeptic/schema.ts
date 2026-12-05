// Skeptic schemas (PROPOSAL 6.15): the objections the devil's-advocate model may emit, the proposer's answers, and the stored review.
// Model output is parsed with these schemas; unknown keys (an injected "approved": true, say) are dropped by zod and never read.
import { z } from "zod";
import type { Leg, MarketSnapshot, Network, Plan, Profile, Thesis } from "../../shared/schemas.js";

export const OBJECTION_KINDS = ["missing_kill_condition", "wrong_sign_leg", "hidden_correlation", "sizing", "liquidity", "other"] as const;
export const ObjectionKindSchema = z.enum(OBJECTION_KINDS);
export type ObjectionKind = z.infer<typeof ObjectionKindSchema>;

export const SeveritySchema = z.enum(["low", "medium", "high"]);
export type Severity = z.infer<typeof SeveritySchema>;

export const MAX_OBJECTIONS = 10;
export const MAX_DETAIL_CHARS = 600;

/** What the Skeptic model returns for one objection. */
export const ObjectionSchema = z.object({
  kind: ObjectionKindSchema,
  severity: SeveritySchema,
  /** A leg of the proposal the objection is about. */
  legId: z.string().min(1).max(80).optional(),
  detail: z.string().min(1).max(1_000),
});
export type Objection = z.infer<typeof ObjectionSchema>;

export const SkepticOutputSchema = z.object({ objections: z.array(ObjectionSchema).max(MAX_OBJECTIONS) });

/** An objection as stored: `origin` says whether the model or deterministic code raised it. */
export const ObjectionRecordSchema = ObjectionSchema.extend({ origin: z.enum(["skeptic", "code"]).default("skeptic") });
export type ObjectionRecord = z.infer<typeof ObjectionRecordSchema>;

export const StanceSchema = z.enum(["accept", "revise", "rebut"]);
export type Stance = z.infer<typeof StanceSchema>;

export const ResponseSchema = z.object({
  /** Index into the objection list the proposer was shown. */
  index: z.number().int().min(0),
  stance: StanceSchema,
  rationale: z.string().min(1).max(600),
});
export type ProposerResponse = z.infer<typeof ResponseSchema>;

export const ResponseOutputSchema = z.object({ responses: z.array(ResponseSchema).max(MAX_OBJECTIONS) });

export const ReviewStatusSchema = z.enum(["clear", "note", "needs_confirmation", "blocked"]);
export type ReviewStatus = z.infer<typeof ReviewStatusSchema>;

export const ReviewRoundSchema = z.object({
  objections: z.array(ObjectionRecordSchema),
  /** One per objection, aligned by index (empty when the round had no objections or no proposer step). */
  responses: z.array(ResponseSchema),
});
export type ReviewRound = z.infer<typeof ReviewRoundSchema>;

export const SkepticReviewSchema = z.object({
  v: z.literal(1),
  /** Deterministic consequence of the FINAL round's objections (see verdict.ts). */
  status: ReviewStatusSchema,
  rounds: z.array(ReviewRoundSchema).min(1).max(2),
  /** True when a revision round replaced the proposal that was first reviewed. */
  revised: z.boolean(),
  /** True when the Skeptic model could not be reached or answered badly (the review then asks the owner). */
  unavailable: z.boolean(),
  /** hashJson of the thesis the final round reviewed. */
  thesisHash: z.string(),
  reviewedAt: z.string(),
  blocking: z.array(ObjectionRecordSchema),
  confirmation: z.array(ObjectionRecordSchema),
  notes: z.array(ObjectionRecordSchema),
  /** hashJson of this review without the field itself. */
  hash: z.string(),
});
export type SkepticReview = z.infer<typeof SkepticReviewSchema>;

/** What the take stores: the review, the owner's confirmation of it and the paper fade it opened. */
export const SkepticStateSchema = z.object({
  review: SkepticReviewSchema,
  confirmedAt: z.string().optional(),
  fadeId: z.string().optional(),
});
export type SkepticState = z.infer<typeof SkepticStateSchema>;

/** The proposal under review (what the Proposer produced). */
export interface Proposal {
  thesis: Thesis;
  plan: Plan;
  legs: Leg[];
}

export interface ReviewTakeInput extends Proposal {
  take: { id: string; text: string; amountUsd: number; network: Network };
  profile: Profile;
  snapshot?: MarketSnapshot;
}
