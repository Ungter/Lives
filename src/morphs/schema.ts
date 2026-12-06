// Morph schema v1: the declarative panel the agent builds for a take's basket (same idea as Empryo's morphs: blocks + host-fetched live
// feeds ("pulses") + declared actions + state). The spec is data only: the web app draws every block, and every action is mapped by the
// API onto the existing take service / executor paths (policy, dry-run unless LIVE_TX=1). Text fields may carry `{{bindings}}` over the
// take's live data (LiveData below); the API resolves them on every read, so the client never evaluates anything.
//
// Mirrored by web/src/lib/morph.ts. Extend, never break: a breaking change bumps MORPH_VERSION.
import { z } from "zod";
import { CHECK_INTERVAL_MAX_SEC, CHECK_INTERVAL_MIN_SEC, type AgentStepKind, type AgentStepStatus, type KillCondition, type Network, type TakeStatus } from "../shared/schemas.js";

export const MORPH_VERSION = 1 as const;

// ---------------------------------------------------------------------------
// Bindings: {{path | filter:arg | ...}} over LiveData. A fixed set of paths and filters; anything else fails validation.
// ---------------------------------------------------------------------------

/** Scalar paths a binding may read (plus `legs.<i>.<legField>`). */
export const BINDABLE_PATHS = [
  "status",
  "displayStatus",
  "network",
  "dryRun",
  "amountUsd",
  "valueUsd",
  "pnlUsd",
  "pnlPct",
  "pnlSource",
  "conviction",
  "convictionDelta",
  "tauTrim",
  "tauExit",
  "direction",
  "horizonDays",
  "legCount",
  "openLegs",
  "activeRules",
  "onchainRules",
  "checkIntervalSec",
  "nextCheckAt",
  "moduleAddress",
  "asOf",
] as const;
export type BindablePath = (typeof BINDABLE_PATHS)[number];

export const LEG_BINDABLE_FIELDS = ["asset", "venue", "action", "weight", "amountUsd", "priceUsd", "changePct", "pnlUsd", "status"] as const;

/** usd: $1,234.56 · signedUsd: +$1.20 · pct: fraction to % · signedPct · num · int · ago · date · duration (seconds) · upper/lower · default:x · truncate:n */
export const BINDING_FILTERS = ["usd", "signedUsd", "pct", "signedPct", "num", "int", "ago", "date", "duration", "upper", "lower", "default", "truncate", "short", "plural"] as const;
export type BindingFilter = (typeof BINDING_FILTERS)[number];

export const BINDING_RE = /\{\{\s*([^}]*?)\s*\}\}/g;

export interface ParsedBinding {
  path: string;
  filters: { name: string; arg?: string }[];
}

export function parseBinding(inner: string): ParsedBinding {
  const [path = "", ...rest] = inner.split("|").map((s) => s.trim());
  return {
    path,
    filters: rest.map((f) => {
      const i = f.indexOf(":");
      return i < 0 ? { name: f } : { name: f.slice(0, i).trim(), arg: f.slice(i + 1).trim() };
    }),
  };
}

const LEG_PATH_RE = new RegExp(`^legs\\.(\\d{1,2})\\.(${LEG_BINDABLE_FIELDS.join("|")})$`);

export function isBindablePath(path: string): boolean {
  return (BINDABLE_PATHS as readonly string[]).includes(path) || LEG_PATH_RE.test(path);
}

/** Problems with the bindings of one template (unknown path or filter). Empty = valid. */
export function bindingProblems(template: string): string[] {
  const problems: string[] = [];
  for (const match of template.matchAll(BINDING_RE)) {
    const { path, filters } = parseBinding(match[1] ?? "");
    if (!isBindablePath(path)) problems.push(`unknown binding path "${path}"`);
    for (const f of filters) if (!(BINDING_FILTERS as readonly string[]).includes(f.name)) problems.push(`unknown filter "${f.name}"`);
  }
  return problems;
}

/** A display string that may contain bindings. */
const template = (max: number) =>
  z
    .string()
    .max(max)
    .superRefine((value, ctx) => {
      for (const message of bindingProblems(value)) ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    });

// ---------------------------------------------------------------------------
// Blocks
// ---------------------------------------------------------------------------

export const ToneSchema = z.enum(["neutral", "good", "warn", "bad", "info", "brand"]);
export type Tone = z.infer<typeof ToneSchema>;

export const ActionIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, "expected a lowercase slug like trim-25");

const title = z.string().trim().min(1).max(60);

export const HeaderBlockSchema = z.object({
  kind: z.literal("header"),
  title: template(120).refine((s) => s.trim().length > 0, "title is required"),
  subtitle: template(200).optional(),
  /** Short status chip, e.g. "{{displayStatus | upper}}". */
  badge: template(40).optional(),
});

export const StatItemSchema = z.object({
  label: z.string().trim().min(1).max(40),
  value: template(80),
  hint: template(120).optional(),
  tone: ToneSchema.optional(),
  /** Tone follows the sign of this path's value (good above 0, bad below). */
  toneFrom: z.enum(["pnlUsd", "pnlPct", "convictionDelta"]).optional(),
});
export const StatsBlockSchema = z.object({ kind: z.literal("stats"), items: z.array(StatItemSchema).min(1).max(6) });

