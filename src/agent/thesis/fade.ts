// Fade (X bot `fade <amount>`): take the OTHER side of a post. The model drafts the post's own view as usual; this deterministic step then
// inverts it before the rules run, so no prompt can talk its way out of (or into) the inversion.
import type { ThesisDraft } from "./draft.js";

/**
 * Inverts a draft: bullish <-> bearish, relative takes swap their signs, event sides flip. Kill conditions that guard the original side
 * (price crosses, health factors) are dropped because their levels no longer fit; time, drawdown and evidence conditions stay, and the
 * rules apply the defaults when nothing checkable is left.
 */
export function fadeDraft(draft: ThesisDraft): ThesisDraft {
  const flip = <T extends 1 | -1>(sign: T): 1 | -1 => (sign === 1 ? -1 : 1);
  return {
    ...draft,
    stance: draft.stance === "bullish" ? "bearish" : draft.stance === "bearish" ? "bullish" : "relative",
    exposures: draft.stance === "relative" ? draft.exposures.map((e) => ({ ...e, sign: flip(e.sign) })) : draft.exposures,
    ...(draft.events ? { events: draft.events.map((e) => ({ ...e, side: e.side === "yes" ? ("no" as const) : ("yes" as const) })) } : {}),
    assumptions: ["Fade: this take is the opposite side of the referenced post's view.", ...draft.assumptions].slice(0, 10),
    killConditions: draft.killConditions.filter((c) => c.kind !== "priceCross" && c.kind !== "healthFactorBelow"),
  };
}
