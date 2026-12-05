// HCS envelopes of the Polymarket legs (PROPOSAL 6.12 / 6.19): POLY_ORDER, POLY_CANCEL, POLY_FILL, POLY_REDEEM on the take's topic and
// BRIDGE_OUT / BRIDGE_IN for float transfers (the agent topic unless a take is named). Bodies carry ids, prices, sizes, the forecast and the
// edge; the forecast rationale stays off-chain (only its hash is published).
import { buildEnvelope } from "../hcs/envelope.js";
import type { HcsEnvelope, HcsRefs, JsonObject } from "../shared/schemas.js";
import type { BridgeTransferRow, PolyFillRow, PolyOrderRow, PolyPositionRow } from "./types.js";

const compact = (o: Record<string, unknown>): JsonObject => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as JsonObject;
const r6 = (x: number): number => Math.round(x * 1e6) / 1e6;
const refsOf = (r: Record<string, unknown>): HcsRefs => r as HcsRefs;

export function polyOrderEnvelope(order: PolyOrderRow, extra: { forecast?: { p: number; confidence: string; rationaleHash?: string }; matchReason?: string } = {}, ts?: number): HcsEnvelope {
  return buildEnvelope({
    type: "POLY_ORDER",
    ...(order.takeId ? { takeId: order.takeId } : {}),
    ...(ts !== undefined ? { ts } : {}),
    refs: refsOf({ ...(order.clobOrderId ? { clobOrder: order.clobOrderId } : {}), market: order.marketId }),
    hashOf: { order: { id: order.id, token: order.tokenId, side: order.side, price: order.price, size: order.size } },
    body: compact({
      orderId: order.id,
      clobOrderId: order.clobOrderId,
      marketId: order.marketId,
      conditionId: order.conditionId,
      tokenId: order.tokenId,
      outcome: order.outcome,
      side: order.side,
      price: r6(order.price),
      size: r6(order.size),
      usd: r6(order.usd),
      forecastP: order.forecastP === undefined ? undefined : r6(order.forecastP),
      edge: order.edge === undefined ? undefined : r6(order.edge),
      confidence: extra.forecast?.confidence,
      rationaleHash: extra.forecast?.rationaleHash,
      replaces: order.replaces,
      reason: order.reason,
      status: order.status,
      dryRun: order.dryRun,
    }),
  });
}

export function polyCancelEnvelope(order: PolyOrderRow, reason: string, ts?: number): HcsEnvelope {
  return buildEnvelope({
    type: "POLY_CANCEL",
    ...(order.takeId ? { takeId: order.takeId } : {}),
    ...(ts !== undefined ? { ts } : {}),
    refs: refsOf({ ...(order.clobOrderId ? { clobOrder: order.clobOrderId } : {}), market: order.marketId }),
    body: compact({ orderId: order.id, clobOrderId: order.clobOrderId, marketId: order.marketId, tokenId: order.tokenId, side: order.side, price: r6(order.price), size: r6(order.size), filled: r6(order.filled), reason, dryRun: order.dryRun }),
  });
}

export function polyFillEnvelope(order: PolyOrderRow, fill: PolyFillRow, ts?: number): HcsEnvelope {
  return buildEnvelope({
    type: "POLY_FILL",
    ...(order.takeId ? { takeId: order.takeId } : {}),
    ...(ts !== undefined ? { ts } : {}),
    refs: refsOf({ ...(fill.txHash ? { txs: [fill.txHash] } : {}), ...(order.clobOrderId ? { clobOrder: order.clobOrderId } : {}), market: order.marketId }),
    body: compact({
      orderId: order.id,
      clobOrderId: order.clobOrderId,
      tradeId: fill.tradeId,
      marketId: order.marketId,
      tokenId: fill.tokenId,
      outcome: order.outcome,
      side: fill.side,
      price: r6(fill.price),
      size: r6(fill.size),
      orderFilled: r6(order.filled),
      orderSize: r6(order.size),
      forecastP: order.forecastP === undefined ? undefined : r6(order.forecastP),
      edge: order.edge === undefined ? undefined : r6(order.edge),
      status: fill.status,
      dryRun: order.dryRun,
    }),
  });
}

export function polyRedeemEnvelope(position: PolyPositionRow, redeem: { payoutUsd: number; txHash?: string; winningOutcome?: string; dryRun: boolean }, ts?: number): HcsEnvelope {
  return buildEnvelope({
    type: "POLY_REDEEM",
    takeId: position.takeId,
    ...(ts !== undefined ? { ts } : {}),
    refs: refsOf({ ...(redeem.txHash ? { txs: [redeem.txHash] } : {}), market: position.marketId }),
    body: compact({ marketId: position.marketId, conditionId: position.conditionId, tokenId: position.tokenId, outcome: position.outcome, shares: r6(position.shares), costUsd: r6(position.costUsd), payoutUsd: r6(redeem.payoutUsd), winningOutcome: redeem.winningOutcome, dryRun: redeem.dryRun }),
  });
}

/** BRIDGE_OUT = funds leave Hedera for the Polymarket float (refill); BRIDGE_IN = proceeds return to Hedera (sweep). */
export function bridgeEnvelope(transfer: BridgeTransferRow, ts?: number): HcsEnvelope {
  return buildEnvelope({
    type: transfer.direction === "out" ? "BRIDGE_OUT" : "BRIDGE_IN",
    ...(transfer.takeId ? { takeId: transfer.takeId } : {}),
    ...(ts !== undefined ? { ts } : {}),
    refs: { ...([transfer.hederaTx, transfer.polygonTx].filter((t): t is string => t !== undefined).length > 0 ? { txs: [transfer.hederaTx, transfer.polygonTx].filter((t): t is string => t !== undefined) } : {}) },
    body: compact({
      kind: "polymarket_float",
      transferId: transfer.id,
      usd: r6(transfer.usd),
      route: transfer.route,
      sodaxIntentId: transfer.sodaxIntentId,
      polymarketBridgeStatus: transfer.polymarketBridgeStatus,
      status: transfer.status,
      dryRun: transfer.dryRun,
      error: transfer.error,
    }),
  });
}
