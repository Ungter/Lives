import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createMockHcsPublisher } from "../hcs/mock.js";
import { createManualClock } from "../lib/clock.js";
import { USDC_POLYGON, SODAX_POLYGON_CHAIN } from "./bridge.js";
import { createFloatManager, planFloat, targetUsd, validateFloatConfig, type FloatConfig, type FloatManagerDeps, type FloatState } from "./float.js";
import { createMemoryPolyStore } from "./store.js";
import { DEPOSIT_ADDRESS, OWN_POLYGON, WITHDRAW_ADDRESS, fakeBridge, fakePolygon, fakeSodax } from "./testkit.js";

const cfg: FloatConfig = { floorUsd: 10, ceilingUsd: 25, minTransferUsd: 5 };
const state = (over: Partial<FloatState> = {}): FloatState => ({ settledUsd: 17.5, reservedUsd: 0, pendingInUsd: 0, pendingOutUsd: 0, ...over });

describe("planFloat", () => {
  it("does nothing inside the band, refills below the floor up to the target, sweeps above the ceiling down to it", () => {
    expect(planFloat(state(), cfg)).toEqual({ kind: "none" });
    expect(planFloat(state({ settledUsd: 6 }), cfg)).toEqual({ kind: "refill", usd: 11.5 });
    expect(planFloat(state({ settledUsd: 30 }), cfg)).toEqual({ kind: "sweep", usd: 12.5 });
    expect(targetUsd(cfg)).toBe(17.5);
  });

  it("counts pending refills toward the projected float (no double refill) but never as spendable", () => {
    expect(planFloat(state({ settledUsd: 6, pendingInUsd: 11.5 }), cfg)).toEqual({ kind: "none" });
    expect(planFloat(state({ settledUsd: 30, pendingInUsd: 5 }), cfg)).toEqual({ kind: "sweep", usd: 12.5 });
  });

  it("sweeps on a schedule only what exceeds the target by a whole transfer, and never what open orders lock", () => {
    expect(planFloat(state({ settledUsd: 21 }), cfg, { scheduled: true })).toEqual({ kind: "none" });
    expect(planFloat(state({ settledUsd: 23 }), cfg, { scheduled: true })).toEqual({ kind: "sweep", usd: 5.5 });
    expect(planFloat(state({ settledUsd: 30, reservedUsd: 24 }), cfg)).toEqual({ kind: "sweep", usd: 6 }); // only the unlocked $6
    expect(planFloat(state({ settledUsd: 30, reservedUsd: 26 }), cfg)).toEqual({ kind: "none" }); // $4 free is below the minimum transfer
  });

  it("refuses a band the manager cannot keep (ceiling - floor < twice the minimum transfer)", () => {
    expect(validateFloatConfig({ floorUsd: 10, ceilingUsd: 14, minTransferUsd: 5 })).toMatch(/twice/);
    expect(planFloat(state({ settledUsd: 1 }), { floorUsd: 10, ceilingUsd: 14, minTransferUsd: 5 })).toEqual({ kind: "none" });
    expect(validateFloatConfig(cfg)).toBeUndefined();
  });

  const bands = fc
    .record({ floor: fc.integer({ min: 0, max: 100 }), min: fc.integer({ min: 1, max: 20 }), extra: fc.integer({ min: 0, max: 100 }) })
    .map(({ floor, min, extra }): FloatConfig => ({ floorUsd: floor, minTransferUsd: min, ceilingUsd: floor + 2 * min + extra }));

  it("property: after any sequence of fills, refills and sweeps (transfers settled) the float is within [floor, ceiling]", () => {
    fc.assert(
      fc.property(
        bands,
        fc.double({ min: 0, max: 200, noNaN: true }),
        fc.array(fc.record({ kind: fc.constantFrom("buy", "sell", "manage", "scheduled"), usd: fc.double({ min: 0, max: 80, noNaN: true }) }), { maxLength: 40 }),
        (band, start, ops) => {
          let settled = Math.round(start * 100) / 100;
          const manage = (scheduled: boolean): void => {
            const a = planFloat({ settledUsd: settled, reservedUsd: 0, pendingInUsd: 0, pendingOutUsd: 0 }, band, { scheduled });
            if (a.kind === "refill") settled += a.usd;
            if (a.kind === "sweep") settled -= a.usd;
            settled = Math.round(settled * 100) / 100;
          };
          manage(false);
          expect(settled).toBeGreaterThanOrEqual(band.floorUsd - 1e-6);
          expect(settled).toBeLessThanOrEqual(band.ceilingUsd + 1e-6);
          for (const op of ops) {
            if (op.kind === "buy") settled = Math.max(0, settled - Math.min(op.usd, settled));
            else if (op.kind === "sell") settled += op.usd;
            manage(op.kind === "scheduled");
            expect(settled).toBeGreaterThanOrEqual(band.floorUsd - 1e-6);
            expect(settled).toBeLessThanOrEqual(band.ceilingUsd + 1e-6);
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it("property: with transfers in flight a plan never pushes the projected float past the ceiling, and a sweep never takes locked funds", () => {
    fc.assert(
      fc.property(
        bands,
        fc.record({ settledUsd: fc.double({ min: 0, max: 300, noNaN: true }), reservedUsd: fc.double({ min: 0, max: 300, noNaN: true }), pendingInUsd: fc.double({ min: 0, max: 60, noNaN: true }), pendingOutUsd: fc.double({ min: 0, max: 60, noNaN: true }) }),
        fc.boolean(),
        (band, s, scheduled) => {
          const a = planFloat(s, band, { scheduled });
          const projected = s.settledUsd + s.pendingInUsd - s.pendingOutUsd;
          if (a.kind === "refill") {
            expect(a.usd).toBeGreaterThanOrEqual(band.minTransferUsd);
            expect(projected + a.usd).toBeLessThanOrEqual(band.ceilingUsd + 1e-6);
            expect(projected).toBeLessThan(band.floorUsd);
          }
          if (a.kind === "sweep") {
            expect(a.usd).toBeGreaterThanOrEqual(band.minTransferUsd);
            expect(a.usd).toBeLessThanOrEqual(s.settledUsd - s.pendingOutUsd - s.reservedUsd + 1e-6);
            expect(s.settledUsd - s.pendingOutUsd - a.usd).toBeGreaterThanOrEqual(band.floorUsd - 1e-6);
          }
        },
      ),
      { numRuns: 400 },
    );
  });
});

function setup(over: Partial<FloatManagerDeps> = {}) {
  const store = createMemoryPolyStore();
  const clock = createManualClock(1_800_000_000_000);
  const sodax = fakeSodax();
  const bridge = fakeBridge();
  const polygon = fakePolygon(20_000_000n);
  const hcs = createMockHcsPublisher();
  const deps: FloatManagerDeps = { store, cfg, live: false, sodax, bridge, polygon, route: "via_own", depositWallet: "0x00000000000000000000000000000000000000d0", operatorAddress: "0x00000000000000000000000000000000000000b2", ownPolygonAddress: OWN_POLYGON, hcs, clock, ...over };
  return { store, clock, sodax, bridge, polygon, hcs, deps, float: createFloatManager(deps) };
}

describe("float manager: dry run", () => {
  it("settles on paper: ledger credited, a SODAX quote read, nothing submitted, no bridge address requested", async () => {
    const t = setup();
    const row = await t.float.refill(10);
    expect(row).toMatchObject({ direction: "out", status: "dry_run", dryRun: true, usd: 10 });
    expect(await t.store.settledUsd(true)).toBeCloseTo(9.88, 1); // credited at the quote's conservative floor (min amount out), not the nominal $10
    expect(await t.store.settledUsd(false)).toBe(0);
    expect(t.sodax.submitted).toHaveLength(0);
    expect(t.bridge.deposits).toHaveLength(0);
    expect(t.polygon.transfers).toHaveLength(0);
    expect(t.sodax.quotes[0]).toMatchObject({ action: "swap", assetIn: "USDC", amountIn: "10000000", params: { dstChain: SODAX_POLYGON_CHAIN, dstToken: USDC_POLYGON } });
    expect(t.hcs.ofType("BRIDGE_OUT")).toHaveLength(1);
    expect(t.hcs.ofType("BRIDGE_OUT")[0]!.body).toMatchObject({ kind: "polymarket_float", usd: 10, dryRun: true, status: "dry_run" });
  });

  it("manage() refills below the floor and sweeps above the ceiling; the paper float ends inside the band", async () => {
    const t = setup();
    expect((await t.float.manage()).action.kind).toBe("refill");
    const inBand = await t.store.settledUsd(true);
    expect(inBand).toBeGreaterThanOrEqual(cfg.floorUsd);
    expect(inBand).toBeLessThanOrEqual(cfg.ceilingUsd);
    await t.store.addLedger({ key: "gift", kind: "sell_fill", usd: 30, dryRun: true });
    const swept = await t.float.manage();
    expect(swept.action.kind).toBe("sweep");
    expect(await t.store.settledUsd(true)).toBeLessThanOrEqual(cfg.ceilingUsd);
    expect(t.hcs.ofType("BRIDGE_IN")).toHaveLength(1);
  });

  it("a sweep cannot take funds that open buy orders lock", async () => {
    const t = setup();
    await t.store.addLedger({ key: "paper", kind: "refill", usd: 20, dryRun: true });
    await t.store.insertOrder({ id: "po_x", takeId: undefined, marketId: "1", conditionId: "0x1", tokenId: "1", outcome: "yes", question: "q", side: "buy", price: 0.5, size: 30, filled: 0, usd: 15, forecastP: 0.7, edge: 0.1, clobOrderId: undefined, sessionKey: undefined, status: "dry_run", dryRun: true, replaces: undefined, reason: undefined, negRisk: false, createdAt: 1 });
    await expect(t.float.sweep(10)).rejects.toThrow(/free to sweep/);
    expect(await t.float.sweep(5)).toMatchObject({ status: "dry_run" });
  });

  it("rejects transfers below the bridge minimum", async () => {
    await expect(setup().float.refill(2)).rejects.toThrow(/start at/);
  });
});

describe("float manager: live (mocked SODAX, Bridge API and Polygon wallet)", () => {
  it("direct route: SODAX delivers to the deposit address; pending is not spendable until the Bridge says COMPLETED", async () => {
    const t = setup({ live: true, route: "direct" });
    const row = await t.float.refill(10);
    expect(row).toMatchObject({ status: "pending", dryRun: false, depositAddress: DEPOSIT_ADDRESS, sodaxIntentId: "intent-1" });
    expect(t.sodax.submitted[0]!.params).toMatchObject({ dstAddress: DEPOSIT_ADDRESS });
    // pending: counted as in flight, not as settled
    expect(await t.store.settledUsd(false)).toBe(0);
    expect(await t.float.state()).toMatchObject({ settledUsd: 0, pendingInUsd: 10 });
    // a second refill while one is in flight returns the same transfer
    expect((await t.float.refill(10)).id).toBe(row.id);

    expect((await t.float.advance(row.id))!.detail.stage).toBe("swap_submitted"); // SODAX still pending
    t.sodax.state = { state: "settled", txHashes: ["0xhedera"] };
    expect((await t.float.advance(row.id))!.detail.stage).toBe("bridge_processing");
    expect(t.polygon.transfers).toHaveLength(0); // direct: no hop
    t.bridge.status_[DEPOSIT_ADDRESS.toLowerCase()] = [{ status: "PROCESSING" }];
    expect((await t.float.advance(row.id))!.polymarketBridgeStatus).toBe("PROCESSING");
    expect(await t.store.settledUsd(false)).toBe(0);
    t.bridge.status_[DEPOSIT_ADDRESS.toLowerCase()] = [{ status: "COMPLETED", txHash: "0xpoly" }];
    const done = await t.float.advance(row.id);
    expect(done).toMatchObject({ status: "settled", hederaTx: "0xhedera", polymarketBridgeStatus: "COMPLETED" });
    expect(await t.store.settledUsd(false)).toBeCloseTo(9.88, 1); // the quote's conservative floor, not the nominal 10
    expect(t.hcs.ofType("BRIDGE_OUT").map((e) => (e.body as { status: string }).status)).toEqual(["pending", "settled"]);
  });

  it("via_own route: SODAX delivers to our Polygon address, then one USDC transfer to the deposit address", async () => {
    const t = setup({ live: true, route: "via_own" });
    const row = await t.float.refill(10);
    expect(t.sodax.submitted[0]!.params).toMatchObject({ dstAddress: OWN_POLYGON });
    t.sodax.state = { state: "settled", txHashes: ["0xhedera"] };
    const moved = await t.float.advance(row.id);
    expect(moved!.detail.stage).toBe("bridge_processing");
    expect(t.polygon.transfers).toHaveLength(1);
    expect(t.polygon.transfers[0]!.to).toBe(DEPOSIT_ADDRESS);
    expect(t.polygon.transfers[0]!.amount).toBeLessThanOrEqual(10_000_000n);
    expect(moved!.polygonTx).toMatch(/^0x/);
    t.bridge.status_[DEPOSIT_ADDRESS.toLowerCase()] = [{ status: "COMPLETED" }];
    expect((await t.float.advance(row.id))!.status).toBe("settled");
  });

  it("a failed SODAX intent or a failed bridge marks the transfer failed and credits nothing", async () => {
    const t = setup({ live: true, route: "direct" });
    const row = await t.float.refill(10);
    t.sodax.state = { state: "failed", detail: "solver" };
    expect(await t.float.advance(row.id)).toMatchObject({ status: "failed", error: expect.stringContaining("SODAX intent failed") });
    expect(await t.store.settledUsd(false)).toBe(0);
    // failed transfers free the lane: the next refill is a new transfer
    t.sodax.state = { state: "pending" };
    expect((await t.float.refill(10, { key: "again" })).id).not.toBe(row.id);
  });

  it("a SODAX submit that refuses a third-party recipient fails the transfer cleanly", async () => {
    const t = setup({ live: true, route: "direct" });
    t.sodax.intent!.submit = async () => {
      throw new Error("recipient must be the sender");
    };
    expect(await t.float.refill(10)).toMatchObject({ status: "failed", error: "recipient must be the sender" });
  });

  it("sweep: parks as awaiting_owner (the Session Key cannot withdraw), then continues once the owner withdrew", async () => {
    const t = setup({ live: true });
    await t.store.addLedger({ key: "balance", kind: "adjust", usd: 40, dryRun: false });
    const row = await t.float.sweep(12.5);
    expect(row).toMatchObject({ direction: "in", status: "awaiting_owner", depositAddress: WITHDRAW_ADDRESS });
    expect(String(row.detail.instructions)).toContain(WITHDRAW_ADDRESS);
    expect(await t.store.settledUsd(false)).toBe(40); // nothing left yet
    const pending = await t.float.confirmOwnerWithdrawal(row.id, "0xowner");
    expect(pending).toMatchObject({ status: "pending", detail: { stage: "withdraw_submitted", debited: true } });
    expect(await t.store.settledUsd(false)).toBe(27.5);
    expect((await t.float.state()).pendingOutUsd).toBe(0); // already debited: not subtracted twice

    t.bridge.status_[WITHDRAW_ADDRESS.toLowerCase()] = [{ status: "COMPLETED" }];
    const submitted = await t.float.advance(row.id);
    expect(submitted!.detail.stage).toBe("swap_submitted");
    expect(t.sodax.submitted.at(-1)).toMatchObject({ action: "bridgeIn", params: { srcAddress: OWN_POLYGON } });
    t.sodax.state = { state: "settled", txHashes: ["0xhome"] };
    expect(await t.float.advance(row.id)).toMatchObject({ status: "settled", hederaTx: "0xhome" });
    expect(t.hcs.ofType("BRIDGE_IN").length).toBeGreaterThanOrEqual(2);
  });

  it("sweep with a withdraw signer goes straight to the withdraw stage", async () => {
    const sent: { amountUsd: number; to: string }[] = [];
    const t = setup({ live: true, withdraw: { withdraw: async (r) => (sent.push(r), { status: "submitted", txHash: "0xw" }) } });
    await t.store.addLedger({ key: "balance", kind: "adjust", usd: 40, dryRun: false });
    const row = await t.float.sweep(10);
    expect(sent).toEqual([{ amountUsd: 10, to: WITHDRAW_ADDRESS }]);
    expect(row).toMatchObject({ status: "pending", detail: { stage: "withdraw_submitted" } });
    expect(t.bridge.withdraws[0]).toMatchObject({ toChainId: 137, toToken: USDC_POLYGON, recipient: OWN_POLYGON });
  });

  it("reconcile aligns the ledger with the exchange's collateral balance", async () => {
    const trader = { collateralUsd: async () => 21.4 } as never;
    const t = setup({ live: true, trader });
    await t.store.addLedger({ key: "balance", kind: "adjust", usd: 20, dryRun: false });
    expect(await t.float.reconcile()).toBe(21.4);
    expect(await t.store.settledUsd(false)).toBeCloseTo(21.4, 6);
  });
});
