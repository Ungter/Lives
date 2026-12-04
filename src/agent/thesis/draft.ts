// The LLM-facing draft: what the model is asked to produce. It is deliberately looser than ThesisSchema (it may carry zero kill conditions and
// a `stance`), and every rule that matters (catalog, signs, shorts, falsifiability) is enforced by deterministic code afterwards (rules.ts).
import { z } from "zod";
import { assetIdEnum } from "../../catalog/index.js";
import { KillConditionSchema, ThesisEventSchema, type Catalog } from "../../shared/schemas.js";

export const MAX_HORIZON_DAYS = 365;
export const MIN_HORIZON_DAYS = 1 / 24;

export function createDraftSchema(catalog: Catalog) {
  const asset = assetIdEnum(catalog);
  return z.object({
    /**
     * The user's view of the factors they name: bullish (named factors rise), bearish (named factors fall), relative (one thing vs another).
     * Do not pre-invert signs for bearish takes: code does that.
     */
    stance: z.enum(["bullish", "bearish", "relative"]),
    exposures: z
      .array(
        z.object({
          factor: z.string().min(1).max(120),
          /** +1: gains when the named factor rises. For relative takes use -1 on the leg that is expected to underperform. */
          sign: z.union([z.literal(1), z.literal(-1)]),
          assets: z.array(asset).min(1).max(6),
        }),
      )
      .max(6),
    events: z.array(ThesisEventSchema).max(3).optional(),
    horizonDays: z.number().positive().max(3650),
    confidence: z.number().min(0).max(1),
    assumptions: z.array(z.string().max(400)).max(10),
    /** May be empty: code then asks the user or applies the defaults. */
    killConditions: z.array(KillConditionSchema).max(8),
    /** Only when the take is too vague to name any exposure. */
    clarifyingQuestions: z.array(z.string().max(300)).max(4).default([]),
  });
}

export type ThesisDraft = z.infer<ReturnType<typeof createDraftSchema>>;
