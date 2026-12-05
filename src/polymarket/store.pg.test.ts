// The poly_* and bridge_transfers stores (migration 035) on Postgres, against the same contract as the in-memory store, plus the whole
// order -> fill -> redeem flow on the Postgres store.
import { afterAll, describe, expect, it } from "vitest";
import { createTestDb } from "../db/testing.js";
import { createMockHcsPublisher } from "../hcs/mock.js";
import { createManualClock } from "../lib/clock.js";
import { createMockLlm } from "../llm/index.js";
import { createPolicyEngine } from "../policy/index.js";
import { testProfile } from "../policy/fixtures.js";
import { createEligibilityGate } from "./eligibility.js";
import { createFloatManager } from "./float.js";
import { createPolymarketService } from "./service.js";
import { createMemoryPolyStore, createPgPolyStore } from "./store.js";
import { NOW, TAKE, fakeBridge, fakeClob, fakeGamma, fakeSodax, fakeTrader, makeBook, makeMarket } from "./testkit.js";
import type { BridgeTransferRow, PolyOrderRow, PolyStore } from "./types.js";

const db = await createTestDb();
afterAll(() => db?.drop());

const order = (over: Partial<PolyOrderRow> = {}): PolyOrderRow => ({
  id: "po_aaaaaaaaaaaaaaaaaaaa",
  takeId: TAKE,
  marketId: "501",
  conditionId: `0x${"c".repeat(64)}`,
  tokenId: "5011",
  outcome: "yes",
  question: "Will it?",
  side: "buy",
  price: 0.57,
  size: 8.4,
  filled: 0,
  usd: 4.788,
  forecastP: 0.9,
  edge: 0.32,
  clobOrderId: undefined,
  sessionKey: "0x00000000000000000000000000000000000000aa",
  status: "open",
  dryRun: false,
  replaces: undefined,
  reason: undefined,
  negRisk: false,
  createdAt: NOW,
  ...over,
});

const transfer = (over: Partial<BridgeTransferRow> = {}): BridgeTransferRow => ({ id: "bt_1", direction: "out", takeId: undefined, usd: 10, route: "direct", sodaxIntentId: undefined, polymarketBridgeStatus: undefined, hederaTx: undefined, polygonTx: undefined, depositAddress: undefined, status: "pending", dryRun: false, error: undefined, detail: { stage: "x" }, createdAt: NOW, ...over });

