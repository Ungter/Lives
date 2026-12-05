// Macro skills (N9, PROPOSAL 6.6): a macro is a parameterized template over venue actions. A template can vary amounts, assets (from an
// allowlist declared in the macro) and slippage; it can never vary the venue or the action of a step, and only steps that exist in the
// router table (toolNameForStep, never hedera_core transfers) are expressible. Policy still gates every expanded step at run time.
import { z } from "zod";
import { toolNameForStep } from "../router/index.js";
import { AmountSchema, AssetIdSchema, VenueIdSchema, type VenueId } from "../shared/schemas.js";

export class MacroError extends Error {
  constructor(
    readonly code: "invalid_definition" | "invalid_params" | "not_allowed" | "unavailable" | "not_found" | "tampered" | "no_source",
    message: string,
  ) {
    super(message);
    this.name = "MacroError";
  }
}

const ACTIONS = ["swap", "stake", "unstake", "addLiquidity", "removeLiquidity", "supply", "withdraw", "borrow", "repay", "bridge"] as const;

/** Every (venue, action) a macro step may use: the router's venue tools, without native Hedera core transfers. */
export const ALLOWED_STEPS: readonly { venue: VenueId; action: string }[] = Object.freeze(
  VenueIdSchema.options.flatMap((venue) =>
    venue === "hedera_core" ? [] : ACTIONS.filter((action) => toolNameForStep(venue, action) !== undefined).map((action) => ({ venue, action })),
  ),
);
const ALLOWED_KEYS = new Set(ALLOWED_STEPS.map((s) => `${s.venue}:${s.action}`));
export const isAllowedStep = (venue: string, action: string): boolean => ALLOWED_KEYS.has(`${venue}:${action}`);

const NameSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,31}$/, "expected a parameter name");
const KeySchema = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/, "expected a lowercase step key");
const Bps = z.number().int().min(0).max(10_000);

export const ParamSpecSchema = z.discriminatedUnion("type", [
  z.object({
    name: NameSchema,
    type: z.literal("amount"),
    description: z.string().max(200).optional(),
    default: AmountSchema.optional(),
    min: AmountSchema.optional(),
    max: AmountSchema.optional(),
  }).strict(),
  z.object({
    name: NameSchema,
    type: z.literal("asset"),
    description: z.string().max(200).optional(),
    /** Assets the invoker may choose; the only way an asset other than a literal can enter a step. */
    allowed: z.array(AssetIdSchema).min(1).max(32),
    default: AssetIdSchema.optional(),
  }).strict(),
  z.object({
    name: NameSchema,
    type: z.literal("bps"),
    description: z.string().max(200).optional(),
    default: Bps.optional(),
    min: Bps.optional(),
    max: Bps.optional(),
  }).strict(),
]);
export type ParamSpec = z.infer<typeof ParamSpecSchema>;

const ParamRef = z.object({ $param: NameSchema, /** amounts only: scale the parameter, in basis points of its value */ bps: z.number().int().min(1).max(1_000_000).optional() }).strict();
/** Output (minimum received) of an earlier step this one depends on, quoted at expansion time. */
const StepOutRef = z.object({ $stepOut: KeySchema }).strict();
export type ParamRefValue = z.infer<typeof ParamRef>;
const AssetValue = z.union([AssetIdSchema, ParamRef]);
const AmountValue = z.union([AmountSchema, ParamRef, StepOutRef]);
const BpsValue = z.union([Bps, ParamRef]);

export const MacroStepSchema = z.object({
  key: KeySchema,
  venue: VenueIdSchema,
  action: z.string().min(1).max(32),
  dependsOn: z.array(KeySchema).max(11).default([]),
  assetIn: AssetValue.optional(),
  assetOut: AssetValue.optional(),
  asset: AssetValue.optional(),
  amountIn: AmountValue.optional(),
  amount: AmountValue.optional(),
  slippageBps: BpsValue.optional(),
  /** Share of the invocation's notional USD this step moves; the policy's USD value when no oracle price is available. */
  usdShareBps: Bps.optional(),
  compensation: z
    .object({ action: z.enum(["none", "rerouteToUsdc", "keepAsCash", "unwind"]).default("none"), description: z.string().max(200).default("") })
    .default({}),
}).strict();
export type MacroStep = z.infer<typeof MacroStepSchema>;

type Issue = (message: string, path?: (string | number)[]) => void;

