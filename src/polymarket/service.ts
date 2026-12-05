// Polymarket service (N12, PROPOSAL 6.19): market search -> price-blind forecast -> edge -> fractional-Kelly size -> policy -> limit order,
// then the order lifecycle (stream fills, moves, cancels on new evidence, exits, redemption). Dry-run unless `cfg.live`
// (LIVE_TX=1 AND POLYMARKET_ENABLED=1 AND a Session Key): a dry run records orders and settles on paper, it never contacts the CLOB for trading.
import { createLogger, type Logger } from "../lib/log.js";
import { sha256Hex } from "../lib/hash.js";
import { systemClock } from "../lib/clock.js";
import type { Clock, HcsPublisher, PolicyEngine } from "../shared/ports.js";
import type { HcsEnvelope } from "../shared/schemas.js";
import { roundToTick } from "./clob.js";
import { MAX_KELLY_K, evaluateEdge, feePerShare, sizeOrder } from "./edge.js";
import { polyCancelEnvelope, polyFillEnvelope, polyOrderEnvelope, polyRedeemEnvelope } from "./envelopes.js";
import type { EligibilityGate } from "./eligibility.js";
import type { FloatManager } from "./float.js";
import { applyFilters, type GammaClient, type MarketFilters, type RejectedMarket } from "./gamma.js";
import { createLlmMatchReviewer, forecastProbability, matchMarket, type Forecast } from "./forecast.js";
import { buildRedeemCall, readResolution, type RedeemPort } from "./redeem.js";
import type { StreamEvent } from "./stream.js";
import {
  bestAsk,
  bestBid,
  type ClobPort,
  type MatchReviewer,
  type PolyBook,
  type PolyFillRow,
  type PolyMarket,
  type PolyOrderRow,
  type PolyOutcome,
  type PolyPositionRow,
  type PolyStore,
} from "./types.js";
import type { LlmClient } from "../shared/ports.js";

export interface PolymarketConfig {
  /** POLYMARKET_ENABLED. */
  enabled: boolean;
  /** LIVE_TX && enabled && a trader exists: orders are really sent. */
  live: boolean;
  filters: Omit<MarketFilters, "now">;
  minEdge: number;
  kellyK: number;
  feeRate: number;
  takeBudgetUsd: number;
  dailyBudgetUsd: number;
  floatCeilingUsd: number;
  /** "at" places at the best ask / bid; "inside" one tick better (rests as a maker). */
  placement?: "at" | "inside";
  /** Trade only the side the thesis names (default true). */
  alignWithThesis?: boolean;
}

export interface PolymarketDeps {
  cfg: PolymarketConfig;
  store: PolyStore;
  gamma: GammaClient;
  clob: ClobPort;
  llm: LlmClient;
  reviewer?: MatchReviewer;
  policy: PolicyEngine;
  hcs?: HcsPublisher;
  eligibility: EligibilityGate;
  float: FloatManager;
  redeemPort?: RedeemPort;
  /** Address of the Session Key (recorded on orders; never the key). */
  sessionKeyAddress?: string;
  clock?: Clock;
  logger?: Logger;
}

export interface DiscoverResult {
  market?: PolyMarket;
  /** The market outcome that expresses the thesis side. */
  thesisOutcome?: PolyOutcome;
  candidates: number;
  rejected: RejectedMarket[];
  reason: string;
  reviewReasons?: string[];
}

export interface PolyEvaluation {
  decision: "trade" | "skip";
  reason: string;
  market?: PolyMarket;
  outcome?: PolyOutcome;
  tokenId?: string;
  /** Limit price, rounded to the tick. */
  price?: number;
  shares?: number;
  usd?: number;
  /** Forecast probability of YES and of the traded outcome. */
  pYes?: number;
  pSide?: number;
  edge?: number;
  fraction?: number;
  forecast?: Forecast;
  ask?: number;
  bid?: number;
}

export interface TradeOutcome {
  status: "placed" | "dry_run" | "denied" | "needs_approval" | "rejected" | "skipped";
  reason: string;
  order?: PolyOrderRow;
  evaluation: PolyEvaluation;
  policy?: string[];
}

export interface EventInput {
  takeId: string;
  event: { question: string; side: PolyOutcome };
  thesisText: string;
  evidence?: readonly string[];
  /** Overrides the budget remaining for this take (the planner's leg budget). */
  budgetUsd?: number;
  /** Stable key: the same key never places a second order. */
  key?: string;
}

