// Read-only tools: catalog search, quotes, prices, liquidity depth and simulation. No tool here can send a transaction.
import { BaseQueryTool } from "@hashgraph/hedera-agent-kit";
import { z } from "zod";
import {
  AmountSchema,
  AssetIdSchema,
  PricePairSchema,
  VenueIdSchema,
  type CatalogAsset,
  type Quote,
  type VenueId,
} from "../shared/schemas.js";
import { isBridgeAdapter } from "../venues/bridges/index.js";
import { ToolInputError, TOOL_NAMES, type ToolOutput } from "./common.js";
import type { ToolDeps } from "./types.js";

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Query tools have no secondary (send) step: the core result is the tool result. */
abstract class ReadOnlyTool extends BaseQueryTool {
  override async shouldSecondaryAction(): Promise<boolean> {
    return false;
  }
}

/** Small keyword matcher used when no `searchCatalog` (lane A) is injected. */
export function searchAssets(assets: readonly CatalogAsset[], query: string, limit: number): CatalogAsset[] {
  const terms = query.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (terms.length === 0) return [];
  return assets
    .map((a) => {
      const hay = [a.id, a.symbol, a.name, ...a.tags].join(" ").toLowerCase();
      const score = terms.reduce((s, t) => s + (a.id.toLowerCase() === t || a.symbol.toLowerCase() === t ? 3 : hay.includes(t) ? 1 : 0), 0);
      return { a, score };
    })
    .filter((x) => x.score > 0)
    .sort((x, y) => y.score - x.score || x.a.id.localeCompare(y.a.id))
    .slice(0, limit)
    .map((x) => x.a);
}

export class CatalogSearchTool extends ReadOnlyTool {
  method = TOOL_NAMES.catalogSearch;
  name = "Catalog search";
  description = "Search the fixed asset catalog by keyword. Only catalog assets can ever be traded.";
  parameters = z.object({ query: z.string().min(1).max(100), limit: z.number().int().min(1).max(20).optional() });
  constructor(private readonly deps: ToolDeps) {
    super();
  }
  async normalizeParams(params: { query: string; limit?: number }) {
    return z.object({ query: z.string().min(1), limit: z.number().int().min(1).max(20).default(8) }).parse(params);
  }
  async coreAction(n: { query: string; limit: number }): Promise<ToolOutput> {
    const found = this.deps.searchCatalog
      ? this.deps.searchCatalog(n.query, n.limit)
      : searchAssets(this.deps.catalog?.assets ?? [], n.query, n.limit);
    const assets = found.map((a) => ({ id: a.id, symbol: a.symbol, name: a.name, kind: a.kind, decimals: a.decimals, minRiskDial: a.minRiskDial }));
    return { raw: { assets }, humanMessage: assets.length ? assets.map((a) => `${a.id} (${a.name})`).join(", ") : "No catalog asset matches." };
  }
}

const QuoteParams = z.object({
  venue: VenueIdSchema.optional(),
  action: z.string().min(1).max(32).default("swap"),
  assetIn: AssetIdSchema,
  assetOut: AssetIdSchema.optional(),
  amountIn: AmountSchema,
  slippageBps: z.number().int().min(0).max(10_000).optional(),
});
type QuoteInput = z.infer<typeof QuoteParams>;

async function quoteAll(deps: ToolDeps, input: QuoteInput): Promise<{ quotes: Quote[]; errors: string[] }> {
  const adapters = deps.venues.filter(
    (v) => v.networks.includes(deps.network) && v.actions.includes(input.action) && (!input.venue || v.id === input.venue),
  );
  if (adapters.length === 0) throw new ToolInputError(`no venue offers ${input.action} on ${deps.network}`);
  const settled = await Promise.allSettled(
    adapters.map((a) =>
      a.quote({
        network: deps.network,
        action: input.action,
        assetIn: input.assetIn,
        assetOut: input.assetOut,
        amountIn: input.amountIn,
        slippageBps: input.slippageBps ?? deps.defaultSlippageBps ?? 50,
      }),
    ),
  );
  const quotes: Quote[] = [];
  const errors: string[] = [];
  settled.forEach((r, i) => (r.status === "fulfilled" ? quotes.push(r.value) : errors.push(`${adapters[i]!.id}: ${msg(r.reason)}`)));
  quotes.sort((a, b) => (BigInt(b.amountOut) > BigInt(a.amountOut) ? 1 : BigInt(b.amountOut) < BigInt(a.amountOut) ? -1 : 0));
  return { quotes, errors };
}

