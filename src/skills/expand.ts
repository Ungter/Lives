// Macro expansion: (macro, params, ctx) -> a Plan valid under PlanSchema. Every invocation gets its own invocation id, which is part of
// every step id and therefore of every idempotency key, so two runs of one macro never share a key (and a retried run, given the same
// invocation id, resumes instead of double-spending). Expansion copies venue and action from the template verbatim and re-checks
// them against the allowlist; substitution only ever touches amounts, allowlisted assets and slippage.
import { randomBytes } from "node:crypto";
import { findAsset } from "../catalog/index.js";
import { venueAvailable } from "../config/networks.js";
import { idempotencyKey } from "../shared/ids.js";
import { PlanSchema, type Catalog, type JsonObject, type Network, type Plan, type PlanStep, type VenueId } from "../shared/schemas.js";
import { MacroError, isAllowedStep, type MacroDefinition, type MacroStep, type ParamRefValue, type ParamSpec } from "./schema.js";

export type ResolvedParams = Record<string, string | number>;

const INVOCATION_RE = /^[A-Za-z0-9_-]{4,40}$/;
export const newInvocationId = (): string => `inv_${randomBytes(6).toString("hex")}`;

/** Validates the invoker's values against the macro's declared parameters (defaults filled, unknown names refused). */
export function resolveParams(def: MacroDefinition, input: Record<string, unknown> = {}): ResolvedParams {
  const declared = new Map(def.parameters.map((p) => [p.name, p]));
  for (const name of Object.keys(input)) if (!declared.has(name)) throw new MacroError("invalid_params", `unknown parameter ${name}`);
  const out: ResolvedParams = {};
  for (const spec of def.parameters) {
    const given = input[spec.name];
    const value = given === undefined || given === null ? spec.default : given;
    if (value === undefined) throw new MacroError("invalid_params", `parameter ${spec.name} is required`);
    out[spec.name] = coerce(spec, value);
  }
  return out;
}

function coerce(spec: ParamSpec, value: unknown): string | number {
  const bad = (why: string) => new MacroError("invalid_params", `${spec.name}: ${why}`);
  if (spec.type === "asset") {
    if (typeof value !== "string" || !spec.allowed.includes(value)) throw bad(`must be one of ${spec.allowed.join(", ")}`);
    return value;
  }
  if (spec.type === "amount") {
    const text = typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? String(value) : value;
    if (typeof text !== "string" || !/^\d+$/.test(text)) throw bad("expected an integer amount in base units");
    const n = BigInt(text);
    if (n === 0n) throw bad("must be greater than zero");
    if (spec.min !== undefined && n < BigInt(spec.min)) throw bad(`below the minimum ${spec.min}`);
    if (spec.max !== undefined && n > BigInt(spec.max)) throw bad(`above the maximum ${spec.max}`);
    return n.toString();
  }
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 10_000) throw bad("expected basis points between 0 and 10000");
  if (spec.min !== undefined && n < spec.min) throw bad(`below the minimum ${spec.min}`);
  if (spec.max !== undefined && n > spec.max) throw bad(`above the maximum ${spec.max}`);
  return n;
}

export interface StepQuoteRequest {
  venue: VenueId;
  action: string;
  assetIn: string;
  assetOut?: string;
  amountIn: string;
  slippageBps?: number;
}

export interface ExpandContext {
  takeId: string;
  network: Network;
  /** Default: a fresh random id. Pass the same id to resume/retry a run without re-sending settled steps. */
  invocationId?: string;
  /** USD notional of the invocation (Plan.notionalUsd; the usdShareBps fallback for steps with no oracle price). */
  notionalUsd?: number;
  /** When set, every asset (literal or parameter) must exist in the catalog. */
  catalog?: Catalog;
  /** Oracle USD value of an amount, as the tools compute it. Undefined = no fresh price (the usdShareBps fallback applies). */
  usdOf?: (asset: string, amount: string) => Promise<number | undefined>;
  /** Minimum received of a quoted step, for `$stepOut` amounts. */
  quoteOut?: (request: StepQuoteRequest) => Promise<bigint>;
}

interface Resolved {
  venue: VenueId;
  action: string;
  assetIn?: string;
  assetOut?: string;
  amountIn?: string;
}

const isRef = (v: unknown): v is ParamRefValue => typeof v === "object" && v !== null && "$param" in v;