function checkDefinition(def: { parameters: ParamSpec[]; steps: MacroStep[] }, issue: Issue): void {
  const params = new Map<string, ParamSpec>();
  def.parameters.forEach((p, i) => {
    if (params.has(p.name)) issue(`duplicate parameter ${p.name}`, ["parameters", i]);
    params.set(p.name, p);
    if (p.type === "amount") {
      if (p.min && p.max && BigInt(p.min) > BigInt(p.max)) issue(`${p.name}: min is above max`, ["parameters", i]);
      if (p.default !== undefined && ((p.min && BigInt(p.default) < BigInt(p.min)) || (p.max && BigInt(p.default) > BigInt(p.max)))) issue(`${p.name}: default is out of range`, ["parameters", i]);
    } else if (p.type === "asset") {
      if (p.default !== undefined && !p.allowed.includes(p.default)) issue(`${p.name}: default is not in the allowed assets`, ["parameters", i]);
    } else {
      if (p.min !== undefined && p.max !== undefined && p.min > p.max) issue(`${p.name}: min is above max`, ["parameters", i]);
      if (p.default !== undefined && ((p.min !== undefined && p.default < p.min) || (p.max !== undefined && p.default > p.max))) issue(`${p.name}: default is out of range`, ["parameters", i]);
    }
  });

  const seen = new Set<string>();
  def.steps.forEach((s, i) => {
    const at = (field: string) => ["steps", i, field];
    if (seen.has(s.key)) issue(`duplicate step key ${s.key}`, at("key"));
    if (!isAllowedStep(s.venue, s.action)) issue(`step ${s.key}: ${s.venue}:${s.action} is not an allowed macro action`, at("action"));
    for (const dep of s.dependsOn) if (!seen.has(dep)) issue(`step ${s.key}: dependsOn ${dep} must name an earlier step`, at("dependsOn"));
    const ref = (field: "assetIn" | "assetOut" | "asset" | "amountIn" | "amount" | "slippageBps", want: ParamSpec["type"]) => {
      const v = s[field];
      if (v === undefined || typeof v !== "object") return;
      if ("$stepOut" in v) {
        if (field !== "amountIn" && field !== "amount") issue(`step ${s.key}: ${field} cannot use $stepOut`, at(field));
        else if (!s.dependsOn.includes(v.$stepOut)) issue(`step ${s.key}: $stepOut ${v.$stepOut} must be listed in dependsOn`, at(field));
        return;
      }
      const spec = params.get(v.$param);
      if (!spec) issue(`step ${s.key}: ${field} uses undeclared parameter ${v.$param}`, at(field));
      else if (spec.type !== want) issue(`step ${s.key}: ${field} needs a ${want} parameter, ${v.$param} is ${spec.type}`, at(field));
      if (v.bps !== undefined && want !== "amount") issue(`step ${s.key}: bps scaling only applies to amounts`, at(field));
    };
    ref("assetIn", "asset");
    ref("assetOut", "asset");
    ref("asset", "asset");
    ref("amountIn", "amount");
    ref("amount", "amount");
    ref("slippageBps", "bps");
    const swapLike = s.assetIn !== undefined && s.amountIn !== undefined;
    const lendLike = s.asset !== undefined && s.amount !== undefined;
    if (!swapLike && !lendLike) issue(`step ${s.key}: needs assetIn and amountIn (or asset and amount)`, ["steps", i]);
    seen.add(s.key);
  });
}

export const MacroDefinitionSchema = z
  .object({
    version: z.literal(1).default(1),
    name: z.string().min(1).max(80),
    description: z.string().max(400).optional(),
    parameters: z.array(ParamSpecSchema).max(16).default([]),
    steps: z.array(MacroStepSchema).min(1).max(12),
  })
  .strict()
  .superRefine((def, ctx) => checkDefinition(def, (message, path) => ctx.addIssue({ code: z.ZodIssueCode.custom, message, path })));
export type MacroDefinition = z.infer<typeof MacroDefinitionSchema>;
export type MacroDefinitionInput = z.input<typeof MacroDefinitionSchema>;

export function parseDefinition(input: unknown): MacroDefinition {
  const parsed = MacroDefinitionSchema.safeParse(input);
  if (!parsed.success) throw new MacroError("invalid_definition", parsed.error.issues.map((i) => `${i.path.join(".") || "definition"}: ${i.message}`).join("; "));
  return parsed.data;
}

/** A stored macro. `id` is `macro_<hash>`; `codehash` is hashJson(definition). */
export interface Macro {
  id: string;
  userId?: string;
  name: string;
  description?: string;
  codehash: string;
  definition: MacroDefinition;
  sourceTakeId?: string;
  approvals: unknown[];
  createdAt: string;
  hcsSeq?: number;
}
