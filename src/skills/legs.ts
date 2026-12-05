// Legs of a macro run (N9): the planner records one `legs` row per position it opens (with the exit route its venue adapter commits) so
// exitTake / trimTake can unwind it. A macro run used to record none, so a macro take could not be exited. This derives them from the
// expanded plan the same way: every opening step (swap, stake, supply, addLiquidity) that leaves a position behind becomes a leg, carrying
// `exitRoute` from the venue adapter, and the plan step gets its `legId` so the executor books the receipt amounts on it.
//
// Not a leg: a step whose result is the funding asset or native HBAR (cash), and a step whose result a later step consumes (an
// intermediate, e.g. the HBARX a later addLiquidity takes in). Unwinding steps (unstake, withdraw, repay, removeLiquidity) and borrow /
// bridge open no leg. A step that should be a leg but has no exit route refuses the run before anything executes.
import type { VenueAdapter } from "../shared/ports.js";
import type { Leg, Network, Plan, PlanStep } from "../shared/schemas.js";
import { MacroError, type MacroDefinition } from "./schema.js";

const OPENING = new Set(["swap", "stake", "supply", "addLiquidity"]);
const CASH = new Set(["HBAR"]);

const text = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);

/** The asset a step leaves held: what a swap / stake receives, what a supply / LP deposit puts in. */
function heldAsset(step: PlanStep): string | undefined {
  return step.action === "swap" || step.action === "stake" ? text(step.params.assetOut) : text(step.params.assetIn);
}

export interface MacroLegContext {
  network: Network;
  invocationId: string;
  venues: readonly VenueAdapter[];
  /** The take's funding asset (cash), default USDC. */
  fundingAsset?: string;
}

export async function attachMacroLegs(def: MacroDefinition, plan: Plan, ctx: MacroLegContext): Promise<{ plan: Plan; legs: Leg[] }> {
  const funding = ctx.fundingAsset ?? "USDC";
  const candidates: { index: number; asset: string }[] = [];
  plan.steps.forEach((step, index) => {
    if (!OPENING.has(step.action)) return;
    const asset = heldAsset(step);
    if (!asset || asset === funding || CASH.has(asset)) return;
    const consumed = plan.steps.slice(index + 1).some((later) => text(later.params.assetIn) === asset);
    if (!consumed) candidates.push({ index, asset });
  });
  if (candidates.length === 0) return { plan, legs: [] };

  const legIds = new Map<number, string>();
  const legs: Leg[] = [];
  for (const { index, asset } of candidates) {
    const step = plan.steps[index]!;
    const key = def.steps[index]?.key ?? `step${index + 1}`;
    const adapter = ctx.venues.find((v) => v.id === step.venue && v.networks.includes(ctx.network));
    if (!adapter) throw new MacroError("unavailable", `step ${key}: no ${step.venue} adapter on ${ctx.network} to commit an exit route for ${asset}`);
    let exitRoute;
    try {
      exitRoute = await adapter.exitRoute({ asset, action: step.action, venue: step.venue }, ctx.network);
    } catch (err) {
      throw new MacroError("unavailable", `step ${key}: no exit route for ${asset} on ${step.venue}: ${err instanceof Error ? err.message : String(err)}`);
    }
    const id = `leg-${key}-${ctx.invocationId}`;
    legIds.set(index, id);
    const usd = step.usdValue;
    legs.push({
      id,
      venue: step.venue,
      action: step.action,
      asset,
      weight: plan.notionalUsd > 0 && usd !== undefined ? Math.min(1, usd / plan.notionalUsd) : 1 / candidates.length,
      ...(usd !== undefined ? { amountUsd: Number(usd.toFixed(6)) } : {}),
      reason: `saved macro "${def.name}", step ${key}`.slice(0, 300),
      gainsIfRight: "defined by the macro's author; a macro run carries no thesis",
      exitRoute,
      stepIds: [step.id],
      status: "planned",
    });
  }
  return { plan: { ...plan, steps: plan.steps.map((s, i) => (legIds.has(i) ? { ...s, legId: legIds.get(i)! } : s)) }, legs };
}