export interface PolymarketService {
  search(query: string): Promise<{ kept: PolyMarket[]; rejected: RejectedMarket[]; total: number }>;
  discover(input: { event: EventInput["event"]; thesisText: string }): Promise<DiscoverResult>;
  evaluate(input: EventInput): Promise<PolyEvaluation>;
  trade(input: EventInput, evaluation?: PolyEvaluation): Promise<TradeOutcome>;
  applyStreamEvent(event: StreamEvent): Promise<void>;
  cancelOrder(orderId: string, reason: string): Promise<PolyOrderRow | undefined>;
  moveOrder(orderId: string, price: number, reason: string): Promise<TradeOutcome>;
  /** New evidence: re-forecast every open order and position of the take; cancel, move or sell as the edge says. */
  reviewTake(takeId: string, input?: { evidence?: readonly string[]; thesisText?: string }): Promise<{ cancelled: string[]; moved: string[]; sold: string[]; kept: string[] }>;
  /** Cancel every open order and sell every position (close-only). */
  exitTake(takeId: string, reason: string): Promise<{ cancelled: string[]; sold: string[] }>;
  onConviction(info: { takeId: string; conviction: number; tauExit: number }): Promise<void>;
  redeemResolved(takeId?: string): Promise<{ redeemed: string[]; pending: string[] }>;
  /** Paper fill of a dry-run order (tests and the CLI). */
  paperFill(orderId: string, size?: number): Promise<PolyOrderRow | undefined>;
  openOrders(takeId?: string): Promise<PolyOrderRow[]>;
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message.slice(0, 240) : String(e).slice(0, 240));
const r6 = (x: number): number => Math.round(x * 1e6) / 1e6;
const flip = (o: PolyOutcome): PolyOutcome => (o === "yes" ? "no" : "yes");
const OPEN: readonly PolyOrderRow["status"][] = ["open", "partial", "dry_run"];

