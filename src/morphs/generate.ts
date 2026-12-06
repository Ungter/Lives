// Morph generator: asks the small model for a panel laid out for this take (constrained by MorphSpecSchema, so it can only use the
// declared blocks, bindings and actions), and falls back to a deterministic template when there is no model or its output fails.
// Either way the result is re-validated and the essential controls (trim / exit / check interval) are guaranteed to be present.
import type { Leg, KillCondition, Profile, Thesis } from "../shared/schemas.js";
import type { LlmClient } from "../shared/ports.js";
import { CHECK_INTERVAL_MAX_SEC, CHECK_INTERVAL_MIN_SEC } from "../shared/schemas.js";
import { BINDABLE_PATHS, BINDING_FILTERS, LEG_BINDABLE_FIELDS, MorphSpecSchema, type MorphAction, type MorphBlock, type MorphSpec } from "./schema.js";

export interface GenerateInput {
  take: {
    id: string;
    text: string;
    amountUsd: number;
    network: string;
    status: string;
    riskDial?: number;
    thesis?: Thesis;
    legs: readonly Leg[];
    killConditions: readonly { condition: KillCondition; enforcement: "onchain" | "offchain" }[];
  };
  profile: Pick<Profile, "trimPct" | "tauTrim" | "tauExit" | "riskDial" | "checkIntervalSec" | "maxDrawdownBps">;
  checkIntervalSec: number;
}

export interface GenerateResult {
  spec: MorphSpec;
  generator: "llm" | "template";
  /** Why the template was used (no model, invalid output, ...). */
  fallbackReason?: string;
}

export const CHECK_INTERVAL_PRESETS = [300, 900, 3_600, 21_600, 86_400, 604_800] as const;

