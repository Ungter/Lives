// Planning context: USD <-> base-unit conversion, best-venue swap quoting and step/precondition builders shared by the leg builders.
import { findAsset } from "../../catalog/index.js";
import { hederaIdToEvmAddress } from "../../lib/rpc.js";
import type { Clock, PolicyEngine, VenueAdapter } from "../../shared/ports.js";
import { activityStep } from "../activity.js";
import { idempotencyKey } from "../../shared/ids.js";
import {
  PlanStepSchema,
  type Catalog,
  type CatalogAsset,
  type JsonObject,
  type MarketSnapshot,
  type Network,
  type PlanStep,
  type Precondition,
  type Profile,
  type Quote,
  type QuoteRequest,
  type RiskDial,
  type VenueId,
} from "../../shared/schemas.js";
import type { StockFailureMode } from "../../stocks/constants.js";
import { SAUCERSWAP_DEPLOYMENTS } from "../../venues/saucerswap/addresses.js";
import { STADER_MAINNET } from "../../venues/stader/abi.js";

export class PlanningError extends Error {
  readonly rejected: Array<{ id: string; reason: string }>;
  constructor(message: string, rejected: Array<{ id: string; reason: string }> = []) {
    super(message);
    this.name = "PlanningError";
    this.rejected = rejected;
  }
}

export interface PlanCtx {
  network: Network;
  takeId: string;
  catalog: Catalog;
  adapters: readonly VenueAdapter[];
  profile: Profile;
  riskDial: RiskDial;
  amountUsd: number;
  snapshot: MarketSnapshot | undefined;
  clock: Clock;
  policy: PolicyEngine | undefined;
  fundingAsset: string;
  /** What a failing stock leg does with funds that already settled (N2). Default "reroute". */
  stockFailureMode?: StockFailureMode;
  /** Round-trip price probes and quotes made so far (for tests and diagnostics). */
  quoteCalls: number;
}

export const toJson = (value: unknown): JsonObject => JSON.parse(JSON.stringify(value, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))) as JsonObject;

export function adapterOf(ctx: PlanCtx, id: VenueId): VenueAdapter | undefined {
  return ctx.adapters.find((a) => a.id === id);
}

export function assetOf(ctx: PlanCtx, id: string): CatalogAsset {
  const asset = findAsset(ctx.catalog, id);
  if (!asset) throw new PlanningError(`asset ${id} is not in the ${ctx.network} catalog`);
  return asset;
}

// ---------------------------------------------------------------------------
// Prices and amounts
// ---------------------------------------------------------------------------

const priceCache = new WeakMap<PlanCtx, Map<string, number>>();

/** USD price of one whole unit of an asset: snapshot (WHBAR uses HBAR/USD) -> stablecoin 1 -> a probe swap into USDC. */
export async function priceUsd(ctx: PlanCtx, assetId: string): Promise<number> {
  let cache = priceCache.get(ctx);
  if (!cache) {
    cache = new Map();
    priceCache.set(ctx, cache);
  }
  const hit = cache.get(assetId);
  if (hit !== undefined) return hit;
  const asset = assetOf(ctx, assetId);
  const base = assetId === "WHBAR" ? "HBAR" : assetId;
  let price = ctx.snapshot?.prices[`${base}/USD`]?.price;
  if (price === undefined && asset.kind === "stable") price = 1;
  if (price === undefined) {
    // Probe: quote one whole unit into USDC on the first venue that can.
    const one = 10n ** BigInt(asset.decimals);
    const usdc = assetOf(ctx, "USDC");
    // Tokenized stocks are only quotable on SODAX (an asyncIntent venue): its solver quote is the mark-to-market fallback when no equity feed is in the snapshot.
    const swapVenues = ctx.adapters.filter((a) => a.actions.includes("swap") && (a.executionKind === "evm" || (asset.kind === "stock" && a.id === "sodax")));
    for (const adapter of swapVenues) {
      try {
        ctx.quoteCalls++;
        const q = await adapter.quote({ network: ctx.network, action: "swap", assetIn: assetId, assetOut: "USDC", amountIn: one.toString() });
        price = Number(q.amountOut) / 10 ** usdc.decimals;
        break;
      } catch {
        // try the next venue
      }
    }
  }
  if (price === undefined || !(price > 0)) throw new PlanningError(`no USD price for ${assetId}: no snapshot price and no venue could quote it`);
  cache.set(assetId, price);
  return price;
}

