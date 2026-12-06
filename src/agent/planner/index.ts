// Basket planner (M3, PROPOSAL 6.3): thesis -> candidate legs (risk-dial gated) -> per-leg checks (sign, venue, price impact, minimum size,
// policy) -> LLM-proposed weights -> deterministic normalizer -> exit routes -> Plan DAG with preconditions, compensations,
// simulation flags and idempotency keys. SODAX bridge in/out are asyncIntent steps.
import { z } from "zod";
import { systemClock } from "../../lib/clock.js";
import { createLogger } from "../../lib/log.js";
import { venueAvailable } from "../../config/networks.js";
import type { Clock, LlmClient, PolicyEngine, VenueAdapter } from "../../shared/ports.js";
import {
  BasketPlanSchema,
  PlanBasketInputSchema,
  PolicyContextSchema,
  type BasketPlan,
  type Catalog,
  type ExitRoute,
  type Leg,
  type PlanBasketInput,
  type PlanStep,
  type Precondition,
} from "../../shared/schemas.js";
import { POLYMARKET_STEP_ACTION, zeroQuote } from "../../polymarket/step.js";
import { STOCK_QUOTE_MIN_USD, type StockFailureMode } from "../../stocks/constants.js";
import { applyStockMinimum } from "../../stocks/minimum.js";
import { sanitizeUntrusted } from "../thesis/sanitize.js";
import { PlanningError, adapterOf, assetOf, compensation, makeStep, priceUsd, quoteParams, quoteWith, toJson, type PlanCtx } from "./context.js";
import { enumerateCandidates, type CandidateSpec, type RejectedCandidate } from "./instruments.js";
import { buildLeg, type LegBuild } from "./legs.js";
import { normalizeWeights, reserveFraction } from "./normalizer.js";

export * from "./instruments.js";
export { normalizeWeights, reserveFraction, micros, WEIGHT_SCALE, type WeightInput, type WeightLimits } from "./normalizer.js";
export { PlanningError } from "./context.js";

const log = createLogger("planner");

export interface PlannerDeps {
  llm: LlmClient;
  catalog: Catalog;
  venues: readonly VenueAdapter[];
  clock?: Clock;
  /** PolicyEngine port: each leg is dry-evaluated at the postNormalize stage. Omitted: policy compatibility is not checked (noted). */
  policy?: PolicyEngine;
  /** Tokenized stocks (N2): `enabled` is STOCKS_ENABLED. Omitted: stocks are never planned. */
  stocks?: { enabled: boolean; failureMode?: StockFailureMode };
  /** Polymarket legs (N12): `enabled` is POLYMARKET_ENABLED, `budgetUsd` the take's budget (POLY_TAKE_BUDGET_USD). Omitted: events are not traded. */
  polymarket?: { enabled: boolean; budgetUsd: number };
}

/** Optional planning inputs on top of PlanBasketInput. */
export interface PlanBasketExtras {
  /** The user's signed jurisdiction attestation is on file (stocksEligible). Stocks are planned only when this and `deps.stocks.enabled` are true. */
  stocksEligible?: boolean;
  /** Catalog asset the take is funded in. Default USDC. */
  fundingAsset?: string;
  /** SODAX bridge-in: funds arrive from another chain as an asyncIntent step that every leg waits for. Mainnet only. */
  bridgeIn?: {
    chain: string;
    token: string;
    symbol?: string;
    decimals?: number;
    /**
     * Explicit request for another bridge (N10): LayerZero, CCIP or Axelar. SODAX stays the default. Those bridges carry their own tokens (USDT0, SAUCE, ...),
     * so the take must be funded in the token they deliver (`symbol`); otherwise planning refuses. `sender` is the funding wallet on the source chain.
     */
    via?: "sodax" | "layerzero" | "ccip" | "axelar";
    sender?: string;
  };
}