export class GetQuoteTool extends ReadOnlyTool {
  method = TOOL_NAMES.getQuote;
  name = "Get quote";
  description = "Quote an action (swap, stake, ...) on every venue that offers it on this network, best first. Read-only.";
  parameters = QuoteParams;
  constructor(private readonly deps: ToolDeps) {
    super();
  }
  async normalizeParams(params: QuoteInput) {
    return QuoteParams.parse(params);
  }
  async coreAction(n: QuoteInput): Promise<ToolOutput> {
    const { quotes, errors } = await quoteAll(this.deps, n);
    return {
      raw: { quotes, errors },
      humanMessage: quotes.length
        ? quotes.map((q) => `${q.venue}: ${q.amountIn} ${q.assetIn} -> ${q.amountOut} ${q.assetOut ?? ""} (impact ${q.priceImpactBps} bps)`).join("; ")
        : `No quote available: ${errors.join("; ")}`,
    };
  }
}

export class GetPriceTool extends ReadOnlyTool {
  method = TOOL_NAMES.getPrice;
  name = "Get price";
  description = "Latest oracle (Pyth) price for a pair such as HBAR/USD. Read-only.";
  parameters = z.object({ pair: PricePairSchema });
  constructor(private readonly deps: ToolDeps) {
    super();
  }
  async normalizeParams(params: { pair: string }) {
    return z.object({ pair: PricePairSchema }).parse(params);
  }
  async coreAction(n: { pair: string }): Promise<ToolOutput> {
    if (!this.deps.prices) throw new ToolInputError("no price source configured");
    const tick = await this.deps.prices.latest(n.pair);
    return { raw: { ...tick }, humanMessage: `${tick.pair}: ${tick.price} (source ${tick.source}, published ${tick.publishTime})` };
  }
}

const LiquidityParams = z.object({
  venue: VenueIdSchema.optional(),
  assetIn: AssetIdSchema,
  assetOut: AssetIdSchema,
  amountIn: AmountSchema,
});

export class GetLiquidityTool extends ReadOnlyTool {
  method = TOOL_NAMES.getLiquidity;
  name = "Get liquidity depth";
  description = "Price impact of a swap at 1x, 10x and 100x of amountIn on each venue: how deep the pool is. Read-only.";
  parameters = LiquidityParams;
  constructor(private readonly deps: ToolDeps) {
    super();
  }
  async normalizeParams(params: z.infer<typeof LiquidityParams>) {
    return LiquidityParams.parse(params);
  }
  async coreAction(n: z.infer<typeof LiquidityParams>): Promise<ToolOutput> {
    const depth: { venue: VenueId; multiple: number; amountIn: string; priceImpactBps: number }[] = [];
    const errors: string[] = [];
    for (const multiple of [1, 10, 100]) {
      const amountIn = (BigInt(n.amountIn) * BigInt(multiple)).toString();
      try {
        const { quotes, errors: e } = await quoteAll(this.deps, { ...n, action: "swap", amountIn });
        for (const q of quotes) depth.push({ venue: q.venue, multiple, amountIn, priceImpactBps: q.priceImpactBps });
        errors.push(...e);
      } catch (err) {
        errors.push(msg(err));
      }
    }
    return { raw: { depth, errors }, humanMessage: depth.map((d) => `${d.venue} x${d.multiple}: ${d.priceImpactBps} bps`).join("; ") || `No liquidity data: ${errors.join("; ")}` };
  }
}

