// Derive a macro definition from a successful take: the take's stored plan (takes.plan) restricted to what actually settled
// (executions). Amounts become ratios of the first step's amount (the single `amount` parameter, capped at 10x the original so a macro
// cannot be invoked far above the size it was proven at); slippage becomes the `slippageBps` parameter; venues, actions and assets
// stay literal. Native Hedera core steps (associate/transfer/message) are not macro material and are dropped.
import type { Queryable } from "../db/client.js";
import { orderSteps } from "../executor/dag.js";
import { PlanSchema, type PlanStep } from "../shared/schemas.js";
import { MacroError, isAllowedStep, parseDefinition, type MacroDefinition, type MacroDefinitionInput } from "./schema.js";

export interface FromTakeInput {
  userId: string;
  takeId: string;
  name: string;
  description?: string;
  /** Accept steps that only ran as a dry-run simulation (default: settled steps only). */
  includeSimulated?: boolean;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const big = (v: unknown): bigint | undefined => {
  const s = str(v);
  return s && /^\d+$/.test(s) ? BigInt(s) : undefined;
};

export async function macroFromTake(db: Queryable, input: FromTakeInput): Promise<MacroDefinition> {
  const take = (await db.query<{ plan: unknown }>("SELECT plan FROM takes WHERE id = $1 AND user_id = $2", [input.takeId, input.userId])).rows[0];
  if (!take) throw new MacroError("not_found", `take ${input.takeId} not found`);
  const parsed = PlanSchema.safeParse(take.plan);
  if (!parsed.success) throw new MacroError("no_source", `take ${input.takeId} has no stored plan`);
  const plan = parsed.data;

  const ok = new Set(input.includeSimulated ? ["settled", "simulated"] : ["settled"]);
  const done = new Set<string>();
  for (const r of (await db.query<{ step_id: string; status: string }>("SELECT step_id, status FROM executions WHERE take_id = $1 ORDER BY id", [input.takeId])).rows) {
    if (ok.has(r.status)) done.add(r.step_id);
    else done.delete(r.step_id);
  }

  const ordered = orderSteps(plan.steps).filter((s) => s.venue !== "hedera_core");
  if (ordered.length === 0) throw new MacroError("no_source", "the take plan has no venue steps to save");
  const unsettled = ordered.filter((s) => !done.has(s.id));
  if (unsettled.length > 0) throw new MacroError("no_source", `take ${input.takeId} is not a successful run: ${unsettled.map((s) => s.id).join(", ")} did not settle`);
  const bad = ordered.find((s) => !isAllowedStep(s.venue, s.action));
  if (bad) throw new MacroError("not_allowed", `step ${bad.id} (${bad.venue}:${bad.action}) cannot be part of a macro`);

  const keyOf = new Map(ordered.map((s, i) => [s.id, `step${i + 1}`]));
  const amountOf = (s: PlanStep): bigint | undefined => big(s.params.amountIn) ?? big(s.params.amount);
  const base = ordered.map(amountOf).find((n): n is bigint => n !== undefined && n > 0n);
  if (base === undefined) throw new MacroError("no_source", "no step of the take has an amount to parameterize");

  const slippages = ordered.map((s) => s.params.slippageBps).filter((n): n is number => typeof n === "number");
  const slippage = slippages.length ? Math.max(...slippages) : undefined;

  const steps = ordered.map((s) => {
    const lend = str(s.params.asset) !== undefined && s.params.assetIn === undefined;
    const amount = amountOf(s);
    let amountValue: unknown;
    if (amount !== undefined && amount > 0n) {
      const bps = (amount * 10_000n) / base;
      amountValue = bps === 10_000n ? { $param: "amount" } : bps >= 1n && bps <= 1_000_000n ? { $param: "amount", bps: Number(bps) } : amount.toString();
    }
    const share = plan.notionalUsd > 0 && s.usdValue !== undefined ? Math.min(10_000, Math.max(0, Math.round((s.usdValue / plan.notionalUsd) * 10_000))) : undefined;
    return {
      key: keyOf.get(s.id)!,
      venue: s.venue,
      action: s.action,
      dependsOn: s.dependsOn.map((d) => keyOf.get(d)).filter((k): k is string => k !== undefined),
      ...(lend ? { asset: str(s.params.asset), amount: amountValue } : { assetIn: str(s.params.assetIn), assetOut: str(s.params.assetOut), amountIn: amountValue }),
      ...(typeof s.params.slippageBps === "number" ? { slippageBps: { $param: "slippageBps" } } : {}),
      ...(share !== undefined ? { usdShareBps: share } : {}),
      compensation: { action: s.compensation.action === "custom" ? "none" : s.compensation.action, description: s.compensation.description.slice(0, 200) },
    };
  });

  const definition: MacroDefinitionInput = {
    version: 1,
    name: input.name,
    description: input.description ?? `Saved from take ${input.takeId.slice(0, 10)}…; amounts scale with the amount parameter (original ${base.toString()}).`,
    parameters: [
      { name: "amount", type: "amount", description: "size of the first step, in base units", min: "1", max: (base * 10n).toString() },
      ...(slippage !== undefined ? [{ name: "slippageBps", type: "bps" as const, default: slippage, max: Math.min(10_000, Math.max(slippage, 100) * 3) }] : []),
    ],
    steps: steps.map((s) => Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined))) as MacroDefinitionInput["steps"],
  };
  return parseDefinition(definition);
}