/** Weights of the basket's legs as a bar. */
export const AllocationBlockSchema = z.object({ kind: z.literal("allocation"), title: title.optional() });

export const LegColumnSchema = z.enum(["venue", "weight", "price", "change", "pnl", "status"]);
export type LegColumn = z.infer<typeof LegColumnSchema>;
/** One row per leg, with its live price and PnL estimate. */
export const LegsBlockSchema = z.object({
  kind: z.literal("legs"),
  title: title.optional(),
  columns: z.array(LegColumnSchema).min(1).max(6).default(["weight", "price", "change", "pnl"]),
  /** Show each leg's `reason` / `gainsIfRight` under it (full variant only). */
  showReasons: z.boolean().default(false),
});

/** Kill conditions with their enforcement, the rule module and its next on-chain check. */
export const RulesBlockSchema = z.object({ kind: z.literal("rules"), title: title.optional(), showModule: z.boolean().default(true) });

/** Conviction history from the evidence graph, with the trim / exit thresholds. */
export const SparklineBlockSchema = z.object({
  kind: z.literal("sparkline"),
  title: title.optional(),
  series: z.literal("conviction").default("conviction"),
  showThresholds: z.boolean().default(true),
});

/** The latest agent steps on the take. */
export const ActivityBlockSchema = z.object({ kind: z.literal("activity"), title: title.optional(), limit: z.number().int().min(1).max(10).default(5) });

export const TextBlockSchema = z.object({ kind: z.literal("text"), text: template(400).refine((s) => s.trim().length > 0, "text is required"), tone: ToneSchema.optional() });

/** Places declared actions (by id) as buttons / sliders. */
export const ActionsBlockSchema = z.object({ kind: z.literal("actions"), ids: z.array(ActionIdSchema).min(1).max(8) });

export const MorphBlockSchema = z.discriminatedUnion("kind", [
  HeaderBlockSchema,
  StatsBlockSchema,
  AllocationBlockSchema,
  LegsBlockSchema,
  RulesBlockSchema,
  SparklineBlockSchema,
  ActivityBlockSchema,
  TextBlockSchema,
  ActionsBlockSchema,
]);
export type MorphBlock = z.infer<typeof MorphBlockSchema>;
export type MorphBlockKind = MorphBlock["kind"];

// ---------------------------------------------------------------------------
// Actions: every kind maps to one existing path (see src/morphs/service.ts act()).
// ---------------------------------------------------------------------------

const actionBase = { id: ActionIdSchema, label: z.string().trim().min(1).max(40), hint: z.string().max(160).optional() };

/** Unwinds `value`% of every open leg through its committed exit route (executor trimTake; policy applies). */
export const TrimActionSchema = z
  .object({
    ...actionBase,
    kind: z.literal("trim"),
    input: z.object({
      kind: z.literal("slider"),
      min: z.number().int().min(1).max(100),
      max: z.number().int().min(1).max(100),
      step: z.number().int().min(1).max(50).default(5),
      default: z.number().int().min(1).max(100),
    }),
  })
  .refine((a) => a.input.min <= a.input.default && a.input.default <= a.input.max, { message: "trim slider needs min <= default <= max", path: ["input"] });

/** Exits the whole take (take service exit: unwinds open legs, disarms armed takes, rejects drafts). Always asks for confirmation. */
export const ExitActionSchema = z.object({ ...actionBase, kind: z.literal("exit"), confirm: z.string().max(200).default("Exit the whole position?") });

/** Changes how often the take's on-chain rule module re-checks its kill conditions (seconds, within the module's bounds). */
export const CheckIntervalActionSchema = z.object({
  ...actionBase,
  kind: z.literal("setCheckInterval"),
  options: z.array(z.number().int().min(CHECK_INTERVAL_MIN_SEC).max(CHECK_INTERVAL_MAX_SEC)).min(1).max(8),
});

/** Rebuilds the morph from the take as it is now. */
export const RegenerateActionSchema = z.object({ ...actionBase, kind: z.literal("regenerate") });

export const MorphActionSchema = z.union([TrimActionSchema, ExitActionSchema, CheckIntervalActionSchema, RegenerateActionSchema]);
export type MorphAction = z.infer<typeof MorphActionSchema>;
export type MorphActionKind = MorphAction["kind"];

// ---------------------------------------------------------------------------
// Pulses: the live feeds the host resolves server-side on every read; `every` is the client's refresh hint (seconds).
// ---------------------------------------------------------------------------

export const PulseIdSchema = z.enum(["status", "prices", "conviction", "rules", "activity"]);
export type PulseId = z.infer<typeof PulseIdSchema>;
export const PulseSchema = z.object({ id: PulseIdSchema, every: z.number().int().min(10).max(3_600).default(15) });
export type Pulse = z.infer<typeof PulseSchema>;