export interface PlanDiagnostics {
  rejected: RejectedCandidate[];
  notes: string[];
  /** Fraction of the take kept as cash for gas/HSS. */
  reserve: number;
  llmUsed: boolean;
  /** Weights as proposed (before normalization). */
  proposed: Record<string, number>;
  quoteCalls: number;
}

export type PlanBasketResult = BasketPlan & { diagnostics: PlanDiagnostics };

/** Leg whose evaluation passed every check at the nominal size. */
interface EvaluatedCandidate {
  cand: CandidateSpec;
  build: LegBuild;
  exitRoute: ExitRoute;
  policyNote?: string;
}

const WeightsOutput = (ids: [string, ...string[]]) =>
  z.object({
    legs: z.array(z.object({ id: z.enum(ids), weight: z.number().min(0).max(1), rationale: z.string().max(300).default("") })).min(1),
    summary: z.string().max(400).default(""),
  });

function isSchemaError(error: unknown): boolean {
  return error instanceof Error && error.name === "LlmSchemaError";
}

async function policyCheck(ctx: PlanCtx, cand: CandidateSpec, build: LegBuild, usd: number): Promise<{ outcome: "allow" | "deny" | "needs_approval"; reasons: string[] }> {
  if (!ctx.policy) return { outcome: "allow", reasons: [] };
  const decision = await ctx.policy.evaluate(
    "postNormalize",
    PolicyContextSchema.parse({
      network: ctx.network,
      phase: "plan",
      takeId: ctx.takeId,
      toolName: `${build.venue}.${cand.action}`,
      venue: build.venue,
      action: cand.action,
      params: toJson({ instrument: cand.instrument, asset: cand.asset, exposureAsset: cand.exposureAsset }),
      assets: [cand.asset],
      usdValue: usd,
      slippageBps: ctx.profile.caps.maxSlippageBps,
      leverage: build.leverage,
      profile: ctx.profile,
      actor: "agent",
    }),
  );
  return { outcome: decision.outcome, reasons: decision.reasons.map((r) => `${r.rule}: ${r.message}`) };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 240) : String(error);
}

/** Thesis -> legs (with exit routes) and a DAG Plan of steps (6.3). Weights are normalized deterministically. */
/**
 * Errors that reject one leg instead of failing the whole plan: planning errors, venue errors, a reverting quote (no pool, paused) and a
 * rate-limited read (the public mainnet mirror node throttles /contracts/call, which the SaucerSwap V2 quoter needs because Hashio
 * blacklists the mainnet QuoterV2). Anything else (bugs, the model) still propagates.
 */
export function isLegRejection(error: unknown): boolean {
  return error instanceof PlanningError || (error instanceof Error && /^(VenueError|NoRouteError|VenueUnavailableError|VenueRevertError|VenueRateLimitedError)$/.test(error.name));
}

