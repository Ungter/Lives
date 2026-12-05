// Polymarket wiring over the runtime (N12): the adapter on mainnet only, the policy engine's rules from the env, the service over the Postgres
// store with mocked Gamma / CLOB / LLM, and the cron jobs (registered only when the feature is enabled).
import { afterAll, describe, expect, it } from "vitest";
import { parseEnv } from "../config/env.js";
import { createTestDb } from "../db/testing.js";
import { createMockHcsPublisher } from "../hcs/index.js";
import { createManualClock } from "../lib/clock.js";
import { createMockLlm } from "../llm/index.js";
import { createEligibilityGate, polymarketBaseFromEnv } from "../polymarket/index.js";
import { NOW, TAKE, makeMarket } from "../polymarket/testkit.js";
import type { PriceSource } from "../shared/ports.js";
import { createCron } from "./cron.js";
import { buildPolymarket, startPolymarketJobs } from "./polymarket.js";
import { createRuntime } from "./runtime.js";

const db = await createTestDb();
afterAll(() => db?.drop());

const noPrices: PriceSource = { latest: () => Promise.reject(new Error("no prices")), subscribe: () => () => undefined };
const MARKET = makeMarket();
const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

const gammaRaw = {
  id: MARKET.id,
  question: MARKET.question,
  conditionId: MARKET.conditionId,
  slug: MARKET.slug,
  description: MARKET.description,
  resolutionSource: MARKET.resolutionSource,
  // the runtime reads the real clock, so the end date is relative to it
  endDate: new Date(Date.now() + 20 * 86_400_000).toISOString(),
  liquidityNum: MARKET.liquidityUsd,
  bestBid: 0.55,
  bestAsk: 0.57,
  spread: 0.02,
  outcomes: '["Yes","No"]',
  clobTokenIds: JSON.stringify([MARKET.yesTokenId, MARKET.noTokenId]),
  active: true,
  closed: false,
  acceptingOrders: true,
  orderMinSize: 5,
  orderPriceMinTickSize: 0.01,
};

const fetchImpl = (async (input: string | URL | Request) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.pathname === "/public-search") return json({ events: [{ markets: [gammaRaw] }] });
  if (url.pathname === "/book") {
    const yes = url.searchParams.get("token_id") === MARKET.yesTokenId;
    return json({ bids: [{ price: yes ? "0.55" : "0.42", size: "500" }], asks: [{ price: yes ? "0.57" : "0.44", size: "500" }], min_order_size: "5", tick_size: "0.01" });
  }
  return new Response("{}", { status: 404 });
}) as typeof fetch;

describe.skipIf(!db)("Polymarket over the runtime (postgres)", () => {
  const eligibleGate = createEligibilityGate({ enabled: true, check: async () => ({ eligible: true, reason: "ok", checkedAt: NOW }), now: () => NOW });
  const mainnetEnv = (extra: Record<string, string> = {}) => parseEnv({ NETWORK: "mainnet", POLYMARKET_ENABLED: "1", ...extra });
  const runtime = async (env: ReturnType<typeof parseEnv>, objects: unknown[] = []) =>
    createRuntime({ env, db: db!.pool, hcs: createMockHcsPublisher(), prices: noPrices, llm: createMockLlm({ objects }), pgEvents: false, polymarket: polymarketBaseFromEnv(env, env.NETWORK, db!.pool, { gate: eligibleGate }) });

  it("the Polymarket venue exists on mainnet only", async () => {
    expect((await runtime(mainnetEnv())).venues.map((v) => v.id)).toContain("polymarket");
    expect((await runtime(parseEnv({ NETWORK: "testnet" }))).venues.map((v) => v.id)).not.toContain("polymarket");
  });

  it("dry run end to end through the runtime's policy engine and Postgres: the order is recorded, nothing is sent, the float is on paper", async () => {
    const objects = [
      { marketId: MARKET.id, polarity: "same", reason: "same" },
      { verdict: "approve", reasons: [] },
      { probability: 0.9, confidence: "high", rationale: "r" },
    ];
    const env = mainnetEnv();
    const rt = await runtime(env, objects);
    await rt.saveProfile({ ...(await rt.getProfile()), riskDial: 2 });
    await db!.pool.query("INSERT INTO takes (id, user_id, source, text, network, amount_usd) VALUES ($1, 'default', 'app', 'take', 'mainnet', 100) ON CONFLICT DO NOTHING", [TAKE]);
    const pm = buildPolymarket(rt, { fetchImpl });
    expect(rt.polymarket.service).toBe(pm.service);
    expect(rt.polymarket.toolPort).toBe(pm.toolPort);
    expect(pm.trader).toBeUndefined(); // not live: no signer is ever built
    await rt.polymarket.store.addLedger({ key: "paper", kind: "refill", usd: 25, dryRun: true });

    const out = await pm.service.trade({ takeId: TAKE, event: { question: MARKET.question, side: "yes" }, thesisText: "long HBAR" });
    expect(out.reason).toBe("order recorded");
    expect(out.status).toBe("dry_run");
    const rows = await rt.polymarket.store.listOrders({ takeId: TAKE });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ dryRun: true, status: "dry_run", outcome: "yes", price: 0.57 });
    expect((rt.hcs as ReturnType<typeof createMockHcsPublisher>).ofType("POLY_ORDER")).toHaveLength(1);
    expect(await pm.toolPort.orders(TAKE)).toHaveLength(1);
    expect(await pm.toolPort.search("hbar")).toHaveLength(1);
    // a dry run never touches the live spend ledger
    const spent = await db!.pool.query("SELECT COUNT(*)::int AS n FROM spend_records WHERE asset LIKE 'poly.%'");
    expect(spent.rows[0].n).toBe(0);
    await rt.close();
  });

  it("the runtime's engine denies Polymarket below risk dial 2 and when POLYMARKET_ENABLED is off", async () => {
    const low = await runtime(mainnetEnv(), []);
    await low.saveProfile({ ...(await low.getProfile()), riskDial: 1, ownerSig: "owner-signature" });
    const ctx = { network: "mainnet" as const, phase: "plan" as const, venue: "polymarket" as const, action: "trade", actor: "agent" as const, usdValue: 0, params: {} };
    expect((await low.policy.evaluate("postNormalize", ctx)).reasons.map((r) => r.rule)).toContain("poly_risk_dial");
    const off = await runtime(parseEnv({ NETWORK: "mainnet" }), []);
    await off.saveProfile({ ...(await off.getProfile()), riskDial: 3, ownerSig: "owner-signature" });
    expect((await off.policy.evaluate("postNormalize", ctx)).reasons.map((r) => r.rule)).toContain("poly_disabled");
  });

  it("registers the float, sweep and redemption jobs only for an enabled feature, and no user stream while not live", async () => {
    const rt = await runtime(mainnetEnv());
    const pm = buildPolymarket(rt, { fetchImpl });
    const cron = createCron({ clock: createManualClock(NOW) });
    const jobs = startPolymarketJobs(rt, pm, cron);
    expect(cron.jobs()).toEqual(["polymarket-float", "polymarket-sweep", "polymarket-redeem"]);
    await jobs.stop();
    const offRt = await runtime(parseEnv({ NETWORK: "mainnet" }));
    const offCron = createCron({ clock: createManualClock(NOW) });
    startPolymarketJobs(offRt, buildPolymarket(offRt, { fetchImpl }), offCron);
    expect(offCron.jobs()).toEqual([]);
  });
});
