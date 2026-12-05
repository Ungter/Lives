// Conditional takes: the validated trigger spec, the lifecycle states and the mechanism that watches the condition.
import { z } from "zod";
import { PricePairSchema } from "../shared/schemas.js";

/** {pair, op, level, expiresAt}: "arm when <pair> is <op> <level> (until expiresAt)". Same shape the API accepts as `condition`. */
export const TriggerSpecSchema = z.object({
  pair: PricePairSchema,
  op: z.enum(["<", ">"]),
  level: z.number().positive().finite(),
  expiresAt: z.string().datetime().optional(),
});
export type TriggerSpec = z.infer<typeof TriggerSpecSchema>;

export const TriggerStateSchema = z.enum(["pending", "armed", "fired", "expired", "rejected", "cancelled"]);
export type TriggerState = z.infer<typeof TriggerStateSchema>;
/** States a trigger can still leave. */
export const ACTIVE_STATES: readonly TriggerState[] = ["pending", "armed"];

export const MechanismSchema = z.enum(["watcher", "sodax_limit"]);
export type Mechanism = z.infer<typeof MechanismSchema>;

/** Why the owner cancelled: recorded as the take's rejectedReason so views can show `cancelled`. */
export const CANCELLED_REASON = "cancelled by owner";

/** The spec must still be in the future when it is armed. */
export function assertArmable(spec: TriggerSpec, nowMs: number): void {
  if (spec.expiresAt && Date.parse(spec.expiresAt) <= nowMs) throw new RangeError("expiresAt is already in the past");
}

export function baseOfPair(pair: string): string {
  return pair.split("/")[0] ?? pair;
}
export function quoteOfPair(pair: string): string {
  return pair.split("/")[1] ?? "";
}
