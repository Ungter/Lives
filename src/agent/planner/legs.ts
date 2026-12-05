// Leg builders: for one candidate instrument at a USD size, quote every venue call and emit the DAG of plan steps with preconditions
// (association, approvals, balances), compensations, simulation flags and idempotency keys. Used twice: at the nominal size to evaluate
// a candidate, and at the final normalized size to build the plan.
import { findAsset, venueMinimumUsd } from "../../catalog/index.js";
import type { PlanStep, Precondition, Quote, VenueId } from "../../shared/schemas.js";
import { DEFAULT_STOCK_FAILURE_MODE, type StockFailureMode } from "../../stocks/constants.js";
import { MAX_BORROW_LTV, lendingVenue, type CandidateSpec } from "./instruments.js";
import {
  PlanningError,
  adapterOf,
  approvalPrecondition,
  assetOf,
  associationPrecondition,
  balancePrecondition,
  bestSwap,
  compensation,
  makeStep,
  quoteParams,
  quoteWith,
  spenderFor,
  toJson,
  usdToUnits,
  type PlanCtx,
  type QuoteResult,
} from "./context.js";

/** Compensation of a stock leg's step (N2): "reroute" unwinds back to USDC (take rejected when everything unwinds), "cash" keeps it (take partial). */
export function stockCompensation(mode: StockFailureMode | undefined, asset: string): PlanStep["compensation"] {
  return (mode ?? DEFAULT_STOCK_FAILURE_MODE) === "cash"
    ? compensation("keepAsCash", `If the stock leg fails, keep the settled ${asset} as cash in the vault (the take is recorded as partial).`, { asset })
    : compensation("rerouteToUsdc", `If the stock leg fails, re-route the settled ${asset} back to USDC through the committed exit route.`, { asset });
}

export interface LegBuild {
  venue: VenueId;
  steps: PlanStep[];
  quotes: Quote[];
  /** Worst price impact over the quoted steps. */
  maxImpactBps: number;
  /** Leverage factor of the leg (1 = unlevered). */
  leverage: number;
  /** Venue-minimum violations (empty when every step is above its venue's minimum size). */
  violations: string[];
}

interface Builder {
  ctx: PlanCtx;
  legId: string;
  steps: PlanStep[];
  quotes: Quote[];
  violations: string[];
  /** Step IDs the first step of the leg must wait for (e.g. the bridge-in). */
  entryDeps: string[];
}

function track(b: Builder, r: QuoteResult, assetOut: string, usd: number): void {
  b.quotes.push(r.quote);
  const kind = assetOf(b.ctx, assetOut).kind;
  const min = venueMinimumUsd(r.adapter.id, kind);
  if (usd + 1e-9 < min) b.violations.push(`${r.adapter.id} ${r.quote.action} of ${assetOut} is $${usd.toFixed(2)}, below the venue minimum $${min}`);
}

function deps(b: Builder, ...prev: Array<string | undefined>): string[] {
  const own = prev.filter((p): p is string => p !== undefined);
  return own.length > 0 ? own : [...b.entryDeps];
}

/** USDC/asset swap step from `from` to `to` for `usd`, or undefined when they are the same asset. */
async function swap(
  b: Builder,
  name: string,
  from: string,
  to: string,
  usd: number,
  venues: readonly VenueId[],
  dependsOn: string[],
  amountIn?: bigint,
  comp?: PlanStep["compensation"],
): Promise<{ step: PlanStep; result: QuoteResult; out: bigint } | undefined> {
  if (from === to) return undefined;
  const { ctx } = b;
  const units = amountIn ?? (await usdToUnits(ctx, from, usd));
  const result = await bestSwap(ctx, from, to, units, venues);
  track(b, result, to, usd);
  const spender = spenderFor(ctx, result.adapter.id, result.quote);
  const step = makeStep(ctx, {
    legId: b.legId,
    name,
    adapter: result.adapter,
    action: "swap",
    params: toJson({ ...quoteParams(result), assetIn: from, assetOut: to, amountIn: units.toString(), minAmountOut: result.quote.minAmountOut }),
    dependsOn,
    preconditions: [balancePrecondition(from, units), approvalPrecondition(ctx, from, spender, units), associationPrecondition(ctx, to)],
    compensation:
      comp ??
      (assetOf(ctx, to).kind === "stock"
        ? stockCompensation(ctx.stockFailureMode, to)
        : compensation("rerouteToUsdc", `If a later step fails, swap the acquired ${to} back to USDC through the committed exit route.`, { asset: to })),
    usdValue: usd,
  });
  b.steps.push(step);
  const out = BigInt(result.quote.minAmountOut);
  return { step, result, out };
}

function lenderOf(b: Builder) {
  const venue = lendingVenue(b.ctx.adapters, b.ctx.network);
  const adapter = venue ? adapterOf(b.ctx, venue) : undefined;
  if (!venue || !adapter) throw new PlanningError("no lending venue is available");
  return adapter;
}