// ---------------------------------------------------------------------------
// Spec (what the generator produces) and the stored morph
// ---------------------------------------------------------------------------

function checkActionRefs(spec: { actions: { id: string }[]; blocks: MorphBlock[]; card: { blocks: MorphBlock[] } }, ctx: z.RefinementCtx): void {
  const ids = new Set<string>();
  spec.actions.forEach((a, i) => {
    if (ids.has(a.id)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `duplicate action id "${a.id}"`, path: ["actions", i, "id"] });
    ids.add(a.id);
  });
  const check = (blocks: MorphBlock[], path: (string | number)[]) =>
    blocks.forEach((b, i) => {
      if (b.kind !== "actions") return;
      for (const id of b.ids) if (!ids.has(id)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `actions block references undeclared action "${id}"`, path: [...path, i, "ids"] });
    });
  check(spec.blocks, ["blocks"]);
  check(spec.card.blocks, ["card", "blocks"]);
}

const specShape = {
  title: z.string().trim().min(1).max(80),
  summary: z.string().trim().max(240).optional(),
  tone: ToneSchema.default("neutral"),
  /** The compact tile on the /takes list. */
  card: z.object({ blocks: z.array(MorphBlockSchema).min(1).max(4) }),
  /** The full panel on the take page. */
  blocks: z.array(MorphBlockSchema).min(1).max(24),
  actions: z.array(MorphActionSchema).max(8).default([]),
  pulses: z.array(PulseSchema).max(5).default([]),
};

export const MorphSpecSchema = z.object(specShape).superRefine(checkActionRefs);
export type MorphSpec = z.infer<typeof MorphSpecSchema>;
export type MorphSpecInput = z.input<typeof MorphSpecSchema>;

export const MorphStateSchema = z.record(z.union([z.string().max(200), z.number(), z.boolean()])).refine((s) => Object.keys(s).length <= 32, "at most 32 state keys");

export const MorphSchema = z
  .object({
    v: z.literal(MORPH_VERSION),
    takeId: z.string().min(1),
    userId: z.string().min(1),
    generator: z.enum(["llm", "template"]),
    revision: z.number().int().min(1).default(1),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    /** Leg prices (USD) when the morph was built: the per-leg change / PnL estimate is measured from here. */
    baseline: z.object({ at: z.string().datetime(), prices: z.record(z.number().positive()) }),
    state: MorphStateSchema.default({}),
    ...specShape,
  })
  .superRefine(checkActionRefs);
export type Morph = z.infer<typeof MorphSchema>;

// ---------------------------------------------------------------------------
// Live data (resolved by the API on every read; never stored)
// ---------------------------------------------------------------------------

export interface LiveLeg {
  id: string;
  asset: string;
  venue: string;
  action: string;
  weight: number;
  amountUsd?: number;
  status: string;
  /** -1 for borrow / short legs (they gain when the price falls). */
  sign: 1 | -1;
  priceUsd?: number;
  baselineUsd?: number;
  /** Price change since the baseline, as a fraction. */
  changePct?: number;
  /** amountUsd * changePct * sign: an estimate, labelled as such. */
  pnlUsd?: number;
  reason: string;
  gainsIfRight: string;
}

export interface LiveRule {
  id: string;
  kind: KillCondition["kind"];
  text: string;
  enforcement: "onchain" | "offchain";
  status: "active" | "triggered" | "cleared";
  moduleAddress?: string;
  triggeredAt?: string;
}

export interface LiveStep {
  id: string;
  kind: AgentStepKind;
  title: string;
  summary?: string;
  status: AgentStepStatus;
  ts: string;
}

export interface LiveActionState {
  enabled: boolean;
  reason?: string;
}

export interface LiveData {
  asOf: string;
  status: TakeStatus;
  displayStatus: string;
  network: Network;
  dryRun: boolean;
  amountUsd: number;
  direction?: string;
  horizonDays?: number;
  valueUsd?: number;
  pnlUsd?: number;
  pnlPct?: number;
  /** executor: the executor's accounting; estimate: leg prices against the baseline; none. */
  pnlSource: "executor" | "estimate" | "none";
  legs: LiveLeg[];
  legCount: number;
  openLegs: number;
  conviction?: number;
  convictionDelta?: number;
  convictionHistory: { at: string; value: number }[];
  tauTrim?: number;
  tauExit?: number;
  rules: LiveRule[];
  activeRules: number;
  onchainRules: number;
  moduleAddress?: string;
  moduleTemplate?: string;
  checkIntervalSec: number;
  /** Next on-chain self-check booked through HSS, when known. */
  nextCheckAt?: string;
  scheduleStatus?: string;
  steps: LiveStep[];
  actions: Record<string, LiveActionState>;
  /** Pieces that could not be read this time (prices, conviction, rules, activity, status). */
  missing: string[];
}

/** What GET /takes/:id/morph answers: the morph with its bindings resolved, plus the live data the blocks draw from. */
export type ResolvedMorph = Morph & { live: LiveData; resolved: true };