function contract(name: string, make: () => Promise<PolyStore>, withTake: boolean) {
  describe(name, () => {
    it("orders: insert, update, look up by CLOB id, filter", async () => {
      const s = await make();
      const take = withTake ? TAKE : undefined;
      await s.insertOrder(order({ takeId: take }));
      await s.insertOrder(order({ id: "po_bbbbbbbbbbbbbbbbbbbb", takeId: take, status: "cancelled", createdAt: NOW + 1 }));
      await expect(s.insertOrder(order({ takeId: take }))).rejects.toThrow();
      const updated = await s.updateOrder("po_aaaaaaaaaaaaaaaaaaaa", { clobOrderId: "0xclob", filled: 3.5, status: "partial", edge: undefined });
      expect(updated).toMatchObject({ clobOrderId: "0xclob", filled: 3.5, status: "partial" });
      expect((await s.getOrderByClobId("0xclob"))!.id).toBe("po_aaaaaaaaaaaaaaaaaaaa");
      expect((await s.getOrder("po_aaaaaaaaaaaaaaaaaaaa"))).toMatchObject({ outcome: "yes", side: "buy", price: 0.57, size: 8.4, forecastP: 0.9, question: "Will it?" });
      expect((await s.listOrders({ statuses: ["open", "partial"] })).map((o) => o.id)).toEqual(["po_aaaaaaaaaaaaaaaaaaaa"]);
      expect((await s.listOrders({ sinceMs: NOW })).map((o) => o.id)).toEqual(["po_bbbbbbbbbbbbbbbbbbbb"]);
      expect(await s.updateOrder("nope", { filled: 1 })).toBeUndefined();
    });

    it("fills are unique per (trade, order); positions upsert; the ledger is idempotent and keeps paper and live apart", async () => {
      const s = await make();
      const f = { id: "t1:0xclob", orderId: "po_aaaaaaaaaaaaaaaaaaaa", takeId: undefined, tradeId: "t1", tokenId: "5011", side: "buy" as const, size: 4, price: 0.57, status: "matched", txHash: "0xtx" };
      expect(await s.insertFill(f)).toBe(true);
      expect(await s.insertFill(f)).toBe(false);
      expect(await s.listFills("po_aaaaaaaaaaaaaaaaaaaa")).toEqual([f]);
      const pos = { takeId: "0xtake", tokenId: "5011", marketId: "501", conditionId: "0xc", outcome: "yes" as const, question: "q", shares: 4, costUsd: 2.28, negRisk: false, dryRun: false, status: "open" as const, payoutUsd: undefined };
      await s.upsertPosition(pos);
      await s.upsertPosition({ ...pos, shares: 6, costUsd: 3.4 });
      expect(await s.getPosition("0xtake", "5011")).toMatchObject({ shares: 6, costUsd: 3.4, status: "open" });
      await s.upsertPosition({ ...pos, shares: 6, status: "redeemed", payoutUsd: 6 });
      expect((await s.listPositions({ status: "redeemed" })).map((p) => p.payoutUsd)).toEqual([6]);
      expect(await s.addLedger({ key: "a", kind: "refill", usd: 10, dryRun: false })).toBe(true);
      expect(await s.addLedger({ key: "a", kind: "refill", usd: 10, dryRun: false })).toBe(false);
      await s.addLedger({ key: "b", kind: "buy_fill", usd: -2.28, dryRun: false });
      await s.addLedger({ key: "p", kind: "refill", usd: 7, dryRun: true });
      expect(await s.settledUsd(false)).toBeCloseTo(7.72, 6);
      expect(await s.settledUsd(true)).toBe(7);
    });

    it("bridge transfers round-trip with their detail", async () => {
      const s = await make();
      await s.insertTransfer(transfer());
      await s.insertTransfer(transfer({ id: "bt_2", direction: "in", status: "awaiting_owner", createdAt: NOW + 1 }));
      const next = await s.updateTransfer("bt_1", { status: "settled", sodaxIntentId: "i1", hederaTx: "0.0.1@1.2", polygonTx: "0xp", polymarketBridgeStatus: "COMPLETED", detail: { stage: "settled", expectedUsd: 9.9 } });
      expect(next).toMatchObject({ status: "settled", sodaxIntentId: "i1", polymarketBridgeStatus: "COMPLETED", detail: { stage: "settled", expectedUsd: 9.9 }, usd: 10, route: "direct" });
      expect((await s.listTransfers({ statuses: ["awaiting_owner"] })).map((t) => t.id)).toEqual(["bt_2"]);
      expect((await s.listTransfers({ direction: "out" })).map((t) => t.id)).toEqual(["bt_1"]);
    });
  });
}

contract("memory store", async () => createMemoryPolyStore(), true);