export async function usdToUnits(ctx: PlanCtx, assetId: string, usd: number): Promise<bigint> {
  const asset = assetOf(ctx, assetId);
  const price = await priceUsd(ctx, assetId);
  const units = Math.floor((usd / price) * 10 ** asset.decimals);
  return BigInt(Math.max(0, units));
}

export async function unitsToUsd(ctx: PlanCtx, assetId: string, units: bigint): Promise<number> {
  const asset = assetOf(ctx, assetId);
  return (Number(units) / 10 ** asset.decimals) * (await priceUsd(ctx, assetId));
}

// ---------------------------------------------------------------------------
// Quoting
// ---------------------------------------------------------------------------

export interface QuoteResult {
  adapter: VenueAdapter;
  request: QuoteRequest;
  quote: Quote;
}

export async function quoteWith(ctx: PlanCtx, adapter: VenueAdapter, request: Omit<QuoteRequest, "network" | "slippageBps"> & { slippageBps?: number }): Promise<QuoteResult> {
  const full: QuoteRequest = { network: ctx.network, slippageBps: ctx.profile.caps.maxSlippageBps, ...request };
  ctx.quoteCalls++;
  const step = activityStep({ kind: "tool", title: `Quoting ${full.action} ${full.assetIn ?? ""}${full.assetOut ? ` -> ${full.assetOut}` : ""} on ${adapter.id}`, tool: { name: "quote", input: JSON.stringify({ venue: adapter.id, action: full.action, assetIn: full.assetIn, assetOut: full.assetOut, amountIn: full.amountIn }) } });
  try {
    const quote = await adapter.quote(full);
    step.done({ summary: `${adapter.id}: route ${quote.route.join(" -> ")}, price impact ${quote.priceImpactBps.toFixed(1)} bps` });
    return { adapter, request: full, quote };
  } catch (err) {
    step.fail(err);
    throw err;
  }
}