async function lendStep(b: Builder, name: string, action: "supply" | "borrow", assetId: string, units: bigint, usd: number, dependsOn: string[], note: string): Promise<PlanStep> {
  const adapter = lenderOf(b);
  if (!adapter.actions.includes(action)) throw new PlanningError(`${adapter.id} cannot ${action}`);
  const result = await quoteWith(b.ctx, adapter, { action, assetIn: assetId, assetOut: assetId, amountIn: units.toString() });
  track(b, result, assetId, usd);
  const supply = action === "supply";
  const step = makeStep(b.ctx, {
    legId: b.legId,
    name,
    adapter,
    action,
    params: toJson({ ...quoteParams(result), asset: assetId, amount: units.toString(), note }),
    dependsOn,
    preconditions: supply ? [balancePrecondition(assetId, units), approvalPrecondition(b.ctx, assetId, spenderFor(b.ctx, adapter.id, result.quote), units)] : [],
    compensation: supply
      ? compensation("unwind", `Withdraw the supplied ${assetId} from ${adapter.id} and return it to cash.`, { asset: assetId })
      : compensation("unwind", `Repay the borrowed ${assetId} on ${adapter.id} before releasing the collateral.`, { asset: assetId }),
    usdValue: usd,
  });
  b.steps.push(step);
  return step;
}