describe.skipIf(!db)("Postgres store", () => {
  const fresh = async (): Promise<PolyStore> => {
    await db!.pool.query("TRUNCATE poly_orders, poly_fills, poly_positions, poly_float_ledger, bridge_transfers CASCADE");
    await db!.pool.query("INSERT INTO users (id) VALUES ('alice') ON CONFLICT DO NOTHING");
    await db!.pool.query("INSERT INTO takes (id, user_id, source, text, network, amount_usd) VALUES ($1, 'alice', 'app', 'take', 'mainnet', 100) ON CONFLICT DO NOTHING", [TAKE]);
    return createPgPolyStore(db!.pool);
  };
  contract("contract (orders reference the take row)", fresh, true);

  it("the whole flow on Postgres: order, partial fill, fill replay, redeem", async () => {
    const store = await fresh();
    const market = makeMarket();
    const clock = createManualClock(NOW);
    const hcs = createMockHcsPublisher();
    const trader = fakeTrader();
    const clob = fakeClob({ [market.yesTokenId]: makeBook(market.yesTokenId, 0.55, 0.57), [market.noTokenId]: makeBook(market.noTokenId, 0.42, 0.44) }, trader);
    const llm = createMockLlm({ objects: [{ marketId: market.id, polarity: "same", reason: "same" }, { verdict: "approve", reasons: [] }, { probability: 0.9, confidence: "high", rationale: "r" }] });
    const gate = createEligibilityGate({ enabled: true, check: async () => ({ eligible: true, reason: "ok", checkedAt: NOW }), now: () => NOW });
    const policy = createPolicyEngine({ network: "mainnet", profile: testProfile({ riskDial: 2 }), db: db!.pool, clock, polymarket: { enabled: true, takeBudgetUsd: 10, dailyBudgetUsd: 20, floatCeilingUsd: 25, minEdge: 0.05, kellyK: 0.25, eligible: () => gate.eligible(), settledFloatUsd: () => store.settledUsd(false) } });
    const float = createFloatManager({ store, cfg: { floorUsd: 10, ceilingUsd: 25, minTransferUsd: 5 }, live: true, sodax: fakeSodax(), bridge: fakeBridge(), route: "direct", clock });
    const gamma = fakeGamma([market], {});
    const service = createPolymarketService({
      cfg: { enabled: true, live: true, filters: { minLiquidityUsd: 5_000, maxSpread: 0.05, minDays: 0.5, maxDays: 90 }, minEdge: 0.05, kellyK: 0.25, feeRate: 0.02, takeBudgetUsd: 10, dailyBudgetUsd: 20, floatCeilingUsd: 25 },
      store, gamma, clob, llm, policy, hcs, eligibility: gate, float, redeemPort: { redeem: async () => ({ txHash: "0xredeem" }) }, clock,
    });
    await store.addLedger({ key: "float", kind: "refill", usd: 25, dryRun: false });
    const out = await service.trade({ takeId: TAKE, event: { question: market.question, side: "yes" }, thesisText: "long HBAR" });
    expect(out.status).toBe("placed");
    const o = out.order!;
    const ev = (tradeId: string, size: number) => ({ kind: "fill" as const, tradeId, orderId: o.clobOrderId!, tokenId: o.tokenId, conditionId: o.conditionId, side: "buy" as const, size, price: 0.57, status: "matched" as const });
    await service.applyStreamEvent(ev("t1", 5));
    await service.applyStreamEvent(ev("t1", 5));
    await service.applyStreamEvent(ev("t2", o.size - 5));
    expect(await store.getOrder(o.id)).toMatchObject({ status: "filled" });
    expect((await store.listFills(o.id)).map((f) => f.tradeId)).toEqual(["t1", "t2"]);
    expect((await store.getPosition(TAKE, o.tokenId))!.shares).toBeCloseTo(o.size, 6);
    expect(await store.settledUsd(false)).toBeCloseTo(25 - o.size * 0.57, 4);
    // spend reached the policy ledger table
    const { rows } = await db!.pool.query("SELECT COALESCE(SUM(usd), 0)::float AS usd FROM spend_records WHERE asset LIKE 'poly.%' AND take_id = $1", [TAKE]);
    expect(rows[0].usd).toBeCloseTo(o.usd, 4);
    gamma.setRaw(market.id, { closed: true, umaResolutionStatus: "resolved", outcomes: '["Yes","No"]', outcomePrices: '["1","0"]' });
    expect((await service.redeemResolved()).redeemed).toHaveLength(1);
    expect(await store.settledUsd(false)).toBeCloseTo(25 - o.size * 0.57 + o.size, 4);
  });
});