const SimulateParams = QuoteParams;

export class SimulateTxTool extends ReadOnlyTool {
  method = TOOL_NAMES.simulateTx;
  name = "Simulate action";
  description =
    "Build the transaction for an action and simulate it through the mirror node (estimate, no state change). The sender must hold HBAR (HIP-1217). Read-only.";
  parameters = SimulateParams;
  constructor(private readonly deps: ToolDeps) {
    super();
  }
  async normalizeParams(params: z.infer<typeof SimulateParams>) {
    return SimulateParams.parse(params);
  }
  async coreAction(n: z.infer<typeof SimulateParams>): Promise<ToolOutput> {
    const { mirror, venues, network, account } = this.deps;
    if (!mirror) throw new ToolInputError("no mirror node client configured");
    const candidates = venues.filter((v) => v.networks.includes(network) && v.actions.includes(n.action) && v.executionKind === "evm" && (!n.venue || v.id === n.venue));
    const adapter = candidates[0];
    if (!adapter) throw new ToolInputError(`no EVM venue offers ${n.action} on ${network}`);
    const quote = await adapter.quote({ network, action: n.action, assetIn: n.assetIn, assetOut: n.assetOut, amountIn: n.amountIn, slippageBps: n.slippageBps ?? this.deps.defaultSlippageBps ?? 50 });
    const tx = await adapter.buildTx({ network, action: n.action, account: account as `0x${string}`, quote });
    const sim = await mirror.callContract({ from: account, to: tx.target, data: tx.calldata, value: BigInt(tx.value), estimate: true });
    return sim.ok
      ? { raw: { ok: true, venue: adapter.id, gasEstimate: sim.gasEstimate?.toString() ?? null, quote }, humanMessage: `Simulation ok on ${adapter.id}: about ${sim.gasEstimate?.toString() ?? "?"} gas.` }
      : { raw: { ok: false, venue: adapter.id, error: sim.error, detail: sim.detail ?? null }, humanMessage: `Simulation failed on ${adapter.id}: ${sim.error}${sim.detail ? ` (${sim.detail})` : ""}` };
  }
}

const BridgeStatusParams = z.object({
  protocol: z.enum(["layerzero", "ccip", "axelar"]),
  txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional().describe("source transaction hash of the bridge send"),
  messageId: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional().describe("CCIP message id or LayerZero guid"),
});

/** Status of a LayerZero / CCIP / Axelar message through the bridge's public API (N10). Read-only; indexing may lag the send by a few minutes. */
export class BridgeStatusTool extends ReadOnlyTool {
  method = TOOL_NAMES.bridgeStatus;
  name = "Bridge status";
  description = "Delivery status of a LayerZero, CCIP or Axelar bridge message by source transaction hash or message id. Read-only.";
  parameters = BridgeStatusParams;
  constructor(private readonly deps: ToolDeps) {
    super();
  }
  async normalizeParams(params: z.infer<typeof BridgeStatusParams>) {
    const p = BridgeStatusParams.parse(params);
    if (!p.txHash && !p.messageId) throw new ToolInputError("pass txHash or messageId");
    return p;
  }
  async coreAction(n: z.infer<typeof BridgeStatusParams>): Promise<ToolOutput> {
    const adapter = this.deps.venues.find((v) => v.id === n.protocol && isBridgeAdapter(v));
    if (!adapter || !isBridgeAdapter(adapter)) throw new ToolInputError(`${n.protocol} is not available on ${this.deps.network}`);
    const status = await adapter.track({ ...(n.txHash ? { txHash: n.txHash } : {}), ...(n.messageId ? { messageId: n.messageId } : {}) }, this.deps.network);
    return { raw: { ...status }, humanMessage: `${status.protocol}: ${status.state} (${status.stage})${status.detail ? ` - ${status.detail}` : ""}${status.url ? ` ${status.url}` : ""}` };
  }
}
