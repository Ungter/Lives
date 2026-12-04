// Deterministic enforcement after the LLM (PROPOSAL 6.2): nothing here is trusted to the model.
//  - assets only from the catalog, minus banned assets and assets above the risk dial
//  - bearish stance inverts exposure signs; direction is derived from the signs
//  - short exposure only at risk dial 3
//  - at least one checkable kill condition (priceCross, healthFactorBelow, timeAfter, drawdownBelow), else clarify or apply defaults
import { findAsset } from "../../catalog/index.js";
import { ThesisSchema, type Catalog, type KillCondition, type MarketSnapshot, type Profile, type Thesis, type RiskDial } from "../../shared/schemas.js";
import { MAX_HORIZON_DAYS, MIN_HORIZON_DAYS, type ThesisDraft } from "./draft.js";
import { sanitizeUntrusted } from "./sanitize.js";

export const ON_CHAIN_KILL_KINDS = ["priceCross", "healthFactorBelow", "timeAfter", "drawdownBelow"] as const;
const MAX_KILL_CONDITIONS = 6;
/** A timeAfter further out than this is not a useful kill condition. */
const MAX_DEADLINE_DAYS = 366;

export interface RuleContext {
  catalog: Catalog;
  profile: Profile;
  riskDial: RiskDial;
  nowSec: number;
  snapshot?: MarketSnapshot | undefined;
  /** Apply defaults when no checkable kill condition exists (option defaults:true, or the user already answered a clarification). */
  applyDefaults: boolean;
}

export type RuleOutcome =
  | { kind: "ok"; thesis: Thesis; notes: string[] }
  | { kind: "clarify"; questions: string[]; notes: string[] }
  | { kind: "reject"; reason: string; notes: string[] };

export const DEFAULT_CLARIFYING_QUESTIONS = [
  "What would prove this take wrong? Give a price level, a deadline, or a maximum loss (for example: 'out if HBAR falls below $0.04', 'exit after 7 days', or 'max loss 15%').",
] as const;

export function isCheckableOnChain(condition: KillCondition): boolean {
  return (ON_CHAIN_KILL_KINDS as readonly string[]).includes(condition.kind);
}

/** Base symbol of a "BASE/USD" pair whose base is an asset we can value (catalog feed or a snapshot price), else undefined. */
function priceFeedFor(pair: string, ctx: RuleContext): "catalog" | "snapshot" | undefined {
  const [base, quote] = pair.split("/");
  if (!base || quote !== "USD") return undefined;
  if (ctx.snapshot?.prices[pair]) return "snapshot";
  const asset = findAsset(ctx.catalog, base);
  // WHBAR is priced with the HBAR feed.
  return asset?.pythFeedId ? "catalog" : undefined;
}

export interface KillValidation {
  kept: KillCondition[];
  dropped: Array<{ condition: KillCondition; reason: string }>;
}

export function validateKillConditions(conditions: readonly KillCondition[], ctx: RuleContext): KillValidation {
  const kept: KillCondition[] = [];
  const dropped: KillValidation["dropped"] = [];
  const seen = new Set<string>();
  const maxDeadline = ctx.nowSec + MAX_DEADLINE_DAYS * 86_400;
  for (const c of conditions) {
    const key = JSON.stringify(c);
    if (seen.has(key)) continue;
    seen.add(key);
    const drop = (reason: string) => void dropped.push({ condition: c, reason });
    switch (c.kind) {
      case "priceCross": {
        const source = priceFeedFor(c.pair, ctx);
        if (!source) {
          drop(`no price feed for ${c.pair} (only USD pairs of assets with a feed, or pairs in the market snapshot, are checkable)`);
          break;
        }
        const tick = ctx.snapshot?.prices[c.pair];
        if (tick && ((c.op === "<" && c.level >= tick.price) || (c.op === ">" && c.level <= tick.price))) {
          drop(`${c.pair} ${c.op} ${c.level} is already true at the current price ${tick.price}`);
          break;
        }
        if (tick && (c.level > tick.price * 20 || c.level < tick.price / 20)) {
          drop(`${c.pair} level ${c.level} is more than 20x away from the current price ${tick.price}`);
          break;
        }
        kept.push(c);
        break;
      }
      case "timeAfter":
        if (c.unix <= ctx.nowSec) drop("deadline is in the past");
        else if (c.unix > maxDeadline) drop(`deadline is more than ${MAX_DEADLINE_DAYS} days away`);
        else kept.push(c);
        break;
      case "drawdownBelow":
        kept.push(c);
        break;
      case "healthFactorBelow":
        if (ctx.riskDial < 2) drop("health factor needs lending or borrowing (risk dial 2+)");
        else if (c.level <= 1) drop("health factor level must be above 1 (below 1 is liquidation)");
        else kept.push(c);
        break;
      case "evidence":
        kept.push(c);
        break;
    }
  }
  return { kept: kept.slice(0, MAX_KILL_CONDITIONS), dropped };
}

