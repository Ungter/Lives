import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createTestDb } from "../db/testing.js";
import { createGraphEvents } from "../agent/evidence/events.js";
import { recordConviction } from "../agent/evidence/store.js";
import { createMockHcsPublisher } from "../hcs/mock.js";
import { createManualClock } from "../lib/clock.js";
import type { ExecutorPort, PriceSource } from "../shared/ports.js";
import type { ExecutionReport, GraphEvent, KillCondition, PriceTick } from "../shared/schemas.js";
import { startWatcher, type Watcher, type WatcherDeps } from "./watcher.js";

const db = await createTestDb();
const NOW = 1_800_000_000;
let counter = 0;
const nextTake = () => `0x${(++counter).toString(16).padStart(64, "0")}`;

const tick = (price: number, over: Partial<PriceTick> = {}): PriceTick => ({
  pair: "HBAR/USD",
  price,
  confidence: price * 0.001,
  publishTime: NOW - 2,
  source: "pyth",
  ...over,
});

function fakePrices() {
  const handlers: ((t: PriceTick) => void)[] = [];
  const latest = new Map<string, PriceTick>();
  const subscribed: string[][] = [];
  const source: PriceSource = {
    async latest(pair) {
      const t = latest.get(pair);
      if (!t) throw new Error("no price");
      return t;
    },
    subscribe(pairs, onTick) {
      subscribed.push([...pairs]);
      handlers.push(onTick);
      return () => void handlers.splice(handlers.indexOf(onTick), 1);
    },
  };
  return {
    source,
    subscribed,
    push(t: PriceTick) {
      latest.set(t.pair, t);
      for (const h of [...handlers]) h(t);
    },
    seed(t: PriceTick) {
      latest.set(t.pair, t);
    },
  };
}

function fakeExecutor(options: { failFirst?: number; withExitHcs?: boolean } = {}) {
  const calls: { takeId: string; reason: string; source: string }[] = [];
  let failures = options.failFirst ?? 0;
  const executor: ExecutorPort = {
    async exitTake(takeId, reason, source) {
      calls.push({ takeId, reason, source });
      await new Promise((r) => setTimeout(r, 5)); // widen the race window
      if (failures > 0) {
        failures--;
        throw new Error("executor down");
      }
      return { takeId, status: "closed", steps: [{ stepId: "exit-1", status: "settled", txId: "0.0.1@1.1", dryRun: true }], dryRun: true, hcs: options.withExitHcs ? [{ type: "EXIT", topicId: "0.0.9", seq: 1 }] : [] } satisfies ExecutionReport;
    },
    async executePlan() {
      throw new Error("not used");
    },
    async status() {
      throw new Error("not used");
    },
  };
  return { executor, calls };
}

