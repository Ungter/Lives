// Polymarket tools (N12, mainnet): search and order listing are read-only; moving and cancelling a resting order are monitor-phase actions.
// Placing orders is NOT a model tool: the plan's Polymarket step runs the whole price-blind forecast -> edge -> size -> policy pipeline in code
// (src/polymarket), so the model can never choose a price, a size or a market that was not returned by the search.
import { BaseQueryTool, BaseTransactionTool, isReturnBytesMode, type Context } from "@hashgraph/hedera-agent-kit";
import { z } from "zod";
import { TOOL_NAMES, ToolInputError, type ToolOutput } from "./common.js";
import type { ToolDeps } from "./types.js";

/** What the tools need from src/polymarket (bound to the acting user by the services layer). */
export interface PolymarketToolPort {
  /** Filtered markets for a query; no prices. */
  search(query: string): Promise<{ id: string; question: string; resolutionSource: string; endDate?: string; liquidityUsd: number }[]>;
  orders(takeId?: string): Promise<{ id: string; takeId?: string; marketId: string; question: string; outcome: string; side: string; price: number; size: number; filled: number; status: string; dryRun: boolean }[]>;
  moveOrder(orderId: string, price: number, reason: string): Promise<{ status: string; reason: string; orderId?: string }>;
  cancelOrder(orderId: string, reason: string): Promise<{ status: string }>;
}

const ORDER_ID = z.string().regex(/^po_[0-9a-f]{20}$/, "expected an order id from polymarket_orders_tool");

function need(deps: ToolDeps): PolymarketToolPort {
  if (!deps.polymarket) throw new ToolInputError("Polymarket is not configured");
  return deps.polymarket;
}

export class PolymarketSearchTool extends BaseQueryTool {
  method = TOOL_NAMES.polymarketSearch;
  name = "Polymarket search";
  description = "Find Polymarket markets that match an event question. Returns market ids with question, resolution source, end date and liquidity (no prices).";
  parameters = z.object({ query: z.string().min(3).max(200) });
  constructor(private readonly deps: ToolDeps) {
    super();
  }
  async normalizeParams(params: z.infer<typeof this.parameters>) {
    return this.parameters.parse(params);
  }
  async coreAction(n: { query: string }): Promise<ToolOutput> {
    const markets = await need(this.deps).search(n.query);
    return { raw: { markets }, humanMessage: markets.length ? markets.map((m) => `${m.id}: ${m.question}`).join("; ") : "No market passed the filters." };
  }
  override async shouldSecondaryAction(): Promise<boolean> {
    return false;
  }
}

export class PolymarketOrdersTool extends BaseQueryTool {
  method = TOOL_NAMES.polymarketOrders;
  name = "Polymarket orders";
  description = "List the open Polymarket orders of a take.";
  parameters = z.object({ takeId: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional() });
  constructor(private readonly deps: ToolDeps) {
    super();
  }
  async normalizeParams(params: z.infer<typeof this.parameters>) {
    const p = this.parameters.parse(params);
    return { takeId: p.takeId ?? this.deps.getTakeId?.() };
  }
  async coreAction(n: { takeId?: string }): Promise<ToolOutput> {
    const orders = await need(this.deps).orders(n.takeId);
    return { raw: { orders }, humanMessage: orders.length ? orders.map((o) => `${o.id}: ${o.side} ${o.outcome} ${o.size - o.filled} @ ${o.price} (${o.status})`).join("; ") : "No open Polymarket orders." };
  }
  override async shouldSecondaryAction(): Promise<boolean> {
    return false;
  }
}

const MoveParams = z.object({ orderId: ORDER_ID, price: z.number().gt(0).lt(1), reason: z.string().min(3).max(200) });

export class PolymarketMoveOrderTool extends BaseTransactionTool {
  method = TOOL_NAMES.polymarketMoveOrder;
  name = "Polymarket move order";
  description = "Move a resting limit order to a new price (cancel and replace). The policy re-checks the edge, budgets and float; dry-run unless live trading is enabled.";
  parameters = MoveParams;
  constructor(private readonly deps: ToolDeps) {
    super();
  }
  async normalizeParams(params: z.infer<typeof MoveParams>) {
    return { ...MoveParams.parse(params), venue: "polymarket", action: "move" };
  }
  async coreAction(n: z.infer<typeof MoveParams>): Promise<ToolOutput & { move: z.infer<typeof MoveParams> }> {
    need(this.deps);
    return { raw: { orderId: n.orderId, price: n.price }, humanMessage: `Moving ${n.orderId} to ${n.price}.`, move: { orderId: n.orderId, price: n.price, reason: n.reason } };
  }
  override async shouldSecondaryAction(_core: unknown, context: Context): Promise<boolean> {
    return !isReturnBytesMode(context.mode);
  }
  override async secondaryAction(core: unknown): Promise<ToolOutput> {
    const { move } = core as { move: z.infer<typeof MoveParams> };
    const res = await need(this.deps).moveOrder(move.orderId, move.price, move.reason);
    const ok = res.status === "placed" || res.status === "dry_run";
    return { raw: { status: ok ? "SUCCESS" : "ERROR", dryRun: res.status === "dry_run", result: res.status, ...(res.orderId ? { orderId: res.orderId } : {}), spendRecorded: true }, humanMessage: `Move ${move.orderId}: ${res.status} (${res.reason}).` };
  }
}

const CancelParams = z.object({ orderId: ORDER_ID, reason: z.string().min(3).max(200) });

export class PolymarketCancelOrderTool extends BaseTransactionTool {
  method = TOOL_NAMES.polymarketCancelOrder;
  name = "Polymarket cancel order";
  description = "Cancel a resting limit order. Risk-reducing: always allowed while the order is open.";
  parameters = CancelParams;
  constructor(private readonly deps: ToolDeps) {
    super();
  }
  async normalizeParams(params: z.infer<typeof CancelParams>) {
    return { ...CancelParams.parse(params), venue: "polymarket", action: "cancel", exit: true };
  }
  async coreAction(n: z.infer<typeof CancelParams>): Promise<ToolOutput & { cancel: z.infer<typeof CancelParams> }> {
    need(this.deps);
    return { raw: { orderId: n.orderId }, humanMessage: `Cancelling ${n.orderId}.`, cancel: { orderId: n.orderId, reason: n.reason } };
  }
  override async shouldSecondaryAction(_core: unknown, context: Context): Promise<boolean> {
    return !isReturnBytesMode(context.mode);
  }
  override async secondaryAction(core: unknown): Promise<ToolOutput> {
    const { cancel } = core as { cancel: z.infer<typeof CancelParams> };
    const res = await need(this.deps).cancelOrder(cancel.orderId, cancel.reason);
    return { raw: { status: res.status === "cancelled" ? "SUCCESS" : "ERROR", result: res.status, spendRecorded: true }, humanMessage: `Cancel ${cancel.orderId}: ${res.status}.` };
  }
}