/** timeAfter(now + horizon) plus drawdownBelow(profile.maxDrawdownBps), each only when not already present. */
export function applyDefaultKillConditions(conditions: readonly KillCondition[], horizonDays: number, profile: Profile, nowSec: number): KillCondition[] {
  const out = [...conditions];
  if (!out.some((c) => c.kind === "timeAfter")) out.push({ kind: "timeAfter", unix: nowSec + Math.max(1, Math.round(horizonDays * 86_400)) });
  if (!out.some((c) => c.kind === "drawdownBelow")) out.push({ kind: "drawdownBelow", bps: profile.maxDrawdownBps });
  return out.slice(0, MAX_KILL_CONDITIONS);
}

function clampHorizon(days: number): number {
  return Math.min(MAX_HORIZON_DAYS, Math.max(MIN_HORIZON_DAYS, days));
}

/** Applies every deterministic rule to a validated draft. */
export function finalizeDraft(draft: ThesisDraft, ctx: RuleContext): RuleOutcome {
  const notes: string[] = [];

  // 1. Exposures: catalog, banned, risk dial.
  const banned = new Set(ctx.profile.bannedAssets);
  let exposures = draft.exposures.map((e) => ({
    factor: sanitizeUntrusted(e.factor, 120) || "exposure",
    sign: e.sign,
    assets: [...new Set(e.assets)].filter((id) => {
      const asset = findAsset(ctx.catalog, id);
      if (!asset) {
        notes.push(`dropped ${id}: not in the catalog`);
        return false;
      }
      if (banned.has(id)) {
        notes.push(`dropped ${id}: banned by the profile`);
        return false;
      }
      if (asset.minRiskDial > ctx.riskDial) {
        notes.push(`dropped ${id}: needs risk dial ${asset.minRiskDial}, take uses ${ctx.riskDial}`);
        return false;
      }
      return true;
    }),
  }));
  exposures = exposures.filter((e) => e.assets.length > 0);

  if (exposures.length === 0) {
    const questions = draft.clarifyingQuestions.map((q) => sanitizeUntrusted(q, 300)).filter(Boolean);
    if (draft.exposures.length === 0 && questions.length > 0) return { kind: "clarify", questions, notes };
    return {
      kind: "reject",
      reason: draft.exposures.length === 0 ? "the take names no asset in the catalog" : "every asset in the take is banned, outside the catalog or above the risk dial",
      notes,
    };
  }

  // 2. Bearish takes invert the sign of every exposure; relative takes keep the signs they were given.
  if (draft.stance === "bearish") {
    exposures = exposures.map((e) => ({ ...e, sign: e.sign === 1 ? (-1 as const) : (1 as const) }));
    notes.push("bearish stance: exposure signs inverted");
  }

  // 3. The same asset on both sides is contradictory.
  const signByAsset = new Map<string, number>();
  for (const e of exposures) {
    for (const a of e.assets) {
      const prev = signByAsset.get(a);
      if (prev !== undefined && prev !== e.sign) return { kind: "reject", reason: `contradictory exposures: ${a} is both long and short`, notes };
      signByAsset.set(a, e.sign);
    }
  }

  // 4. Short exposure only when the dial permits borrowing.
  const hasShort = exposures.some((e) => e.sign === -1);
  if (hasShort && ctx.riskDial < 3) {
    return {
      kind: "reject",
      reason: `this take needs a short position, which requires risk dial 3 (borrowing); the take uses dial ${ctx.riskDial}`,
      notes,
    };
  }

  // 5. Direction follows the signs.
  const signs = new Set(exposures.map((e) => e.sign));
  const direction: Thesis["direction"] = signs.size === 2 ? "relative" : signs.has(-1) ? "short" : "long";

  // 6. Kill conditions: validate, require one checkable, else clarify or default.
  const horizonDays = clampHorizon(draft.horizonDays);
  const validation = validateKillConditions(draft.killConditions, ctx);
  for (const d of validation.dropped) notes.push(`dropped kill condition ${d.condition.kind}: ${d.reason}`);
  let killConditions = validation.kept;
  if (!killConditions.some(isCheckableOnChain)) {
    if (!ctx.applyDefaults) {
      const questions = draft.clarifyingQuestions.map((q) => sanitizeUntrusted(q, 300)).filter(Boolean);
      return { kind: "clarify", questions: questions.length ? questions : [...DEFAULT_CLARIFYING_QUESTIONS], notes };
    }
    killConditions = applyDefaultKillConditions(killConditions, horizonDays, ctx.profile, ctx.nowSec);
    notes.push("no checkable kill condition: defaults applied (timeAfter horizon, drawdownBelow profile max)");
  }

  const events = draft.events?.map((ev) => ({ question: sanitizeUntrusted(ev.question, 300), side: ev.side })).filter((ev) => ev.question.length > 0);
  const parsed = ThesisSchema.safeParse({
    direction,
    exposures,
    ...(events && events.length > 0 ? { events } : {}),
    horizonDays,
    confidence: Math.min(1, Math.max(0, draft.confidence)),
    assumptions: draft.assumptions.map((a) => sanitizeUntrusted(a, 400)).filter(Boolean).slice(0, 8),
    killConditions,
  });
  if (!parsed.success) return { kind: "reject", reason: `thesis failed validation: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`, notes };
  return { kind: "ok", thesis: parsed.data, notes };
}