/** Removes binding braces from untrusted text placed into a template field (it must render literally, never as a binding). */
const literal = (text: string, max: number) => {
  const flat = text.replace(/[{}]/g, "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

export function describeKill(c: KillCondition): string {
  switch (c.kind) {
    case "priceCross":
      return `${c.pair} ${c.op === "<" ? "falls below" : "rises above"} ${c.level}`;
    case "healthFactorBelow":
      return `${c.market} health factor below ${c.level}`;
    case "timeAfter":
      return `time passes ${new Date(c.unix * 1000).toISOString().slice(0, 10)}`;
    case "drawdownBelow":
      return `drawdown deeper than ${c.bps / 100}%`;
    case "evidence":
      return `conviction drops below ${Math.round(c.convictionBelow * 100)}%`;
  }
}

function titleOf(input: GenerateInput): string {
  const th = input.take.thesis;
  const factor = th?.exposures[0]?.factor;
  if (th && factor) return literal(`${th.direction === "short" ? "Short" : th.direction === "relative" ? "Relative" : "Long"} ${factor}`, 80);
  return literal(input.take.text, 80) || "Your basket";
}

/** The controls every morph carries (an LLM layout may relabel them, never drop them). */
export function essentialActions(input: GenerateInput): MorphAction[] {
  const trimDefault = Math.min(100, Math.max(5, Math.round(input.profile.trimPct / 5) * 5 || 25));
  const options = [...new Set([...CHECK_INTERVAL_PRESETS, input.checkIntervalSec])]
    .filter((s) => s >= CHECK_INTERVAL_MIN_SEC && s <= CHECK_INTERVAL_MAX_SEC)
    .sort((a, b) => a - b)
    .slice(0, 8);
  return [
    { id: "trim", kind: "trim", label: "Trim", hint: "Unwind part of every open leg through its exit route.", input: { kind: "slider", min: 5, max: 100, step: 5, default: trimDefault } },
    { id: "set-interval", kind: "setCheckInterval", label: "Check interval", hint: "How often the on-chain rules re-check themselves (each check costs HBAR).", options },
    { id: "exit", kind: "exit", label: "Exit position", confirm: "Exit the whole position through the committed exit routes?" },
    { id: "regenerate", kind: "regenerate", label: "Rebuild panel" },
  ];
}

/** Deterministic layout: works for every take, no model needed. */
export function templateSpec(input: GenerateInput): MorphSpec {
  const th = input.take.thesis;
  const actions = essentialActions(input);
  const assumptions = (th?.assumptions ?? []).slice(0, 3).map((a) => literal(a, 120));
  const blocks: MorphBlock[] = [
    {
      kind: "header",
      title: titleOf(input),
      subtitle: "{{amountUsd | usd}} on {{network}} · {{legCount | plural:leg}} · {{horizonDays | default:?}} day horizon",
      badge: "{{displayStatus | upper}}",
    },
    {
      kind: "stats",
      items: [
        { label: "Value", value: "{{valueUsd | usd}}", hint: "of {{amountUsd | usd}}" },
        { label: "PnL", value: "{{pnlUsd | signedUsd}}", hint: "{{pnlPct | signedPct}} · {{pnlSource}}", toneFrom: "pnlUsd" },
        { label: "Conviction", value: "{{conviction | pct}}", hint: "trim < {{tauTrim | pct}} · exit < {{tauExit | pct}}", toneFrom: "convictionDelta" },
        { label: "Next check", value: "{{nextCheckAt | ago}}", hint: "every {{checkIntervalSec | duration}}" },
      ],
    },
    { kind: "allocation", title: "Allocation" },
    { kind: "legs", title: "Legs", columns: ["venue", "weight", "price", "change", "pnl", "status"], showReasons: true },
    { kind: "sparkline", title: "Conviction", series: "conviction", showThresholds: true },
    { kind: "rules", title: "Kill conditions", showModule: true },
    ...(assumptions.length ? [{ kind: "text" as const, text: `Holds while: ${assumptions.join(" · ")}`, tone: "info" as const }] : []),
    { kind: "actions", ids: actions.map((a) => a.id) },
    { kind: "activity", title: "Agent activity", limit: 5 },
  ];
  return MorphSpecSchema.parse({
    title: titleOf(input),
    summary: literal(input.take.text, 240),
    tone: th?.direction === "short" ? "info" : "brand",
    card: {
      blocks: [
        { kind: "header", title: titleOf(input), badge: "{{displayStatus | upper}}", subtitle: "{{amountUsd | usd}} · {{legCount | plural:leg}}" },
        {
          kind: "stats",
          items: [
            { label: "PnL", value: "{{pnlUsd | signedUsd}}", toneFrom: "pnlUsd" },
            { label: "Conviction", value: "{{conviction | pct}}", toneFrom: "convictionDelta" },
            { label: "Rules", value: "{{activeRules}} active", hint: "{{onchainRules}} on-chain" },
          ],
        },
        { kind: "allocation" },
      ],
    },
    blocks,
    actions,
    pulses: [
      { id: "status", every: 15 },
      { id: "prices", every: 15 },
      { id: "conviction", every: 30 },
      { id: "rules", every: 60 },
      { id: "activity", every: 15 },
    ],
  });
}

const SYSTEM = `You lay out a "morph": a compact live panel for one investment take (a basket of legs on Hedera venues), shown to its owner.
Return JSON matching the schema exactly. You choose which blocks to show, in which order, with short, plain labels.

Blocks: header {title, subtitle?, badge?}; stats {items:[{label, value, hint?, tone?, toneFrom?}]} (max 6); allocation {title?};
legs {title?, columns: subset of venue|weight|price|change|pnl|status, showReasons}; rules {title?, showModule}; sparkline {title?, series:"conviction", showThresholds};
activity {title?, limit 1-10}; text {text, tone?}; actions {ids: action ids declared in "actions"}.
"card" is the small tile in the list (1-4 blocks: a header and one stats block are usually enough); "blocks" is the full panel (max 24).

Text fields (header title/subtitle/badge, stat value/hint, text) may contain bindings {{path | filter}} that the server fills with live data.
Allowed paths: ${BINDABLE_PATHS.join(", ")}, and legs.<index>.<${LEG_BINDABLE_FIELDS.join("|")}>.
Allowed filters: ${BINDING_FILTERS.join(", ")} (pct/signedPct take fractions; duration takes seconds; default:x and truncate:n take an argument).
Never invent other paths or filters. Never put numbers you were given into text: bind them so they stay live.
A header badge shows the take's state: use {{displayStatus | upper}}, never a literal word like "Draft" (the state changes after you write it).

Actions (the owner adjusts the position from the panel; ids are lowercase slugs):
- {kind:"trim", id, label, input:{kind:"slider", min, max, step, default}} percent of every open leg (1-100)
- {kind:"exit", id, label, confirm}
- {kind:"setCheckInterval", id, label, options:[seconds]} how often the on-chain rules re-check (${CHECK_INTERVAL_MIN_SEC}-${CHECK_INTERVAL_MAX_SEC})
- {kind:"regenerate", id, label}
Include trim, exit and setCheckInterval. Pulses: [{id: status|prices|conviction|rules|activity, every: seconds 10-3600}].
Keep labels under 4 words. No emoji. Write for the owner, not for engineers.`;

function promptOf(input: GenerateInput): string {
  const t = input.take;
  return JSON.stringify(
    {
      take: { text: t.text, amountUsd: t.amountUsd, network: t.network, status: t.status, riskDial: t.riskDial ?? input.profile.riskDial },
      thesis: t.thesis ? { direction: t.thesis.direction, exposures: t.thesis.exposures, horizonDays: t.thesis.horizonDays, assumptions: t.thesis.assumptions } : undefined,
      legs: t.legs.map((l, i) => ({ index: i, asset: l.asset, venue: l.venue, action: l.action, weight: l.weight, reason: l.reason, gainsIfRight: l.gainsIfRight })),
      killConditions: t.killConditions.map((k) => ({ rule: describeKill(k.condition), enforcement: k.enforcement })),
      profile: { trimPct: input.profile.trimPct, tauTrim: input.profile.tauTrim, tauExit: input.profile.tauExit, checkIntervalSec: input.checkIntervalSec },
      checkIntervalPresets: CHECK_INTERVAL_PRESETS,
    },
    null,
    1,
  );
}

/** A header badge without a binding goes stale (the model wrote "Draft" at compose time on a take that is open now): bind it. */
function liveBadges<B extends { kind: string; badge?: string }>(blocks: readonly B[]): B[] {
  return blocks.map((b) => (b.kind === "header" && b.badge !== undefined && !b.badge.includes("{{") ? { ...b, badge: "{{displayStatus | upper}}" } : b));
}

/** Adds the essential actions (and a block placing them) the model left out; drops action ids no block can reach. Binds literal badges. */
export function withEssentials(spec: MorphSpec, input: GenerateInput): MorphSpec {
  spec = { ...spec, blocks: liveBadges(spec.blocks), ...(spec.card ? { card: { ...spec.card, blocks: liveBadges(spec.card.blocks) } } : {}) };
  const essentials = essentialActions(input);
  const actions = [...spec.actions];
  for (const e of essentials) if (!actions.some((a) => a.kind === e.kind) && actions.length < 8) actions.push({ ...e, id: actions.some((a) => a.id === e.id) ? `${e.id}-x` : e.id });
  const placed = new Set(spec.blocks.flatMap((b) => (b.kind === "actions" ? b.ids : [])));
  const missing = actions.map((a) => a.id).filter((id) => !placed.has(id));
  const blocks = missing.length && spec.blocks.length < 24 ? [...spec.blocks, { kind: "actions" as const, ids: missing }] : spec.blocks;
  return MorphSpecSchema.parse({ ...spec, actions, blocks });
}

export interface GenerateDeps {
  llm?: LlmClient;
  /** Hard cap on the model call (ms). Default 45 s. */
  timeoutMs?: number;
}

export async function generateMorphSpec(input: GenerateInput, deps: GenerateDeps): Promise<GenerateResult> {
  if (!deps.llm) return { spec: templateSpec(input), generator: "template", fallbackReason: "no model configured" };
  try {
    const llm = deps.llm;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const raw = await Promise.race([
      llm.generateObject({ schema: MorphSpecSchema, schemaName: "morph", system: SYSTEM, prompt: promptOf(input), tier: "small", temperature: 0.2, maxRetries: 2 }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("morph layout timed out")), deps.timeoutMs ?? 45_000);
      }),
    ]).finally(() => clearTimeout(timer));
    return { spec: withEssentials(MorphSpecSchema.parse(raw), input), generator: "llm" };
  } catch (err) {
    return { spec: templateSpec(input), generator: "template", fallbackReason: err instanceof Error ? err.message : String(err) };
  }
}