export async function expandMacro(macro: { id: string; definition: MacroDefinition }, params: Record<string, unknown>, ctx: ExpandContext): Promise<Plan> {
  const def = macro.definition;
  const values = resolveParams(def, params);
  const invocation = ctx.invocationId ?? newInvocationId();
  if (!INVOCATION_RE.test(invocation)) throw new MacroError("invalid_params", "invocationId must be 4-40 characters of [A-Za-z0-9_-]");

  const assetOf = (v: string | ParamRefValue | undefined): string | undefined => {
    if (v === undefined) return undefined;
    const asset = isRef(v) ? values[v.$param] : v;
    if (typeof asset !== "string") throw new MacroError("invalid_params", "asset parameter did not resolve to an asset");
    if (ctx.catalog && !findAsset(ctx.catalog, asset)) throw new MacroError("not_allowed", `asset ${asset} is not in the ${ctx.network} catalog`);
    return asset;
  };
  const stepIdOf = (key: string): string => `${macro.id}:${key}:${invocation}`;
  const resolved = new Map<string, Resolved>();
  const steps: PlanStep[] = [];

  const amountOf = async (v: MacroStep["amountIn"], step: MacroStep): Promise<string | undefined> => {
    if (v === undefined) return undefined;
    if (typeof v === "string") return v;
    if ("$stepOut" in v) {
      const prev = resolved.get(v.$stepOut);
      if (!prev || prev.assetIn === undefined || prev.amountIn === undefined) throw new MacroError("invalid_definition", `step ${step.key}: $stepOut ${v.$stepOut} has no amount to quote`);
      if (!ctx.quoteOut) throw new MacroError("unavailable", `step ${step.key} needs a quote of ${v.$stepOut}; no quote source is configured`);
      const out = await ctx.quoteOut({ venue: prev.venue, action: prev.action, assetIn: prev.assetIn, assetOut: prev.assetOut, amountIn: prev.amountIn });
      if (out <= 0n) throw new MacroError("invalid_params", `step ${step.key}: ${v.$stepOut} would return nothing`);
      return out.toString();
    }
    const base = BigInt(String(values[v.$param]));
    const scaled = v.bps === undefined ? base : (base * BigInt(v.bps)) / 10_000n;
    if (scaled <= 0n) throw new MacroError("invalid_params", `step ${step.key}: amount rounds to zero`);
    return scaled.toString();
  };

  for (const s of def.steps) {
    // Defence in depth: the definition schema already refuses these, but expansion is the last line before the executor.
    if (!isAllowedStep(s.venue, s.action)) throw new MacroError("not_allowed", `step ${s.key}: ${s.venue}:${s.action} is not an allowed macro action`);
    if (!venueAvailable(ctx.network, s.venue)) throw new MacroError("unavailable", `step ${s.key}: ${s.venue} is not available on ${ctx.network}`);

    const assetIn = assetOf(s.assetIn ?? s.asset);
    const assetOut = assetOf(s.assetOut ?? s.asset);
    const amountIn = await amountOf(s.amountIn ?? s.amount, s);
    const slippage = s.slippageBps === undefined ? undefined : isRef(s.slippageBps) ? Number(values[s.slippageBps.$param]) : s.slippageBps;
    resolved.set(s.key, { venue: s.venue, action: s.action, assetIn, assetOut, amountIn });

    let usdValue: number | undefined;
    if (assetIn && amountIn && ctx.usdOf) usdValue = await ctx.usdOf(assetIn, amountIn);
    if (usdValue === undefined && ctx.notionalUsd !== undefined && s.usdShareBps !== undefined) usdValue = (ctx.notionalUsd * s.usdShareBps) / 10_000;

    const lend = s.asset !== undefined;
    const params: JsonObject = { needsQuote: true };
    if (assetIn !== undefined) params.assetIn = assetIn;
    if (assetOut !== undefined) params.assetOut = assetOut;
    if (amountIn !== undefined) params.amountIn = amountIn;
    if (lend && assetIn !== undefined) params.asset = assetIn;
    if (lend && amountIn !== undefined) params.amount = amountIn;
    if (slippage !== undefined) params.slippageBps = slippage;

    const id = stepIdOf(s.key);
    const kind = s.venue === "sodax" ? "asyncIntent" : "evm";
    steps.push({
      id,
      kind,
      venue: s.venue,
      action: s.action,
      params,
      dependsOn: s.dependsOn.map(stepIdOf),
      preconditions: [],
      compensation: { action: s.compensation.action, description: s.compensation.description || `compensation of ${s.key}`, params: assetIn ? { asset: assetIn } : {} },
      requiresSimulation: kind === "evm",
      idempotencyKey: idempotencyKey(ctx.takeId, id),
      ...(usdValue !== undefined ? { usdValue } : {}),
    });
  }

  const notionalUsd = ctx.notionalUsd ?? Math.max(0, ...steps.map((s) => s.usdValue ?? 0));
  const plan = PlanSchema.parse({ version: 1, takeId: ctx.takeId, network: ctx.network, notionalUsd, steps });
  // Post-condition: nothing but amounts, assets and slippage differs from the template.
  plan.steps.forEach((p, i) => {
    const t = def.steps[i]!;
    if (p.venue !== t.venue || p.action !== t.action) throw new MacroError("not_allowed", `step ${t.key}: venue/action changed during expansion`);
  });
  return plan;
}

export type { ParamSpec };