export async function planBasket(input: PlanBasketInput & PlanBasketExtras, deps: PlannerDeps): Promise<PlanBasketResult> {
  const parsed = PlanBasketInputSchema.parse(input);
  const clock = deps.clock ?? systemClock;
  if (deps.catalog.network !== parsed.network) throw new PlanningError(`catalog is for ${deps.catalog.network}, plan is for ${parsed.network}`);
  const fundingAsset = input.fundingAsset ?? "USDC";
  const adapters = deps.venues.filter((a) => a.networks.includes(parsed.network) && venueAvailable(parsed.network, a.id));
  const ctx: PlanCtx = {
    network: parsed.network,
    takeId: parsed.takeId,
    catalog: deps.catalog,
    adapters,
    profile: parsed.profile,
    riskDial: parsed.riskDial,
    amountUsd: parsed.amountUsd,
    snapshot: parsed.snapshot,
    clock,
    policy: deps.policy,
    fundingAsset,
    ...(deps.stocks?.failureMode ? { stockFailureMode: deps.stocks.failureMode } : {}),
    quoteCalls: 0,
  };
  assetOf(ctx, fundingAsset);
  const notes: string[] = [];
  if (!deps.policy) notes.push("no PolicyEngine supplied: policy compatibility was not checked");

  // --- reserve for gas and HSS scheduling ------------------------------------------------------------------------------------------------
  let hbarUsd: number | undefined;
  try {
    hbarUsd = await priceUsd(ctx, "HBAR");
  } catch {
    notes.push("HBAR price unavailable: default 5% reserve");
  }
  const caps = parsed.profile.caps;
  const reserve = reserveFraction(caps.reserveHbar, hbarUsd, parsed.amountUsd);
  const nominalWeight = Math.min(caps.maxLegWeight, Math.max(0, 1 - reserve));
  const nominalUsd = parsed.amountUsd * nominalWeight;

  // --- 1. candidates ---------------------------------------------------------------------------------------------------------------------
  const { candidates, rejected } = enumerateCandidates({
    exposures: parsed.thesis.exposures,
    riskDial: parsed.riskDial,
    profile: parsed.profile,
    catalog: deps.catalog,
    adapters,
    network: parsed.network,
    fundingAsset,
    allowStocks: Boolean(deps.stocks?.enabled && input.stocksEligible),
  });

  // --- 2. per-leg checks at the largest size a leg can take ------------------------------------------------------------------------------
  const evaluated: EvaluatedCandidate[] = [];
  for (const cand of candidates) {
    try {
      const build = await buildLeg(ctx, cand, nominalUsd, `eval-${cand.id.replace(/[^A-Za-z0-9]/g, "_")}`);
      if (build.violations.length > 0) {
        rejected.push({ id: cand.id, reason: build.violations.join("; ") });
        continue;
      }
      if (build.maxImpactBps > caps.maxPriceImpactBps) {
        rejected.push({ id: cand.id, reason: `price impact ${build.maxImpactBps.toFixed(1)} bps exceeds the cap of ${caps.maxPriceImpactBps} bps at $${nominalUsd.toFixed(2)}` });
        continue;
      }
      if (build.leverage > parsed.profile.maxLeverage + 1e-9) {
        rejected.push({ id: cand.id, reason: `leverage ${build.leverage} exceeds the profile limit ${parsed.profile.maxLeverage}` });
        continue;
      }
      const policy = await policyCheck(ctx, cand, build, Math.min(nominalUsd, caps.perTxUsd, caps.perTakeUsd));
      if (policy.outcome === "deny") {
        rejected.push({ id: cand.id, reason: `policy denied: ${policy.reasons.join("; ") || "no reason given"}` });
        continue;
      }
      const adapter = adapterOf(ctx, build.venue);
      if (!adapter) {
        rejected.push({ id: cand.id, reason: `no adapter for ${build.venue}` });
        continue;
      }
      let exitRoute: ExitRoute;
      try {
        exitRoute = await adapter.exitRoute({ asset: cand.asset, action: cand.action, venue: build.venue }, parsed.network);
      } catch (error) {
        rejected.push({ id: cand.id, reason: `no exit route: ${describeError(error)}` });
        continue;
      }
      evaluated.push({ cand, build, exitRoute, ...(policy.outcome === "needs_approval" ? { policyNote: policy.reasons.join("; ") } : {}) });
    } catch (error) {
      if (isLegRejection(error)) {
        rejected.push({ id: cand.id, reason: describeError(error) });
        continue;
      }
      throw error;
    }
  }
  if (evaluated.length === 0) throw new PlanningError(`no leg passed the checks for this thesis: ${rejected.map((r) => `${r.id}: ${r.reason}`).join(" | ") || "no candidates"}`, rejected);

  // --- 3. weights: LLM proposes, code normalizes -----------------------------------------------------------------------------------------
  const proposal = await proposeWeights(deps.llm, ctx, parsed.thesis.direction, parsed.thesis.exposures.map((e) => `${e.factor} (${e.sign > 0 ? "+" : "-"}) ${e.assets.join(",")}`), evaluated, reserve, notes);
  const venueOf = new Map(evaluated.map((e) => [e.cand.id, e.build.venue]));
  const inputs = evaluated.map((e) => ({ id: e.cand.id, venue: venueOf.get(e.cand.id)!, weight: proposal.weights[e.cand.id] ?? 0 }));
  const normalized = normalizeWeights(inputs, { maxLegWeight: caps.maxLegWeight, maxVenueWeight: caps.maxVenueWeight, reserve });
  const weightOf = new Map(evaluated.map((e, i) => [e.cand.id, normalized[i]!]));

  // Stock legs under the SODAX swap minimum are merged into a sibling expressing the same exposure, or dropped (their weight stays cash).
  if (evaluated.some((e) => assetOf(ctx, e.cand.asset).kind === "stock")) {
    const adjusted = applyStockMinimum(
      evaluated.map((e) => ({ id: e.cand.id, weight: weightOf.get(e.cand.id) ?? 0, stock: assetOf(ctx, e.cand.asset).kind === "stock", group: `${e.cand.factor}|${e.cand.exposureSign}` })),
      { amountUsd: parsed.amountUsd, minUsd: STOCK_QUOTE_MIN_USD, maxLegWeight: caps.maxLegWeight },
    );
    for (const [id, w] of Object.entries(adjusted.weights)) weightOf.set(id, w);
    for (const m of adjusted.merged) notes.push(`stock leg ${m.from} was below the $${STOCK_QUOTE_MIN_USD} swap minimum: merged into ${m.into}`);
    for (const d of adjusted.dropped) {
      notes.push(`stock leg ${d.id} dropped: ${d.reason}`);
      rejected.push({ id: d.id, reason: d.reason });
    }
  }

  // --- 4. bridge in (SODAX asyncIntent) --------------------------------------------------------------------------------------------------
  const chosen = evaluated.filter((e) => (weightOf.get(e.cand.id) ?? 0) > 0);
  if (chosen.length === 0) throw new PlanningError("the normalizer left no leg with a positive weight", rejected);
  const bridgeSteps: PlanStep[] = [];
  const entryDeps: string[] = [];
  if (input.bridgeIn) {
    const via = input.bridgeIn.via && input.bridgeIn.via !== "sodax" ? input.bridgeIn.via : undefined;
    const sodax = adapterOf(ctx, via ?? "sodax");
    if (!sodax || !sodax.actions.includes("bridgeIn")) throw new PlanningError(`bridge-in needs ${via ?? "SODAX"}, which is not available on ${parsed.network}${via ? " (or does not support bridge-in)" : ""}`);
    if (via) {
      if ((input.bridgeIn.symbol ?? "").toUpperCase() !== fundingAsset.toUpperCase()) {
        throw new PlanningError(`bridge-in via ${via} delivers ${input.bridgeIn.symbol ?? "its own token"}, but the take is funded in ${fundingAsset}; use SODAX (USDC) or fund the take in the bridged token`);
      }
      if (!input.bridgeIn.sender) throw new PlanningError(`bridge-in via ${via} needs bridgeIn.sender: the funding wallet address on ${input.bridgeIn.chain}`);
    } else if (fundingAsset !== "USDC") throw new PlanningError("bridge-in funds the take in USDC");
    const decimals = input.bridgeIn.decimals ?? 6;
    const totalUsd = chosen.reduce((s, e) => s + (weightOf.get(e.cand.id) ?? 0) * parsed.amountUsd, 0);
    const remoteUnits = BigInt(Math.floor(totalUsd * 10 ** decimals));
    const bridge = await quoteWith(ctx, sodax, {
      action: "bridgeIn",
      assetIn: via ? fundingAsset : "USDC",
      assetOut: via ? fundingAsset : "USDC",
      amountIn: remoteUnits.toString(),
      params: via
        ? { srcChain: input.bridgeIn.chain }
        : { srcChain: input.bridgeIn.chain, srcToken: input.bridgeIn.token, remoteDecimals: decimals, remoteSymbol: input.bridgeIn.symbol ?? "USDC" },
    });
    const step = makeStep(ctx, {
      name: "bridge-in",
      adapter: sodax,
      action: "bridgeIn",
      // LayerZero / CCIP / Axelar bridge-in is a transaction on the source chain, signed by the user's wallet there: an async intent, never an EVM step on Hedera.
      ...(via ? { kind: "asyncIntent" as const } : {}),
      params: toJson({ ...quoteParams(bridge), srcChain: input.bridgeIn.chain, srcToken: input.bridgeIn.token, ...(via && input.bridgeIn.sender ? { sender: input.bridgeIn.sender } : {}) }),
      preconditions: [
        { kind: "custom", description: `the funding wallet on ${input.bridgeIn.chain} holds ${remoteUnits} base units of the source token`, params: { chain: input.bridgeIn.chain, token: input.bridgeIn.token, amount: remoteUnits.toString() } },
      ],
      compensation: { action: "keepAsCash", description: "If a later step fails the bridged USDC stays in the vault as cash; bridge out is a separate async step.", params: {} },
      usdValue: totalUsd,
    });
    bridgeSteps.push(step);
    entryDeps.push(step.id);
  }

  // --- 5. final build at the normalized sizes, re-checked ---------------------------------------------------------------------------------
  const legs: Leg[] = [];
  const steps: PlanStep[] = [...bridgeSteps];
  for (const e of chosen) {
    const weight = weightOf.get(e.cand.id)!;
    const usd = weight * parsed.amountUsd;
    const legId = `leg-${e.cand.id.replace(/[^A-Za-z0-9]/g, "-")}`;
    try {
      const build = await buildLeg(ctx, e.cand, usd, legId, entryDeps);
      const minViolation = build.violations[0];
      if (minViolation) {
        rejected.push({ id: e.cand.id, reason: `dropped at final size: ${minViolation}` });
        continue;
      }
      if (build.maxImpactBps > caps.maxPriceImpactBps) {
        rejected.push({ id: e.cand.id, reason: `dropped at final size: price impact ${build.maxImpactBps.toFixed(1)} bps over the cap` });
        continue;
      }
      const policy = await policyCheck(ctx, e.cand, build, usd);
      if (policy.outcome === "deny") {
        rejected.push({ id: e.cand.id, reason: `policy denied at final size: ${policy.reasons.join("; ")}` });
        continue;
      }
      const legSteps = [...build.steps];
      if (policy.outcome === "needs_approval" && legSteps[0]) {
        const approval: Precondition = { kind: "policyApproved", description: `owner approval required by policy: ${policy.reasons.join("; ")}`, params: { leg: legId, usd: Number(usd.toFixed(2)) } };
        legSteps[0] = { ...legSteps[0], preconditions: [approval, ...legSteps[0].preconditions] };
      }
      const rationale = sanitizeUntrusted(proposal.rationale[e.cand.id] ?? "", 300);
      legs.push({
        id: legId,
        venue: build.venue,
        action: e.cand.action,
        asset: e.cand.asset,
        weight,
        amountUsd: Number(usd.toFixed(6)),
        reason: rationale ? `${e.cand.reason} ${rationale}` : e.cand.reason,
        gainsIfRight: e.cand.gainsIfRight,
        exitRoute: e.exitRoute,
        stepIds: legSteps.map((s) => s.id),
        status: "planned",
      });
      steps.push(...legSteps);
    } catch (error) {
      if (isLegRejection(error)) {
        rejected.push({ id: e.cand.id, reason: `dropped at final size: ${describeError(error)}` });
        continue;
      }
      throw error;
    }
  }
  if (legs.length === 0) throw new PlanningError("every leg failed its checks at the final size", rejected);

  // --- 6. Polymarket legs (N12): event exposures at risk dial 2+ on mainnet ---------------------------------------------------------------
  // Weight 0: the order is funded from the Polymarket float, not from the take's notional. The step is an async intent that runs the
  // price-blind forecast -> edge -> Kelly -> policy pipeline when the plan executes (src/polymarket/adapter.ts) and never fails the plan.
  if (deps.polymarket?.enabled && parsed.network === "mainnet" && parsed.riskDial >= 2 && (parsed.thesis.events?.length ?? 0) > 0) {
    const poly = adapterOf(ctx, "polymarket");
    if (!poly) notes.push("Polymarket legs skipped: no Polymarket adapter on this network");
    else {
      const events = parsed.thesis.events!.slice(0, 2);
      const budget = Number((Math.min(deps.polymarket.budgetUsd, caps.perTakeUsd) / events.length).toFixed(2));
      const summary = sanitizeUntrusted(`${parsed.thesis.direction}: ${parsed.thesis.exposures.map((e) => e.factor).join(", ")}. ${parsed.thesis.assumptions.join(" ")}`, 600);
      for (const [i, ev] of events.entries()) {
        const legId = `leg-poly-${i + 1}`;
        const verdict = ctx.policy
          ? await ctx.policy.evaluate("postNormalize", PolicyContextSchema.parse({ network: ctx.network, phase: "plan", takeId: ctx.takeId, venue: "polymarket", action: "trade", params: {}, assets: ["USDC"], usdValue: 0, profile: ctx.profile, actor: "agent" }))
          : undefined;
        if (verdict?.outcome === "deny") {
          const why = verdict.reasons.map((r) => `${r.rule}: ${r.message}`).join("; ");
          rejected.push({ id: legId, reason: `policy denied: ${why}` });
          notes.push(`Polymarket leg for "${ev.question.slice(0, 80)}" skipped (${why})`);
          continue;
        }
        const step = makeStep(ctx, {
          legId,
          name: "order",
          adapter: poly,
          action: POLYMARKET_STEP_ACTION,
          params: toJson({ kind: "polymarket", question: ev.question, side: ev.side, budgetUsd: budget, thesisText: summary, quote: zeroQuote() }),
          compensation: compensation("none", "Nothing is held on Hedera: orders are cancelled and positions sold by the Polymarket module on exit."),
          usdValue: 0,
        });
        legs.push({
          id: legId,
          venue: "polymarket",
          action: POLYMARKET_STEP_ACTION,
          asset: "USDC",
          weight: 0,
          amountUsd: budget,
          reason: `Express the event "${ev.question.slice(0, 200)}" (${ev.side.toUpperCase()}) on Polymarket only where an independent forecast beats the price after fees.`,
          gainsIfRight: `Gains if the market resolves ${ev.side.toUpperCase()}; the order is sized by fractional Kelly and capped by the Polymarket budgets.`,
          exitRoute: await poly.exitRoute({ asset: "USDC", action: POLYMARKET_STEP_ACTION, venue: "polymarket" }, parsed.network),
          stepIds: [step.id],
          status: "planned",
        });
        steps.push(step);
      }
    }
  }

  // The bridge only needs to cover the legs that survived.
  const result = BasketPlanSchema.parse({
    plan: {
      version: 1,
      takeId: parsed.takeId,
      network: parsed.network,
      notionalUsd: parsed.amountUsd,
      steps,
      createdAt: new Date(clock.now()).toISOString(),
    },
    legs,
  });
  log.info("planned basket", { takeId: parsed.takeId, legs: legs.length, steps: steps.length, rejected: rejected.length });
  return {
    ...result,
    diagnostics: { rejected, notes, reserve, llmUsed: proposal.llmUsed, proposed: proposal.weights, quoteCalls: ctx.quoteCalls },
  };
}