export async function buildLeg(ctx: PlanCtx, cand: CandidateSpec, usd: number, legId: string, entryDeps: string[] = []): Promise<LegBuild> {
  const b: Builder = { ctx, legId, steps: [], quotes: [], violations: [], entryDeps };
  const funding = ctx.fundingAsset;
  let venue: VenueId = cand.venues[0] ?? "hedera_core";
  let leverage = 1;

  switch (cand.instrument) {
    case "spot": {
      // A stock leg funded in anything but USDC is staged through USDC (the solver quotes stocks against USDC). If the stock swap then fails,
      // the staged USDC is re-routed (stays USDC, the leg is compensated) or kept as cash (the take goes partial), per STOCK_FAILURE_MODE.
      const stage =
        assetOf(ctx, cand.asset).kind === "stock" && funding !== "USDC"
          ? await swap(b, "fund-usdc", funding, "USDC", usd, ["saucerswap_v2", "saucerswap_v1"], deps(b), undefined, stockCompensation(ctx.stockFailureMode, "USDC"))
          : undefined;
      const s = stage
        ? await swap(b, "swap", "USDC", cand.asset, usd, cand.venues, deps(b, stage.step.id), stage.out)
        : await swap(b, "swap", funding, cand.asset, usd, cand.venues, deps(b));
      if (!s) throw new PlanningError(`${cand.asset} is the funding asset: nothing to buy`);
      venue = s.result.adapter.id;
      break;
    }

    case "liquidStaking": {
      const stader = adapterOf(ctx, "stader");
      if (!stader) throw new PlanningError("Stader is not available");
      const toHbar = await swap(b, "swap", funding, "HBAR", usd, ["saucerswap_v2", "saucerswap_v1", "sodax"], deps(b));
      const hbarUnits = toHbar ? toHbar.out : await usdToUnits(ctx, "HBAR", usd);
      const q = await quoteWith(ctx, stader, { action: "stake", assetIn: "HBAR", assetOut: "HBARX", amountIn: hbarUnits.toString() });
      track(b, q, "HBARX", usd);
      b.steps.push(
        makeStep(ctx, {
          legId,
          name: "stake",
          adapter: stader,
          action: "stake",
          params: toJson({ ...quoteParams(q), assetIn: "HBAR", assetOut: "HBARX", amountIn: hbarUnits.toString(), amountInFromStep: toHbar?.step.id ?? null }),
          dependsOn: deps(b, toHbar?.step.id),
          preconditions: [balancePrecondition("HBAR", hbarUnits), associationPrecondition(ctx, "HBARX")],
          compensation: compensation("unwind", "Unstake the HBARX (about one day of unbonding) and return the HBAR to cash.", { asset: "HBARX" }),
          usdValue: usd,
        }),
      );
      venue = "stader";
      break;
    }

    case "lp": {
      const v2 = adapterOf(ctx, "saucerswap_v2");
      if (!v2) throw new PlanningError("SaucerSwap V2 is not available");
      const half = usd / 2;
      const buyX = await swap(b, "swap", funding, cand.asset, half, ["saucerswap_v2", "saucerswap_v1"], deps(b));
      const xUnits = buyX ? buyX.out : await usdToUnits(ctx, cand.asset, half);
      const lp = await quoteWith(ctx, v2, { action: "addLiquidity", assetIn: cand.asset, assetOut: "USDC", amountIn: xUnits.toString() });
      track(b, lp, "USDC", half);
      const usdcUnits = BigInt(lp.quote.amountOut);
      // The USDC side: already cash when USDC funds the take, else bought from the funding asset.
      const buyUsdc = await swap(b, "swap-usdc", funding, "USDC", half, ["saucerswap_v2", "saucerswap_v1"], deps(b), undefined);
      const spender = spenderFor(ctx, "saucerswap_v2", lp.quote);
      const lpNft = typeof lp.quote.details?.lpNftTokenId === "string" ? lp.quote.details.lpNftTokenId : undefined;
      const nftPrecondition: Precondition | undefined = lpNft
        ? { kind: "associated", description: `the vault account is associated with the SaucerSwap V2 LP NFT token (${lpNft})`, params: { asset: "LP-NFT", token: lpNft } }
        : undefined;
      b.steps.push(
        makeStep(ctx, {
          legId,
          name: "addLiquidity",
          adapter: v2,
          action: "addLiquidity",
          params: toJson({ ...quoteParams(lp), assetIn: cand.asset, assetOut: "USDC", amountIn: xUnits.toString(), amountInFromStep: buyX?.step.id ?? null }),
          dependsOn: deps(b, buyX?.step.id, buyUsdc?.step.id),
          preconditions: [
            balancePrecondition("USDC", usdcUnits),
            approvalPrecondition(ctx, cand.asset, spender, xUnits),
            approvalPrecondition(ctx, "USDC", spender, usdcUnits),
            nftPrecondition,
          ],
          compensation: compensation("unwind", `Remove the ${cand.asset}/USDC position and swap the proceeds back to USDC.`, { asset: cand.asset }),
          usdValue: usd,
        }),
      );
      venue = "saucerswap_v2";
      break;
    }

    case "lendingYield": {
      const buy = await swap(b, "swap", funding, cand.asset, usd, ["saucerswap_v2", "saucerswap_v1", "sodax"], deps(b));
      const units = buy ? buy.out : await usdToUnits(ctx, cand.asset, usd);
      const step = await lendStep(b, "supply", "supply", cand.asset, units, usd, deps(b, buy?.step.id), `supply ${cand.asset} for lending yield`);
      venue = step.venue;
      break;
    }

    case "shortBorrow": {
      // Collateral in USDC, borrow the asset up to the LTV/leverage bound, sell it for USDC.
      const fraction = Math.min(ctx.profile.maxLeverage, MAX_BORROW_LTV);
      const shortUsd = usd * fraction;
      const toUsdc = await swap(b, "swap-collateral", funding, "USDC", usd, ["saucerswap_v2", "saucerswap_v1", "sodax"], deps(b));
      const collateralUnits = toUsdc ? toUsdc.out : await usdToUnits(ctx, "USDC", usd);
      const supply = await lendStep(b, "supply", "supply", "USDC", collateralUnits, usd, deps(b, toUsdc?.step.id), "USDC collateral for the short");
      const borrowUnits = await usdToUnits(ctx, cand.asset, shortUsd);
      const borrow = await lendStep(b, "borrow", "borrow", cand.asset, borrowUnits, shortUsd, [supply.id], `borrow ${cand.asset} to sell`);
      await swap(b, "sell", cand.asset, "USDC", shortUsd, ["saucerswap_v2", "saucerswap_v1", "sodax"], [borrow.id], borrowUnits);
      venue = borrow.venue;
      leverage = fraction;
      break;
    }

    case "leverage": {
      // One loop: buy and supply the asset, borrow USDC against it, buy more, supply again. Leverage = 1 + borrowed share, within maxLeverage.
      const extra = Math.min(ctx.profile.maxLeverage - 1, MAX_BORROW_LTV);
      const borrowUsd = usd * extra;
      const buy = await swap(b, "swap", funding, cand.asset, usd, ["saucerswap_v2", "saucerswap_v1", "sodax"], deps(b));
      const baseUnits = buy ? buy.out : await usdToUnits(ctx, cand.asset, usd);
      const supply1 = await lendStep(b, "supply", "supply", cand.asset, baseUnits, usd, deps(b, buy?.step.id), `collateral ${cand.asset}`);
      const borrowUnits = await usdToUnits(ctx, "USDC", borrowUsd);
      const borrow = await lendStep(b, "borrow", "borrow", "USDC", borrowUnits, borrowUsd, [supply1.id], "borrow USDC to loop");
      const loop = await swap(b, "swap-loop", "USDC", cand.asset, borrowUsd, ["saucerswap_v2", "saucerswap_v1", "sodax"], [borrow.id], borrowUnits);
      if (!loop) throw new PlanningError("leverage loop needs a USDC -> asset swap");
      await lendStep(b, "supply-loop", "supply", cand.asset, loop.out, borrowUsd, [loop.step.id], `re-supply the looped ${cand.asset}`);
      venue = supply1.venue;
      leverage = 1 + extra;
      break;
    }
  }

  // sanity: every asset referenced exists
  for (const q of b.quotes) if (!findAsset(ctx.catalog, q.assetIn)) throw new PlanningError(`quote references ${q.assetIn} outside the catalog`);
  return {
    venue,
    steps: b.steps,
    quotes: b.quotes,
    maxImpactBps: b.quotes.reduce((m, q) => Math.max(m, q.priceImpactBps), 0),
    leverage,
    violations: b.violations,
  };
}