describe.skipIf(!db)("watcher (postgres)", () => {
  const watchers: Watcher[] = [];
  beforeAll(async () => {
    await db!.pool.query("INSERT INTO users (id) VALUES ('u1')");
  });
  afterEach(async () => {
    await Promise.all(watchers.splice(0).map((w) => w.stop()));
    await db!.pool.query("UPDATE takes SET status = 'closed'");
  });
  afterAll(() => db?.drop());

  async function openTake(conditions: KillCondition[], options: { legs?: { asset: string; usd: number }[]; viaThesis?: boolean } = {}) {
    const id = nextTake();
    await db!.pool.query("INSERT INTO takes (id, user_id, text, network, amount_usd, status) VALUES ($1, 'u1', 't', 'testnet', 100, 'open')", [id]);
    if (options.viaThesis) {
      await db!.pool.query("INSERT INTO theses (take_id, json, hash) VALUES ($1, $2::jsonb, $3)", [id, JSON.stringify({ killConditions: conditions }), `h-${id}`]);
    } else {
      for (const c of conditions) {
        const { kind, ...params } = c;
        await db!.pool.query("INSERT INTO kill_conditions (take_id, kind, params) VALUES ($1, $2, $3::jsonb)", [id, kind, JSON.stringify(params)]);
      }
    }
    for (const [i, leg] of (options.legs ?? []).entries()) {
      await db!.pool.query(
        "INSERT INTO legs (take_id, id, venue, action, asset, weight, amount_usd, reason, status) VALUES ($1, $2, 'saucerswap_v2', 'swap', $3, $4, $5, 'r', 'open')",
        [id, `leg${i}`, leg.asset, leg.usd / 100, leg.usd],
      );
    }
    return id;
  }

  function start(overrides: Partial<WatcherDeps> & { prices: PriceSource; executor: ExecutorPort }) {
    const hcs = createMockHcsPublisher();
    const events = createGraphEvents();
    const clock = createManualClock(NOW * 1000);
    const w = startWatcher({ network: "testnet", db: db!.pool, hcs, events, clock, intervalMs: 15_000, ...overrides });
    watchers.push(w);
    return { w, hcs, events, clock };
  }

  const cross: KillCondition = { kind: "priceCross", pair: "HBAR/USD", op: "<", level: 0.05 };

  it("subscribes to the take's pairs and exits exactly once under repeated and concurrent events", async () => {
    const id = await openTake([cross]);
    const prices = fakePrices();
    const { executor, calls } = fakeExecutor();
    const fired: string[] = [];
    const { w, hcs, events } = start({ prices: prices.source, executor, onFire: (i) => void fired.push(i.takeId) });
    const seen: GraphEvent[] = [];
    events.subscribe(id, (e) => seen.push(e));
    await w.idle();
    expect(prices.subscribed).toEqual([["HBAR/USD"]]);

    prices.push(tick(0.06));
    await w.idle();
    expect(calls).toHaveLength(0);

    for (const p of [0.049, 0.048, 0.047, 0.046, 0.045]) prices.push(tick(p, { publishTime: NOW - 1 }));
    await w.idle();
    prices.push(tick(0.04));
    await w.evaluateAll();
    await w.idle();

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ takeId: id, source: "agent" });
    expect(calls[0]!.reason).toMatch(/priceCross.*HBAR\/USD 0\.04\d/);
    expect(fired).toEqual([id]);

    // executor report had no EXIT hcs entry, so the watcher records EXIT itself
    expect(hcs.ofType("EXIT")).toHaveLength(1);
    expect(hcs.ofType("EXIT")[0]).toMatchObject({ takeId: id, body: { source: "agent", txIds: ["0.0.1@1.1"] } });
    const rule = await db!.pool.query("SELECT status, triggered_at FROM kill_conditions WHERE take_id = $1", [id]);
    expect(rule.rows[0]).toMatchObject({ status: "triggered" });
    expect(rule.rows[0].triggered_at).toBeInstanceOf(Date);
    const decision = await db!.pool.query("SELECT type, content FROM graph_nodes WHERE take_id = $1", [id]);
    expect(decision.rows).toEqual([{ type: "decision", content: expect.stringContaining("exit: kill condition") }]);
    expect(seen.map((e) => e.kind)).toEqual(expect.arrayContaining(["graph_ops", "hcs", "take_status"]));
    expect(seen.find((e) => e.kind === "take_status")).toMatchObject({ status: "closed" });
  });

  it("does not publish a second EXIT when the executor already did", async () => {
    await openTake([cross]);
    const prices = fakePrices();
    const { executor, calls } = fakeExecutor({ withExitHcs: true });
    const { w, hcs } = start({ prices: prices.source, executor });
    await w.idle();
    prices.push(tick(0.01));
    await w.idle();
    expect(calls).toHaveLength(1);
    expect(hcs.ofType("EXIT")).toHaveLength(0);
  });

  it("never exits on stale, low-confidence or missing prices", async () => {
    await openTake([cross]);
    const prices = fakePrices();
    const { executor, calls } = fakeExecutor();
    const { w, clock } = start({ prices: prices.source, executor, maxPriceAgeSec: 60 });
    await w.idle();
    prices.push(tick(0.001, { publishTime: NOW - 61 })); // stale
    prices.push(tick(0.001, { confidence: 0.001 })); // 100% uncertainty
    await w.idle();
    clock.advance(15_000);
    await w.evaluateAll();
    await w.idle();
    expect(calls).toHaveLength(0);
  });

  it("two watcher processes on one database exit a take once", async () => {
    await openTake([cross]);
    const prices = fakePrices();
    const { executor, calls } = fakeExecutor();
    const a = start({ prices: prices.source, executor });
    const b = start({ prices: prices.source, executor });
    await Promise.all([a.w.idle(), b.w.idle()]);
    prices.push(tick(0.03));
    await Promise.all([a.w.idle(), b.w.idle()]);
    expect(calls).toHaveLength(1);
    expect(a.hcs.ofType("EXIT").length + b.hcs.ofType("EXIT").length).toBe(1);
  });

  it("releases the claim after an executor failure and retries after a backoff", async () => {
    const id = await openTake([cross]);
    const prices = fakePrices();
    const { executor, calls } = fakeExecutor({ failFirst: 1 });
    const { w, clock } = start({ prices: prices.source, executor });
    await w.idle();
    prices.push(tick(0.03));
    await w.idle();
    expect(calls).toHaveLength(1);
    const claim = await db!.pool.query("SELECT 1 FROM watcher_state WHERE key = $1", [`exit:${id}`]);
    expect(claim.rowCount).toBe(0);

    prices.push(tick(0.029, { publishTime: NOW - 1 })); // inside the backoff window: ignored
    await w.idle();
    expect(calls).toHaveLength(1);

    clock.advance(6_000);
    prices.push(tick(0.028, { publishTime: NOW }));
    await w.idle();
    expect(calls).toHaveLength(2);
    const done = await db!.pool.query("SELECT value FROM watcher_state WHERE key = $1", [`exit:${id}`]);
    expect(done.rows[0].value).toMatchObject({ state: "done" });
  });

  it("fires timeAfter from the timer, with conditions read from the thesis when no kill_conditions rows exist", async () => {
    const id = await openTake([{ kind: "timeAfter", unix: NOW + 3600 }], { viaThesis: true });
    const prices = fakePrices();
    const { executor, calls } = fakeExecutor();
    const { w, clock } = start({ prices: prices.source, executor });
    await w.idle();
    expect(calls).toHaveLength(0);
    clock.advance(3_599_000);
    await w.evaluateAll();
    await w.idle();
    expect(calls).toHaveLength(0);
    clock.advance(1_000);
    await w.evaluateAll();
    await w.idle();
    expect(calls).toEqual([expect.objectContaining({ takeId: id })]);
    expect(calls[0]!.reason).toMatch(/timeAfter/);
  });

  it("the timer loop re-reads takes and evaluates on its own", async () => {
    const prices = fakePrices();
    const { executor, calls } = fakeExecutor();
    const { w, clock } = start({ prices: prices.source, executor });
    await w.idle();
    expect(w.watched()).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 20)); // let the loop register its sleep
    const id = await openTake([{ kind: "timeAfter", unix: NOW + 10 }]);
    clock.advance(15_000); // wakes the loop: refresh + evaluate
    await new Promise((r) => setTimeout(r, 50));
    await w.idle();
    expect(calls.map((c) => c.takeId)).toEqual([id]);
  });

  it("evidence condition reads the latest conviction", async () => {
    const id = await openTake([{ kind: "evidence", convictionBelow: 0.3 }]);
    const prices = fakePrices();
    const { executor, calls } = fakeExecutor();
    const { w } = start({ prices: prices.source, executor });
    await w.idle();
    await w.evaluateAll();
    expect(calls).toHaveLength(0); // no reading: undecidable
    await recordConviction(db!.pool, id, 0.35, -0.1);
    await w.evaluateAll();
    await w.idle();
    expect(calls).toHaveLength(0);
    await recordConviction(db!.pool, id, 0.29, -0.06);
    await w.evaluateAll();
    await w.idle();
    expect(calls).toHaveLength(1);
  });

  it("healthFactorBelow uses the read port and treats failed reads as undecidable", async () => {
    await openTake([{ kind: "healthFactorBelow", market: "HBAR", level: 1.2 }]);
    const prices = fakePrices();
    const { executor, calls } = fakeExecutor();
    const readings: (number | null | Error)[] = [new Error("rpc"), null, 1.5, 1.19];
    const { w } = start({
      prices: prices.source,
      executor,
      healthFactors: {
        async read() {
          const next = readings.shift();
          if (next instanceof Error) throw next;
          return next;
        },
      },
    });
    await w.idle(); // first cycle consumed the error reading
    for (let i = 0; i < 2; i++) {
      await w.evaluateAll(); // null, then 1.5
      expect(calls).toHaveLength(0);
    }
    await w.evaluateAll(); // 1.19
    await w.idle();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.reason).toMatch(/health factor 1\.19/);
  });

  it("drawdownBelow marks open legs to market against the entry prices first seen", async () => {
    await openTake([{ kind: "drawdownBelow", bps: 2000 }], { legs: [{ asset: "HBAR", usd: 100 }] });
    const prices = fakePrices();
    prices.seed(tick(0.1));
    const { executor, calls } = fakeExecutor();
    const { w } = start({ prices: prices.source, executor });
    await w.idle();
    expect(prices.subscribed).toEqual([["HBAR/USD"]]);
    prices.push(tick(0.1, { publishTime: NOW - 1 })); // entry captured at 0.10
    await w.idle();
    prices.push(tick(0.0801, { publishTime: NOW }));
    await w.idle();
    expect(calls).toHaveLength(0); // 1990 bps
    prices.push(tick(0.08, { publishTime: NOW + 1 }));
    await w.idle();
    expect(calls).toHaveLength(1); // exactly 2000 bps
    expect(calls[0]!.reason).toMatch(/drawdownBelow/);
  });

  it("takes without conditions or already closed are not watched", async () => {
    const id = await openTake([]);
    const closed = await openTake([cross]);
    await db!.pool.query("UPDATE takes SET status = 'closed' WHERE id = $1", [closed]);
    const prices = fakePrices();
    const { executor, calls } = fakeExecutor();
    const { w } = start({ prices: prices.source, executor });
    await w.idle();
    expect(w.watched().map((t) => t.id)).toEqual([id]);
    expect(prices.subscribed).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});