// ---------------------------------------------------------------------------
// Weight proposal
// ---------------------------------------------------------------------------

interface Proposal {
  weights: Record<string, number>;
  rationale: Record<string, string>;
  llmUsed: boolean;
}

/** Fallback when the model cannot propose: one primary instrument per exposure asset (spot first), equal shares of the investable budget. */
export function heuristicWeights(evaluated: readonly { cand: CandidateSpec }[], reserve: number): Record<string, number> {
  const order = ["spot", "liquidStaking", "lendingYield", "lp", "shortBorrow", "leverage"];
  const primary = new Map<string, string>();
  for (const e of [...evaluated].sort((a, b) => order.indexOf(a.cand.instrument) - order.indexOf(b.cand.instrument) || a.cand.id.localeCompare(b.cand.id))) {
    const key = `${e.cand.exposureAsset}:${e.cand.exposureSign}`;
    if (!primary.has(key)) primary.set(key, e.cand.id);
  }
  const ids = [...primary.values()];
  const share = ids.length === 0 ? 0 : Math.max(0, 1 - reserve) / ids.length;
  return Object.fromEntries(ids.map((id) => [id, share]));
}

async function proposeWeights(
  llm: LlmClient,
  ctx: PlanCtx,
  direction: string,
  exposures: string[],
  evaluated: readonly EvaluatedCandidate[],
  reserve: number,
  notes: string[],
): Promise<Proposal> {
  const caps = ctx.profile.caps;
  const ids = evaluated.map((e) => e.cand.id) as [string, ...string[]];
  const lines = evaluated.map(
    (e) =>
      `- ${e.cand.id} | ${e.cand.instrument} | asset ${e.cand.asset} on ${e.build.venue} | price impact ${e.build.maxImpactBps.toFixed(1)} bps | sign check ${e.cand.signOk ? "ok" : "FAILED"} | exposure ${e.cand.exposureAsset}`,
  );
  const system = [
    "You allocate a DeFi take across candidate legs on Hedera. You only propose weights; code enforces the limits afterwards.",
    "- Weights are fractions of the take (0..1). Give 0 to legs you do not want. Spread across legs sensibly for the thesis; prefer lower price impact and simpler instruments when they express the thesis equally well.",
    `- Hard limits (code enforces them): each leg <= ${caps.maxLegWeight}, legs on one venue <= ${caps.maxVenueWeight}, total <= ${(1 - reserve).toFixed(4)} (the rest is a gas/HSS reserve).`,
    "- Use only the candidate ids listed. Give one short rationale per leg.",
  ].join("\n");
  const prompt = [
    `Thesis direction: ${direction}. Risk dial: ${ctx.riskDial}. Max leverage: ${ctx.profile.maxLeverage}x.`,
    `Exposures: ${exposures.join("; ")}`,
    "Candidates:",
    ...lines,
  ].join("\n");
  try {
    const out = await llm.generateObject({ schema: WeightsOutput(ids), schemaName: "BasketWeights", system, prompt, tier: "agent", maxRetries: 1, activity: "Weighing the legs" });
    const weights: Record<string, number> = {};
    const rationale: Record<string, string> = {};
    for (const leg of out.legs) {
      weights[leg.id] = (weights[leg.id] ?? 0) + leg.weight;
      if (leg.rationale) rationale[leg.id] = leg.rationale;
    }
    if (Object.values(weights).some((w) => w > 0)) return { weights, rationale, llmUsed: true };
    notes.push("model proposed no positive weight: heuristic weights used");
  } catch (error) {
    if (!isSchemaError(error)) throw error;
    notes.push(`model weights invalid after retry: heuristic weights used (${describeError(error).slice(0, 120)})`);
  }
  return { weights: heuristicWeights(evaluated, reserve), rationale: {}, llmUsed: false };
}