export function createPolymarketService(deps: PolymarketDeps): PolymarketService {
  const { cfg, store } = deps;
  const clock = deps.clock ?? systemClock;
  const log = deps.logger ?? createLogger("polymarket");
  const reviewer = deps.reviewer ?? createLlmMatchReviewer(deps.llm);
  const live = cfg.live;
  const trader = deps.clob.trader;

  async function publish(envelope: HcsEnvelope): Promise<void> {
    if (!deps.hcs) return;
    try {
      await deps.hcs.publish(envelope);
    } catch (err) {
      log.warn("envelope publish failed", { type: envelope.type, err: errMsg(err) });
    }
  }

  const mine = (o: PolyOrderRow): boolean => o.dryRun === !live;

  /** USD committed by buy orders: unfilled part at the order price plus what filled. Cancelled orders keep only their fills. */
  async function committed(filter: { takeId?: string; sinceMs?: number }): Promise<{ open: number; spent: number }> {
    const rows = (await store.listOrders({ ...(filter.takeId !== undefined ? { takeId: filter.takeId } : {}), ...(filter.sinceMs !== undefined ? { sinceMs: filter.sinceMs } : {}) })).filter((o) => o.side === "buy" && mine(o));
    let open = 0;
    let spent = 0;
    for (const o of rows) {
      spent += o.price * o.filled;
      if (OPEN.includes(o.status)) open += o.price * Math.max(0, o.size - o.filled);
    }
    return { open, spent };
  }

  async function floatNow(excludeOrder?: PolyOrderRow): Promise<{ settled: number; reserved: number; spendable: number }> {
    const settled = await store.settledUsd(!live);
    const all = await committed({});
    const release = excludeOrder && OPEN.includes(excludeOrder.status) && excludeOrder.side === "buy" ? excludeOrder.price * Math.max(0, excludeOrder.size - excludeOrder.filled) : 0;
    const reserved = Math.max(0, all.open - release);
    return { settled, reserved, spendable: Math.max(0, settled - reserved) };
  }

  // --- discovery ----------------------------------------------------------------------------------------------------------------------------

  async function search(query: string) {
    const all = await deps.gamma.search(query);
    const { kept, rejected } = applyFilters(all, { ...cfg.filters, now: clock.now() });
    return { kept, rejected, total: all.length };
  }

  async function discover(input: { event: EventInput["event"]; thesisText: string }): Promise<DiscoverResult> {
    const found = await search(input.event.question);
    const candidates = found.kept.slice(0, 8);
    if (candidates.length === 0) return { candidates: 0, rejected: found.rejected, reason: found.total === 0 ? "Gamma returned no markets" : "every market failed the filters" };
    const match = await matchMarket({ llm: deps.llm }, { event: input.event, thesisText: input.thesisText, candidates });
    if (!match.market) return { candidates: candidates.length, rejected: found.rejected, reason: `no market matches the event (${match.reason || "model chose none"})` };
    const review = await reviewer({ event: input.event, market: match.market, thesisText: input.thesisText });
    if (!review.approve) return { market: match.market, candidates: candidates.length, rejected: found.rejected, reason: `the Skeptic rejected the match: ${review.reasons.join("; ") || "no reason"}`, reviewReasons: review.reasons };
    const thesisOutcome = match.polarity === "same" ? input.event.side : flip(input.event.side);
    return { market: match.market, thesisOutcome, candidates: candidates.length, rejected: found.rejected, reason: "matched", reviewReasons: review.reasons };
  }

  // --- evaluation ---------------------------------------------------------------------------------------------------------------------------

  function placementPrice(side: "buy" | "sell", book: PolyBook): number | undefined {
    const ask = bestAsk(book);
    const bid = bestBid(book);
    const tick = book.tickSize;
    if (side === "buy") {
      if (ask === undefined) return undefined;
      const inside = cfg.placement === "inside" && (bid === undefined || ask - tick > bid) ? ask - tick : ask;
      return roundToTick(inside, tick, "buy");
    }
    if (bid === undefined) return undefined;
    const inside = cfg.placement === "inside" && (ask === undefined || bid + tick < ask) ? bid + tick : bid;
    return roundToTick(inside, tick, "sell");
  }

  async function evaluate(input: EventInput): Promise<PolyEvaluation> {
    const found = await discover({ event: input.event, thesisText: input.thesisText });
    if (!found.market || !found.thesisOutcome) return { decision: "skip", reason: found.reason, ...(found.market ? { market: found.market } : {}) };
    return evaluateMarket(found.market, found.thesisOutcome, input);
  }

  async function evaluateMarket(market: PolyMarket, thesisOutcome: PolyOutcome, input: Pick<EventInput, "takeId" | "event" | "evidence" | "budgetUsd">): Promise<PolyEvaluation> {
    // Independent forecast first: the model has not seen any price.
    const forecast = await forecastProbability({ llm: deps.llm }, { market, event: input.event, ...(input.evidence ? { evidence: input.evidence } : {}), now: clock.now() });
    const [yesBook, noBook] = await Promise.all([deps.clob.getBook(market.yesTokenId), deps.clob.getBook(market.noTokenId)]);
    const yesAsk = bestAsk(yesBook);
    const noAsk = bestAsk(noBook);
    const edge = evaluateEdge({ p: forecast.p, yesAsk, noAsk, minEdge: cfg.minEdge, feeRate: cfg.feeRate });
    const base = { market, forecast, pYes: forecast.p };
    let side = edge.best;
    if (cfg.alignWithThesis !== false && side && side.outcome !== thesisOutcome) {
      return { decision: "skip", reason: `the edge is on ${side.outcome.toUpperCase()}, against the thesis (${thesisOutcome.toUpperCase()}); not trading against the take`, ...base, outcome: side.outcome, edge: side.edge, pSide: side.p, ask: side.ask };
    }
    if (cfg.alignWithThesis !== false) side = side && side.outcome === thesisOutcome ? side : undefined;
    if (!side) {
      const watched = (thesisOutcome === "yes" ? edge.yes : edge.no) ?? edge.yes ?? edge.no;
      return { decision: "skip", reason: watched ? `edge ${watched.edge.toFixed(3)} is below the minimum ${cfg.minEdge} (forecast ${forecast.p.toFixed(2)})` : "no ask to trade against", ...base, ...(watched ? { outcome: watched.outcome, edge: watched.edge, pSide: watched.p, ask: watched.ask } : {}) };
    }
    const book = side.outcome === "yes" ? yesBook : noBook;
    const tokenId = side.outcome === "yes" ? market.yesTokenId : market.noTokenId;
    const price = placementPrice("buy", book);
    if (price === undefined) return { decision: "skip", reason: "no ask to place against", ...base, outcome: side.outcome };
    // Re-check the edge at the actual (rounded) limit price: it can only be at or below the ask.
    const effective = price + feePerShare(price, cfg.feeRate);
    const f = await floatNow();
    const takeSpent = await committed({ takeId: input.takeId });
    const daySpent = await committed({ sinceMs: clock.now() - 86_400_000 });
    const takeRemaining = Math.min(input.budgetUsd ?? cfg.takeBudgetUsd, cfg.takeBudgetUsd) - takeSpent.spent - takeSpent.open;
    const size = sizeOrder({
      p: side.p,
      price,
      feeRate: cfg.feeRate,
      minEdge: cfg.minEdge,
      k: Math.min(cfg.kellyK, MAX_KELLY_K),
      bankrollUsd: f.settled,
      floatUsd: f.spendable,
      takeRemainingUsd: takeRemaining,
      dayRemainingUsd: cfg.dailyBudgetUsd - daySpent.spent - daySpent.open,
      ceilingRemainingUsd: cfg.floatCeilingUsd - f.reserved,
      tickSize: book.tickSize,
      minShares: Math.max(market.minOrderSize, book.minOrderSize),
    });
    if (size.shares <= 0) {
      const why = size.reason === "no_budget" ? `no budget or settled float left (spendable $${f.spendable.toFixed(2)})` : size.reason === "below_minimum_size" ? "the Kelly size is below the market minimum order" : `edge ${(side.p - effective).toFixed(3)} at the limit price is below the minimum ${cfg.minEdge}`;
      return { decision: "skip", reason: why, ...base, outcome: side.outcome, tokenId, price, edge: size.edge, pSide: side.p, ask: side.ask, fraction: size.fraction };
    }
    return { decision: "trade", reason: "edge and size accepted", ...base, outcome: side.outcome, tokenId, price, shares: size.shares, usd: r6(size.usd), edge: r6(size.edge), pSide: side.p, fraction: size.fraction, ask: side.ask, ...(bestBid(book) !== undefined ? { bid: bestBid(book)! } : {}) };
  }

  // --- placing ------------------------------------------------------------------------------------------------------------------------------

  async function policyCheck(order: { takeId?: string; side: "buy" | "sell"; price: number; size: number; usd: number; edge?: number; marketId: string; tokenId: string; replacesUsd?: number; action?: string }, exclude?: PolyOrderRow): Promise<{ outcome: "allow" | "deny" | "needs_approval"; reasons: string[] }> {
    const f = await floatNow(exclude);
    const decision = await deps.policy.evaluate("postNormalize", {
      network: "mainnet",
      phase: "execute",
      ...(order.takeId ? { takeId: order.takeId } : {}),
      toolName: "polymarket_order",
      venue: "polymarket",
      action: order.action ?? order.side,
      actor: "agent",
      usdValue: order.usd,
      assets: ["USDC"],
      params: {
        kind: "polymarket",
        side: order.side,
        price: order.price,
        size: order.size,
        ...(order.edge !== undefined ? { edge: order.edge } : {}),
        kellyK: Math.min(cfg.kellyK, MAX_KELLY_K),
        floatUsd: r6(f.spendable),
        openExposureUsd: r6(f.reserved),
        replacesUsd: order.replacesUsd ?? 0,
        marketId: order.marketId,
        tokenId: order.tokenId,
      },
    });
    return { outcome: decision.outcome, reasons: decision.reasons.filter((r) => r.severity !== "info").map((r) => `${r.rule}: ${r.message}`) };
  }

  async function place(row: PolyOrderRow, market: Pick<PolyMarket, "tickSize" | "negRisk">, forecast?: Forecast, spendUsd?: number): Promise<PolyOrderRow> {
    if (!live) {
      await store.insertOrder(row);
      await publish(polyOrderEnvelope(row, forecastExtra(forecast), clock.now()));
      return row;
    }
    if (!trader) throw new Error("live trading needs a CLOB trader (POLYMARKET_SESSION_KEY and POLYMARKET_DEPOSIT_WALLET)");
    await store.insertOrder({ ...row, status: "open" });
    try {
      const placed = await trader.place({ tokenId: row.tokenId, conditionId: row.conditionId, side: row.side, price: row.price, size: row.size, tickSize: market.tickSize, negRisk: market.negRisk });
      if (placed.status === "rejected") {
        const failed = (await store.updateOrder(row.id, { status: "rejected", reason: placed.error ?? "rejected by the CLOB" }))!;
        await publish(polyOrderEnvelope(failed, forecastExtra(forecast), clock.now()));
        return failed;
      }
      // Fills arrive on the user stream (also for an immediate match); nothing is counted here.
      const stored = (await store.updateOrder(row.id, { clobOrderId: placed.orderId }))!;
      await publish(polyOrderEnvelope(stored, forecastExtra(forecast), clock.now()));
      const spend = r6(spendUsd ?? row.usd);
      if (row.side === "buy" && spend > 0) await deps.policy.recordSpend({ ...(row.takeId ? { takeId: row.takeId } : {}), usd: spend, asset: "poly.USDC", kind: "trade" });
      return stored;
    } catch (err) {
      const failed = (await store.updateOrder(row.id, { status: "rejected", reason: `send failed: ${errMsg(err)}` }))!;
      return failed;
    }
  }

  const forecastExtra = (f?: Forecast) => (f ? { forecast: { p: f.p, confidence: f.confidence, rationaleHash: `sha256:${sha256Hex(f.rationale)}` } } : {});

  function orderRow(input: { id: string; takeId?: string; market: PolyMarket; outcome: PolyOutcome; tokenId: string; side: "buy" | "sell"; price: number; size: number; forecastP?: number; edge?: number; replaces?: string; reason?: string }): PolyOrderRow {
    return {
      id: input.id,
      takeId: input.takeId,
      marketId: input.market.id,
      conditionId: input.market.conditionId,
      tokenId: input.tokenId,
      outcome: input.outcome,
      question: input.market.question.slice(0, 300),
      side: input.side,
      price: input.price,
      size: input.size,
      filled: 0,
      usd: r6(input.price * input.size),
      forecastP: input.forecastP,
      edge: input.edge,
      clobOrderId: undefined,
      sessionKey: deps.sessionKeyAddress,
      status: live ? "open" : "dry_run",
      dryRun: !live,
      replaces: input.replaces,
      reason: input.reason,
      negRisk: input.market.negRisk,
      createdAt: clock.now(),
    };
  }

  const orderId = (parts: (string | number | undefined)[]): string => `po_${sha256Hex(parts.map((p) => String(p ?? "")).join("|")).slice(0, 20)}`;

  async function trade(input: EventInput, given?: PolyEvaluation): Promise<TradeOutcome> {
    const evaluation = given ?? (await evaluate(input));
    if (evaluation.decision !== "trade" || !evaluation.market || !evaluation.tokenId || !evaluation.outcome || evaluation.price === undefined || evaluation.shares === undefined || evaluation.usd === undefined) {
      return { status: "skipped", reason: evaluation.reason, evaluation };
    }
    const id = orderId([input.takeId, evaluation.tokenId, "buy", evaluation.price, evaluation.shares, input.key ?? `${input.event.question}`]);
    const known = await store.getOrder(id);
    if (known) return { status: known.dryRun ? "dry_run" : "placed", reason: "an identical order already exists for this key", order: known, evaluation };
    const verdict = await policyCheck({ takeId: input.takeId, side: "buy", price: evaluation.price, size: evaluation.shares, usd: evaluation.usd, ...(evaluation.edge !== undefined ? { edge: evaluation.edge } : {}), marketId: evaluation.market.id, tokenId: evaluation.tokenId });
    if (verdict.outcome !== "allow") return { status: verdict.outcome === "deny" ? "denied" : "needs_approval", reason: verdict.reasons.join("; ") || verdict.outcome, evaluation, policy: verdict.reasons };
    const row = orderRow({ id, takeId: input.takeId, market: evaluation.market, outcome: evaluation.outcome, tokenId: evaluation.tokenId, side: "buy", price: evaluation.price, size: evaluation.shares, ...(evaluation.pSide !== undefined ? { forecastP: evaluation.pSide } : {}), ...(evaluation.edge !== undefined ? { edge: evaluation.edge } : {}) });
    const placed = await place(row, evaluation.market, evaluation.forecast);
    if (placed.status === "rejected") return { status: "rejected", reason: placed.reason ?? "rejected", order: placed, evaluation };
    return { status: live ? "placed" : "dry_run", reason: "order recorded", order: placed, evaluation };
  }

  // --- lifecycle ----------------------------------------------------------------------------------------------------------------------------

  async function cancelOrder(id: string, reason: string): Promise<PolyOrderRow | undefined> {
    const order = await store.getOrder(id);
    if (!order || !OPEN.includes(order.status)) return order;
    if (live && !order.dryRun && order.clobOrderId && trader) {
      try {
        await trader.cancel(order.clobOrderId);
      } catch (err) {
        log.warn("cancel failed", { id, err: errMsg(err) });
        return order;
      }
    }
    const cancelled = (await store.updateOrder(id, { status: "cancelled", reason }))!;
    await publish(polyCancelEnvelope(cancelled, reason, clock.now()));
    return cancelled;
  }

  async function marketOf(order: PolyOrderRow): Promise<PolyMarket | undefined> {
    const m = await deps.gamma.getMarket(order.marketId);
    return m ?? undefined;
  }

  async function moveOrder(id: string, price: number, reason: string): Promise<TradeOutcome> {
    const old = await store.getOrder(id);
    const evaluation: PolyEvaluation = { decision: "skip", reason: "move" };
    if (!old || !OPEN.includes(old.status)) return { status: "skipped", reason: "the order is not open", evaluation };
    const market = await marketOf(old);
    if (!market) return { status: "skipped", reason: "market not found", evaluation };
    const tick = market.tickSize;
    const newPrice = roundToTick(price, tick, old.side);
    if (!(newPrice > 0 && newPrice < 1) || Math.abs(newPrice - old.price) < tick / 2) return { status: "skipped", reason: "no price change", evaluation };
    const remaining = Math.max(0, old.size - old.filled);
    const verdict = await policyCheck(
      { ...(old.takeId ? { takeId: old.takeId } : {}), side: old.side, price: newPrice, size: remaining, usd: r6(newPrice * remaining), ...(old.edge !== undefined ? { edge: old.edge + (old.price - newPrice) } : {}), marketId: old.marketId, tokenId: old.tokenId, replacesUsd: old.side === "buy" ? r6(old.price * remaining) : 0 },
      old,
    );
    if (verdict.outcome !== "allow") return { status: verdict.outcome === "deny" ? "denied" : "needs_approval", reason: verdict.reasons.join("; "), evaluation, policy: verdict.reasons };
    const cancelled = await cancelOrder(id, `moved: ${reason}`);
    if (!cancelled || cancelled.status !== "cancelled") return { status: "skipped", reason: "could not cancel the old order", evaluation };
    await store.updateOrder(id, { status: "replaced" });
    const row = orderRow({ id: orderId([old.id, "move", newPrice, clock.now()]), ...(old.takeId ? { takeId: old.takeId } : {}), market, outcome: old.outcome, tokenId: old.tokenId, side: old.side, price: newPrice, size: remaining, ...(old.forecastP !== undefined ? { forecastP: old.forecastP } : {}), ...(old.edge !== undefined ? { edge: old.edge + (old.price - newPrice) } : {}), replaces: old.id, reason });
    const placed = await place(row, market, undefined, old.side === "buy" ? Math.max(0, row.usd - old.price * remaining) : 0);
    return { status: placed.status === "rejected" ? "rejected" : live ? "placed" : "dry_run", reason, order: placed, evaluation };
  }

  async function sellPosition(position: PolyPositionRow, reason: string): Promise<PolyOrderRow | undefined> {
    if (position.shares <= 0) return undefined;
    const book = await deps.clob.getBook(position.tokenId);
    const price = placementPrice("sell", book);
    if (price === undefined) {
      log.warn("no bid to sell into", { takeId: position.takeId, token: position.tokenId });
      return undefined;
    }
    const size = Math.floor(position.shares * 100) / 100;
    if (size <= 0) return undefined;
    const verdict = await policyCheck({ takeId: position.takeId, side: "sell", price, size, usd: r6(price * size), marketId: position.marketId, tokenId: position.tokenId });
    if (verdict.outcome === "deny") {
      log.warn("sell denied", { reasons: verdict.reasons });
      return undefined;
    }
    const market = (await deps.gamma.getMarket(position.marketId)) ?? ({ id: position.marketId, conditionId: position.conditionId, question: position.question, tickSize: book.tickSize, negRisk: position.negRisk } as PolyMarket);
    const row = orderRow({ id: orderId([position.takeId, position.tokenId, "sell", price, size, clock.now()]), takeId: position.takeId, market, outcome: position.outcome, tokenId: position.tokenId, side: "sell", price, size, reason });
    return place(row, { tickSize: book.tickSize, negRisk: position.negRisk });
  }

  async function exitTake(takeId: string, reason: string) {
    const cancelled: string[] = [];
    const sold: string[] = [];
    for (const o of await store.listOrders({ takeId, statuses: OPEN })) {
      if (!mine(o)) continue;
      const c = await cancelOrder(o.id, reason);
      if (c?.status === "cancelled") cancelled.push(o.id);
    }
    for (const p of await store.listPositions({ takeId, status: "open" })) {
      if (p.dryRun === live) continue;
      const s = await sellPosition(p, reason);
      if (s) sold.push(s.id);
    }
    return { cancelled, sold };
  }

  async function reviewTake(takeId: string, input: { evidence?: readonly string[]; thesisText?: string } = {}) {
    const result = { cancelled: [] as string[], moved: [] as string[], sold: [] as string[], kept: [] as string[] };
    const forecasts = new Map<string, { p: number; market: PolyMarket }>();
    const forecastOf = async (marketId: string, question: string): Promise<{ p: number; market: PolyMarket } | undefined> => {
      const hit = forecasts.get(marketId);
      if (hit) return hit;
      const market = await deps.gamma.getMarket(marketId);
      if (!market) return undefined;
      const f = await forecastProbability({ llm: deps.llm }, { market, event: { question, side: "yes" }, ...(input.evidence ? { evidence: input.evidence } : {}), now: clock.now() });
      const out = { p: f.p, market };
      forecasts.set(marketId, out);
      return out;
    };
    for (const o of await store.listOrders({ takeId, statuses: OPEN })) {
      if (!mine(o) || o.side !== "buy") continue;
      const f = await forecastOf(o.marketId, o.question);
      if (!f) continue;
      const pSide = o.outcome === "yes" ? f.p : 1 - f.p;
      const book = await deps.clob.getBook(o.tokenId);
      const ask = bestAsk(book);
      const edgeAtOrder = pSide - o.price - feePerShare(o.price, cfg.feeRate);
      if (edgeAtOrder < cfg.minEdge) {
        await cancelOrder(o.id, `new evidence: edge ${edgeAtOrder.toFixed(3)} fell below ${cfg.minEdge}`);
        result.cancelled.push(o.id);
        continue;
      }
      const target = placementPrice("buy", book);
      if (ask !== undefined && target !== undefined && Math.abs(target - o.price) >= book.tickSize / 2 && pSide - target - feePerShare(target, cfg.feeRate) >= cfg.minEdge) {
        const moved = await moveOrder(o.id, target, "new evidence: re-priced to the book");
        if (moved.order && (moved.status === "placed" || moved.status === "dry_run")) {
          result.moved.push(moved.order.id);
          continue;
        }
      }
      result.kept.push(o.id);
    }
    for (const p of await store.listPositions({ takeId, status: "open" })) {
      if (p.dryRun === live) continue;
      const f = await forecastOf(p.marketId, p.question);
      if (!f) continue;
      const pSide = p.outcome === "yes" ? f.p : 1 - f.p;
      const book = await deps.clob.getBook(p.tokenId);
      const bid = bestBid(book);
      // Sell when the market pays more than we think the position is worth (negative edge to keep holding).
      if (bid !== undefined && pSide - bid - feePerShare(bid, cfg.feeRate) < 0) {
        const s = await sellPosition(p, "edge turned negative");
        if (s) {
          result.sold.push(s.id);
          continue;
        }
      }
    }
    return result;
  }

  // --- fills --------------------------------------------------------------------------------------------------------------------------------

  async function applyFill(order: PolyOrderRow, fill: PolyFillRow): Promise<void> {
    const isNew = await store.insertFill(fill);
    if (!isNew) return;
    const applied = Math.max(0, Math.min(fill.size, order.size - order.filled));
    if (applied <= 0) return;
    const filled = r6(order.filled + applied);
    const status = filled >= order.size - 1e-9 ? "filled" : "partial";
    const updated = (await store.updateOrder(order.id, { filled, status }))!;
    const value = applied * fill.price;
    await store.addLedger({ key: `fill:${fill.id}`, kind: fill.side === "buy" ? "buy_fill" : "sell_fill", usd: fill.side === "buy" ? -value : value, dryRun: updated.dryRun, ref: order.id });
    if (updated.takeId) {
      const cur = await store.getPosition(updated.takeId, updated.tokenId);
      const base: PolyPositionRow = cur ?? { takeId: updated.takeId, tokenId: updated.tokenId, marketId: updated.marketId, conditionId: updated.conditionId, outcome: updated.outcome, question: updated.question, shares: 0, costUsd: 0, negRisk: updated.negRisk, dryRun: updated.dryRun, status: "open", payoutUsd: undefined };
      if (fill.side === "buy") await store.upsertPosition({ ...base, shares: r6(base.shares + applied), costUsd: r6(base.costUsd + value), status: "open" });
      else {
        const sold = Math.min(applied, base.shares);
        const costOut = base.shares > 0 ? (base.costUsd * sold) / base.shares : 0;
        const shares = r6(base.shares - sold);
        await store.upsertPosition({ ...base, shares, costUsd: r6(base.costUsd - costOut), status: shares <= 1e-9 ? "closed" : "open" });
      }
    }
    await publish(polyFillEnvelope(updated, { ...fill, size: applied }, clock.now()));
  }

  async function applyStreamEvent(ev: StreamEvent): Promise<void> {
    const order = await store.getOrderByClobId(ev.orderId);
    if (!order) return; // not one of ours
    if (ev.kind === "order") {
      if (ev.update === "cancellation" && OPEN.includes(order.status)) {
        const cancelled = (await store.updateOrder(order.id, { status: "cancelled", reason: "cancelled on the exchange" }))!;
        await publish(polyCancelEnvelope(cancelled, "cancelled on the exchange", clock.now()));
      }
      return;
    }
    if (ev.status === "failed" || ev.status === "retrying") {
      if (ev.status === "failed") log.warn("trade failed on the exchange", { order: order.id, trade: ev.tradeId });
      return;
    }
    await applyFill(order, { id: `${ev.tradeId}:${ev.orderId}`, orderId: order.id, takeId: order.takeId, tradeId: ev.tradeId, tokenId: ev.tokenId || order.tokenId, side: ev.side, size: ev.size, price: ev.price, status: ev.status, txHash: ev.txHash });
  }

  async function paperFill(id: string, size?: number): Promise<PolyOrderRow | undefined> {
    const order = await store.getOrder(id);
    if (!order || !order.dryRun || !OPEN.includes(order.status)) return order;
    const amount = Math.min(size ?? order.size - order.filled, order.size - order.filled);
    await applyFill(order, { id: `paper:${order.id}:${order.filled}`, orderId: order.id, takeId: order.takeId, tradeId: `paper:${order.id}:${order.filled}`, tokenId: order.tokenId, side: order.side, size: amount, price: order.price, status: "matched", txHash: undefined });
    return store.getOrder(id);
  }

  // --- redemption ---------------------------------------------------------------------------------------------------------------------------

  async function redeemResolved(takeId?: string) {
    const out = { redeemed: [] as string[], pending: [] as string[] };
    for (const p of await store.listPositions({ ...(takeId ? { takeId } : {}), status: "open" })) {
      if (p.dryRun === live || p.shares <= 0) continue;
      const res = readResolution(await deps.gamma.getRaw(p.marketId));
      if (!res.resolved || !res.winner) {
        out.pending.push(`${p.takeId}:${p.marketId}`);
        continue;
      }
      const payoutUsd = res.winner === p.outcome ? p.shares : 0;
      // Redeem is a close-only action: it goes through the same policy gate as a sell.
      const verdict = await policyCheck({ takeId: p.takeId, side: "sell", action: "redeem", price: payoutUsd > 0 ? 0.99 : 0.01, size: p.shares, usd: r6(p.shares), marketId: p.marketId, tokenId: p.tokenId });
      if (verdict.outcome === "deny") {
        out.pending.push(`${p.takeId}:${p.marketId}`);
        continue;
      }
      let txHash: string | undefined;
      if (live && payoutUsd > 0) {
        if (!deps.redeemPort) {
          log.warn("redemption needs the owner's wallet: no RedeemPort configured", { market: p.marketId });
          out.pending.push(`${p.takeId}:${p.marketId}`);
          continue;
        }
        try {
          txHash = (await deps.redeemPort.redeem(buildRedeemCall(p))).txHash;
        } catch (err) {
          log.warn("redeem failed", { market: p.marketId, err: errMsg(err) });
          out.pending.push(`${p.takeId}:${p.marketId}`);
          continue;
        }
      }
      await store.upsertPosition({ ...p, status: "redeemed", payoutUsd, shares: p.shares });
      await store.addLedger({ key: `redeem:${p.takeId}:${p.tokenId}`, kind: "redeem", usd: payoutUsd, dryRun: !live, ref: p.marketId });
      await publish(polyRedeemEnvelope(p, { payoutUsd, ...(txHash ? { txHash } : {}), winningOutcome: res.winner, dryRun: !live }, clock.now()));
      out.redeemed.push(`${p.takeId}:${p.marketId}`);
    }
    return out;
  }

  return {
    search,
    discover,
    evaluate,
    trade,
    applyStreamEvent,
    cancelOrder,
    moveOrder,
    reviewTake,
    exitTake,
    async onConviction({ takeId, conviction, tauExit }) {
      // Strict, like the evidence agent: conviction == tauExit does not exit.
      if (conviction < tauExit) {
        const done = await exitTake(takeId, `conviction ${conviction.toFixed(2)} fell below tauExit ${tauExit}`);
        if (done.cancelled.length + done.sold.length > 0) log.info("polymarket exit on conviction", { takeId, ...done });
      }
    },
    redeemResolved,
    paperFill,
    async openOrders(takeId) {
      return (await store.listOrders({ ...(takeId ? { takeId } : {}), statuses: OPEN })).filter(mine);
    },
  };
}
