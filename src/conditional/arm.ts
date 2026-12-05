// armConditionalTake: the one entry point that turns "buy X when its price crosses Y" into an armed take. Used by the HTTP API
// (POST /takes/conditional), the CLI (takes:arm) and the X bot. It composes a take through the normal TakeService path (thesis,
// plan, policy) with the trigger condition attached and confirms it, which arms it and picks the mechanism (limit order or watcher).
import type { TakeOutcome, TakeService } from "../api/service.js";
import { ApiError } from "../api/errors.js";
import { systemClock } from "../lib/clock.js";
import type { Clock } from "../shared/ports.js";
import { AssetIdSchema, PricePairSchema } from "../shared/schemas.js";
import { z } from "zod";
import { assertArmable, TriggerSpecSchema, type TriggerSpec } from "./spec.js";

const oneOfAssetOrPair = (v: { asset?: unknown; pair?: unknown }) => Boolean(v.asset) !== Boolean(v.pair);

const ArmBaseSchema = z.object({
    userId: z.string().min(1),
    /** Catalog asset ("HBAR"): the pair becomes ASSET/USD. */
    asset: AssetIdSchema.optional(),
    pair: PricePairSchema.optional(),
    op: z.enum(["<", ">"]),
    price: z.number().positive().finite(),
    amountUsd: z.number().positive().finite().max(1_000_000),
    expiresAt: z.string().datetime().optional(),
    /** Take text; default "Buy <asset> if <pair> <op> <price>". */
    text: z.string().trim().min(3).max(2_000).optional(),
    source: z.enum(["app", "x"]).default("app"),
    postId: z.string().min(1).max(64).optional(),
    riskDial: z.number().int().min(0).max(3).optional(),
});
const ONE_OF = { message: "give exactly one of asset or pair", path: ["asset"] };
export const ArmInputSchema = ArmBaseSchema.refine(oneOfAssetOrPair, ONE_OF);
/** POST /takes/conditional body (user and source are server-owned). */
export const ArmBodySchema = ArmBaseSchema.omit({ userId: true, source: true, postId: true }).strict().refine(oneOfAssetOrPair, ONE_OF);
export type ArmInput = z.input<typeof ArmInputSchema>;

export interface ArmResult {
  takeId: string;
  spec: TriggerSpec;
  outcome: TakeOutcome;
  /** True when the take is now armed (otherwise it needs a clarification or was rejected). */
  armed: boolean;
}

export function specFromInput(input: z.output<typeof ArmInputSchema>): TriggerSpec {
  const pair = input.pair ?? `${input.asset}/USD`;
  return TriggerSpecSchema.parse({ pair, op: input.op, level: input.price, ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}) });
}

export async function armConditionalTake(deps: { service: TakeService; clock?: Clock }, rawInput: ArmInput): Promise<ArmResult> {
  const parsed = ArmInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new ApiError("validation_error", "invalid conditional take", parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
  }
  const input = parsed.data;
  const spec = specFromInput(input);
  try {
    assertArmable(spec, (deps.clock ?? systemClock).now());
  } catch (err) {
    throw new ApiError("validation_error", err instanceof Error ? err.message : String(err), [{ path: "expiresAt", message: "must be in the future" }]);
  }
  const text = input.text ?? `Buy ${input.asset ?? spec.pair.split("/")[0]} if ${spec.pair} ${spec.op} ${spec.level}`;
  const composed = await deps.service.compose(
    input.userId,
    { text, amountUsd: input.amountUsd, condition: spec, ...(input.riskDial !== undefined ? { riskDial: input.riskDial as 0 | 1 | 2 | 3 } : {}) },
    { source: input.source, ...(input.postId ? { postId: input.postId } : {}) },
  );
  if (composed.kind !== "draft") return { takeId: composed.take.id, spec, outcome: composed, armed: false };
  const outcome = await deps.service.confirm(input.userId, composed.take.id);
  return { takeId: composed.take.id, spec, outcome, armed: outcome.kind === "armed" };
}