/** Best swap quote across the allowed venues (highest minAmountOut); a preferred venue wins when within 0.5% of the best. */
export async function bestSwap(ctx: PlanCtx, from: string, to: string, amountIn: bigint, venues: readonly VenueId[]): Promise<QuoteResult> {
  const results: QuoteResult[] = [];
  const errors: string[] = [];
  for (const id of venues) {
    const adapter = adapterOf(ctx, id);
    if (!adapter || !adapter.actions.includes("swap")) continue;
    try {
      results.push(await quoteWith(ctx, adapter, { action: "swap", assetIn: from, assetOut: to, amountIn: amountIn.toString() }));
    } catch (error) {
      errors.push(`${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (results.length === 0) throw new PlanningError(`no venue can swap ${from} -> ${to}: ${errors.join("; ") || "no adapter"}`);
  results.sort((a, b) => (BigInt(b.quote.minAmountOut) > BigInt(a.quote.minAmountOut) ? 1 : BigInt(b.quote.minAmountOut) < BigInt(a.quote.minAmountOut) ? -1 : a.adapter.id.localeCompare(b.adapter.id)));
  const best = results[0]!;
  const preferred = ctx.profile.preferredVenues;
  if (preferred.length > 0) {
    const bestOut = BigInt(best.quote.minAmountOut);
    const near = results.find((r) => preferred.includes(r.adapter.id) && BigInt(r.quote.minAmountOut) * 1000n >= bestOut * 995n);
    if (near) return near;
  }
  return best;
}

// ---------------------------------------------------------------------------
// Steps and preconditions
// ---------------------------------------------------------------------------

export function stepKindOf(adapter: VenueAdapter): "evm" | "asyncIntent" {
  return adapter.executionKind === "asyncIntent" ? "asyncIntent" : "evm";
}

export function associationPrecondition(ctx: PlanCtx, assetId: string): Precondition | undefined {
  const asset = assetOf(ctx, assetId);
  const token = asset.tokenIds[ctx.network];
  if (!token || asset.kind === "native") return undefined;
  return { kind: "associated", description: `the vault account is associated with ${assetId} (${token})`, params: { asset: assetId, token } };
}

export function approvalPrecondition(ctx: PlanCtx, assetId: string, spender: string | undefined, amount: bigint): Precondition | undefined {
  const asset = assetOf(ctx, assetId);
  const token = asset.tokenIds[ctx.network];
  if (!token || asset.kind === "native" || !spender) return undefined;
  return { kind: "approved", description: `${assetId} allowance of at least ${amount} for ${spender}`, params: { asset: assetId, token, spender, amount: amount.toString() } };
}

export function balancePrecondition(assetId: string, amount: bigint): Precondition {
  return { kind: "balanceAtLeast", description: `the vault holds at least ${amount} base units of ${assetId}`, params: { asset: assetId, amount: amount.toString() } };
}

/** Spender (contract that pulls tokens) for a quote, from the adapter's own details or the deployment tables. */
export function spenderFor(ctx: PlanCtx, venue: VenueId, quote: Quote): string | undefined {
  const d = quote.details ?? {};
  for (const key of ["spender", "router", "stakingContract"]) {
    const v = d[key];
    if (typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v)) return v;
  }
  switch (venue) {
    case "saucerswap_v1":
      return hederaIdToEvmAddress(SAUCERSWAP_DEPLOYMENTS[ctx.network].v1RouterId);
    case "saucerswap_v2":
      return hederaIdToEvmAddress(SAUCERSWAP_DEPLOYMENTS[ctx.network].v2RouterId);
    case "stader":
      return hederaIdToEvmAddress(STADER_MAINNET.stakingContractId);
    default:
      return undefined;
  }
}

export interface StepInit {
  /** Undefined for plan-level steps (bridge in). */
  legId?: string;
  name: string;
  adapter: VenueAdapter;
  action: string;
  params: JsonObject;
  dependsOn?: string[];
  preconditions?: Array<Precondition | undefined>;
  compensation: PlanStep["compensation"];
  usdValue?: number;
  /** Overrides the adapter's execution kind (bridge-in through LayerZero / CCIP / Axelar is an async intent on an EVM-kind adapter). */
  kind?: "evm" | "asyncIntent";
}

export function makeStep(ctx: PlanCtx, init: StepInit): PlanStep {
  const id = init.legId ? `${init.legId}.${init.name}` : init.name;
  const kind = init.kind ?? stepKindOf(init.adapter);
  return PlanStepSchema.parse({
    id,
    kind,
    venue: init.adapter.id,
    action: init.action,
    params: init.params,
    dependsOn: init.dependsOn ?? [],
    preconditions: (init.preconditions ?? []).filter((p): p is Precondition => p !== undefined),
    compensation: init.compensation,
    // EVM steps must be simulated before sending (6.4); async intents are validated by the venue.
    requiresSimulation: kind === "evm",
    idempotencyKey: idempotencyKey(ctx.takeId, id),
    ...(init.legId ? { legId: init.legId } : {}),
    ...(init.usdValue !== undefined ? { usdValue: Number(init.usdValue.toFixed(6)) } : {}),
  });
}

export function compensation(action: PlanStep["compensation"]["action"], description: string, params: JsonObject = {}): PlanStep["compensation"] {
  return { action, description, params };
}

export function quoteParams(r: QuoteResult): JsonObject {
  return toJson({ request: r.request, quote: r.quote });
}

