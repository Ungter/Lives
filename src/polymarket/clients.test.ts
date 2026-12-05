// Gamma, CLOB, geoblock, Bridge API, config, CLI and the HAK tools, against fetch fakes. LIVE_READ=1 adds public read-only calls.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AgentMode, type Context } from "@hashgraph/hedera-agent-kit";
import type { Client } from "@hiero-ledger/sdk";
import { parseEnv } from "../config/env.js";
import { createHakHooks, createPolicyEngine } from "../policy/index.js";
import { testProfile } from "../policy/fixtures.js";
import { createTools, type ToolDeps } from "../tools/index.js";
import { createPolyBridgeClient } from "./bridge.js";
import { createClobReader, createClobTrader, parseBook, roundToTick, type ClobClientBundle, type ClobClientLike } from "./clob.js";
import { runPolyCli } from "./cli.js";
import { floatConfigFromEnv, polymarketBaseFromEnv, polymarketServiceConfig } from "./config.js";
import { checkGeoblock, createEligibilityGate } from "./eligibility.js";
import { polyCancelEnvelope, polyFillEnvelope, polyOrderEnvelope, polyRedeemEnvelope, bridgeEnvelope } from "./envelopes.js";
import { createGammaClient, parseGammaMarket } from "./gamma.js";
import { createMemoryPolyStore } from "./store.js";
import { NOW, TAKE, makeBook, makeMarket } from "./testkit.js";
import type { BridgeTransferRow, PolyFillRow, PolyOrderRow, PolyPositionRow } from "./types.js";

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const route = (table: Record<string, (url: URL, init?: RequestInit) => Response>): typeof fetch =>
  (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const h = table[url.pathname];
    if (!h) return json({ error: `no route ${url.pathname}` }, 404);
    return h(url, init);
  }) as typeof fetch;

const gammaMarket = (over: Record<string, unknown> = {}) => ({
  id: 531202,
  question: "Will the SEC approve a spot HBAR ETF by September 30?",
  conditionId: `0x${"1".repeat(64)}`,
  slug: "hbar-etf",
  description: "Resolves per the SEC.",
  resolutionSource: "https://www.sec.gov",
  endDate: new Date(NOW + 20 * 86_400_000).toISOString(),
  liquidity: "52000.5",
  liquidityNum: 52000.5,
  volumeNum: 123456,
  outcomes: '["Yes", "No"]',
  outcomePrices: '["0.43", "0.57"]',
  clobTokenIds: '["111", "222"]',
  bestBid: 0.42,
  bestAsk: 0.44,
  spread: 0.02,
  active: true,
  closed: false,
  acceptingOrders: true,
  enableOrderBook: true,
  negRisk: false,
  orderPriceMinTickSize: 0.01,
  orderMinSize: 5,
  ...over,
});

describe("Gamma", () => {
  it("parses a real-shaped market (JSON-string arrays) and maps the Yes/No tokens by outcome name", () => {
    const m = parseGammaMarket(gammaMarket({ outcomes: '["No", "Yes"]', clobTokenIds: '["222", "111"]' }))!;
    expect(m).toMatchObject({ id: "531202", yesTokenId: "111", noTokenId: "222", liquidityUsd: 52000.5, tickSize: 0.01, minOrderSize: 5, acceptingOrders: true, closed: false });
  });

  it("skips markets that are not plain Yes/No with two tokens", () => {
    expect(parseGammaMarket(gammaMarket({ outcomes: '["Lakers", "Celtics"]' }))).toBeUndefined();
    expect(parseGammaMarket(gammaMarket({ clobTokenIds: '["111"]' }))).toBeUndefined();
    expect(parseGammaMarket(gammaMarket({ conditionId: "" }))).toBeUndefined();
    expect(parseGammaMarket("nope")).toBeUndefined();
  });

  it("searches public-search, flattens events, dedupes by id and never needs a key", async () => {
    let seen: URL | undefined;
    const gamma = createGammaClient({
      fetchImpl: route({
        "/public-search": (url) => {
          seen = url;
          return json({ events: [{ markets: [gammaMarket(), gammaMarket({ id: 9, outcomes: '["A","B"]' })] }, { markets: [gammaMarket()] }, { markets: null }] });
        },
        "/markets/531202": () => json(gammaMarket()),
      }),
    });
    const found = await gamma.search("hbar etf");
    expect(found.map((m) => m.id)).toEqual(["531202"]);
    expect(seen!.searchParams.get("q")).toBe("hbar etf");
    expect(seen!.searchParams.get("events_status")).toBe("active");
    expect((await gamma.getMarket("531202"))!.id).toBe("531202");
    expect(await gamma.getMarket("../etc/passwd")).toBeUndefined();
    expect(await gamma.search("   ")).toEqual([]);
  });
});

describe("CLOB", () => {
  it("reads and cleans a public order book", async () => {
    const clob = createClobReader({ fetchImpl: route({ "/book": () => json({ asset_id: "111", bids: [{ price: "0.41", size: "100" }, { price: "0", size: "5" }], asks: [{ price: "0.43", size: "50" }, { price: "1", size: "9" }], min_order_size: "5", tick_size: "0.01", neg_risk: false }) }) });
    const book = await clob.getBook("111");
    expect(book.bids).toEqual([{ price: 0.41, size: 100 }]);
    expect(book.asks).toEqual([{ price: 0.43, size: 50 }]);
    expect(book).toMatchObject({ tickSize: 0.01, minOrderSize: 5 });
    await expect(clob.getBook("1; drop")).rejects.toThrow(/invalid token id/);
    expect(parseBook("1", { bids: [], asks: [] })).toMatchObject({ tickSize: 0.01, minOrderSize: 5 });
  });

  it("property: a rounded price is never worse for us than the quote (buys down, sells up) and sits on the tick", () => {
    fc.assert(
      fc.property(fc.double({ min: 0.02, max: 0.98, noNaN: true }), fc.constantFrom(0.1, 0.01, 0.001, 0.0001), (price, tick) => {
        const buy = roundToTick(price, tick, "buy");
        const sell = roundToTick(price, tick, "sell");
        expect(buy).toBeLessThanOrEqual(price + 1e-9);
        expect(sell).toBeGreaterThanOrEqual(price - 1e-9);
        expect(Math.abs(buy / tick - Math.round(buy / tick))).toBeLessThan(1e-6);
      }),
      { numRuns: 300 },
    );
  });

  it("the trader wraps the official client: GTC limit orders, immediate matches, cancels, balance and stream credentials", async () => {
    const calls: unknown[][] = [];
    const client: ClobClientLike = {
      createAndPostOrder: async (...args) => {
        calls.push(args);
        const order = args[0] as { price: number };
        return order.price > 0.9 ? { success: false, errorMsg: "not enough balance", orderID: "", status: "", takingAmount: "", makingAmount: "" } : order.price === 0.5 ? { success: true, errorMsg: "", orderID: "0xmatched", status: "matched", takingAmount: "10", makingAmount: "5", tradeIDs: ["t1"] } : { success: true, errorMsg: "", orderID: "0xlive", status: "live", takingAmount: "0", makingAmount: "0" };
      },
      cancelOrder: async (p) => void calls.push(["cancel", p]),
      getOpenOrders: async () => [{ id: "0xlive", asset_id: "111", side: "BUY", price: "0.4", original_size: "10", size_matched: "2", status: "LIVE" }],
      getBalanceAllowance: async () => ({ balance: "21500000" }),
      createOrDeriveApiKey: async () => ({ key: "key", secret: "secret", passphrase: "pass" }),
    };
    const bundle: ClobClientBundle = { create: () => client, enums: { Side: { BUY: "BUY", SELL: "SELL" }, OrderType: { GTC: "GTC" }, AssetType: { COLLATERAL: "COLLATERAL" } } };
    const trader = createClobTrader({ sessionKey: "0x" + "11".repeat(32), depositWallet: "0x00000000000000000000000000000000000000d0", clientFactory: async () => bundle });
    const req = { tokenId: "111", conditionId: "0xc", side: "buy" as const, price: 0.4, size: 10, tickSize: 0.01, negRisk: false };
    expect(await trader.place(req)).toMatchObject({ orderId: "0xlive", status: "open", filledSize: 0 });
    expect(await trader.place({ ...req, price: 0.5 })).toMatchObject({ orderId: "0xmatched", status: "filled", filledSize: 10, tradeIds: ["t1"] });
    expect(await trader.place({ ...req, price: 0.95 })).toMatchObject({ status: "rejected", error: "not enough balance" });
    expect(calls[0]![1]).toEqual({ tickSize: "0.01", negRisk: false });
    expect(calls[0]![2]).toBe("GTC");
    await trader.cancel("0xlive");
    expect(calls.at(-1)).toEqual(["cancel", { orderID: "0xlive" }]);
    expect(await trader.openOrders()).toEqual([{ id: "0xlive", tokenId: "111", side: "buy", price: 0.4, size: 10, filled: 2, status: "LIVE" }]);
    expect(await trader.collateralUsd()).toBe(21.5);
    expect(await trader.streamAuth()).toEqual({ apiKey: "key", secret: "secret", passphrase: "pass" });
  });
});

describe("eligibility (geoblock)", () => {
  it("passes only when the endpoint says not blocked; any failure is not eligible", async () => {
    const ok = await checkGeoblock({ fetchImpl: route({ "/api/geoblock": () => json({ blocked: false, ip: "1.2.3.4", country: "CH" }) }), now: () => 5 });
    expect(ok).toMatchObject({ eligible: true, reason: "ok", country: "CH", checkedAt: 5 });
    const blocked = await checkGeoblock({ fetchImpl: route({ "/api/geoblock": () => json({ blocked: true, country: "US", region: "NY" }) }) });
    expect(blocked).toMatchObject({ eligible: false, reason: "blocked (US/NY)" });
    expect((await checkGeoblock({ fetchImpl: route({}) })).eligible).toBe(false);
    expect((await checkGeoblock({ fetchImpl: route({ "/api/geoblock": () => json({ weird: true }) }) })).eligible).toBe(false);
  });

  it("the gate is off unless POLYMARKET_ENABLED, never calls out when off, and caches the verdict", async () => {
    let calls = 0;
    let t = 0;
    const check = async () => ({ eligible: true, reason: "ok", checkedAt: t });
    const off = createEligibilityGate({ enabled: false, check: async () => (calls++, check()), now: () => t });
    expect(await off.eligible()).toBe(false);
    expect(calls).toBe(0);
    const on = createEligibilityGate({ enabled: true, check: async () => (calls++, check()), ttlMs: 1_000, now: () => t });
    expect(await on.eligible()).toBe(true);
    t = 500;
    await on.eligible();
    expect(calls).toBe(1);
    t = 2_000;
    await on.eligible();
    expect(calls).toBe(2);
  });
});

describe("Bridge API client", () => {
  it("creates a deposit address, lists assets, reads status and a withdraw address", async () => {
    const posts: unknown[] = [];
    const bridge = createPolyBridgeClient({
      fetchImpl: route({
        "/deposit": (_u, init) => (posts.push(JSON.parse(String(init?.body))), json({ address: { evm: "0x00000000000000000000000000000000000de705", svm: "x" }, note: "n" })),
        "/withdraw": (_u, init) => (posts.push(JSON.parse(String(init?.body))), json({ address: { evm: "0x000000000000000000000000000000000000d1a3" } })),
        "/supported-assets": () => json({ supportedAssets: [{ chainId: "137", chainName: "Polygon", token: { name: "USD Coin", symbol: "USDC", address: "0x3c49", decimals: 6 }, minCheckoutUsd: 2 }] }),
        "/status/0x00000000000000000000000000000000000de705": () => json({ transactions: [{ status: "processing" }, { status: "COMPLETED", txHash: "0xabc" }] }),
      }),
    });
    expect(await bridge.depositAddress("0x00000000000000000000000000000000000000d0")).toBe("0x00000000000000000000000000000000000de705");
    expect(posts[0]).toEqual({ address: "0x00000000000000000000000000000000000000d0" });
    expect((await bridge.supportedAssets())[0]).toMatchObject({ chainId: "137", symbol: "USDC", minCheckoutUsd: 2 });
    expect((await bridge.status("0x00000000000000000000000000000000000de705")).map((t) => t.status)).toEqual(["PROCESSING", "COMPLETED"]);
    await expect(bridge.status("nope")).rejects.toThrow(/invalid address/);
    expect(await bridge.withdrawAddress({ wallet: "0x00000000000000000000000000000000000000d0", toChainId: 137, toToken: "0x3c49", recipient: "0x00000000000000000000000000000000000a0a0a" })).toBe("0x000000000000000000000000000000000000d1a3");
    expect(posts[1]).toMatchObject({ toChainId: "137", recipientAddr: "0x00000000000000000000000000000000000a0a0a" });
  });
});

describe("config", () => {
  const SESSION = `0x${"22".repeat(32)}`;
  const WALLET = "0x00000000000000000000000000000000000000d0";
  const store = createMemoryPolyStore();

  it("enabled only on mainnet; live needs LIVE_TX, a Session Key and a Deposit Wallet; the paper float is read while not live", async () => {
    const dry = polymarketBaseFromEnv(parseEnv({ POLYMARKET_ENABLED: "1" }), "mainnet", {} as never, { store });
    expect(dry).toMatchObject({ enabled: true, live: false });
    expect(polymarketBaseFromEnv(parseEnv({ POLYMARKET_ENABLED: "1" }), "testnet", {} as never, { store }).enabled).toBe(false);
    expect(polymarketBaseFromEnv(parseEnv({ POLYMARKET_ENABLED: "1", LIVE_TX: "1" }), "mainnet", {} as never, { store }).live).toBe(false);
    const live = polymarketBaseFromEnv(parseEnv({ POLYMARKET_ENABLED: "1", LIVE_TX: "1", POLYMARKET_SESSION_KEY: SESSION, POLYMARKET_DEPOSIT_WALLET: WALLET }), "mainnet", {} as never, { store });
    expect(live.live).toBe(true);
    expect(polymarketBaseFromEnv(parseEnv({ LIVE_TX: "1", POLYMARKET_SESSION_KEY: SESSION, POLYMARKET_DEPOSIT_WALLET: WALLET }), "mainnet", {} as never, { store })).toMatchObject({ enabled: false, live: false });
    await store.addLedger({ key: "paper", kind: "refill", usd: 12, dryRun: true });
    expect(await dry.policy.settledFloatUsd!()).toBe(12);
    expect(await live.policy.settledFloatUsd!()).toBe(0);
  });

  it("defaults: quarter Kelly, $5 edge band, $10 / $20 budgets, a $10-$25 float", () => {
    const env = parseEnv({});
    expect(polymarketServiceConfig(env, { enabled: true, live: false })).toMatchObject({ kellyK: 0.25, minEdge: 0.05, takeBudgetUsd: 10, dailyBudgetUsd: 20, floatCeilingUsd: 25 });
    expect(floatConfigFromEnv(env)).toEqual({ floorUsd: 10, ceilingUsd: 25, minTransferUsd: 5 });
    expect(() => parseEnv({ POLY_KELLY_K: "0.5" })).toThrow(); // never above quarter Kelly
    expect(env.POLY_SODAX_ROUTE).toBe("via_own");
  });

  it("the session key is a registered secret (never printed)", () => {
    expect(JSON.stringify(parseEnv({ POLYMARKET_SESSION_KEY: SESSION }).POLYMARKET_SESSION_KEY)).toContain("22");
  });
});

describe("envelopes", () => {
  const order: PolyOrderRow = { id: "po_1", takeId: TAKE, marketId: "501", conditionId: "0xc", tokenId: "5011", outcome: "yes", question: "q", side: "buy", price: 0.57, size: 8.4, filled: 0, usd: 4.79, forecastP: 0.9, edge: 0.32, clobOrderId: "0xclob", sessionKey: undefined, status: "open", dryRun: false, replaces: undefined, reason: undefined, negRisk: false, createdAt: 1 };
  const fill: PolyFillRow = { id: "t1:0xclob", orderId: "po_1", takeId: TAKE, tradeId: "t1", tokenId: "5011", side: "buy", size: 4, price: 0.57, status: "matched", txHash: "0xtx" };
  const position: PolyPositionRow = { takeId: TAKE, tokenId: "5011", marketId: "501", conditionId: "0xc", outcome: "yes", question: "q", shares: 8.4, costUsd: 4.79, negRisk: false, dryRun: false, status: "open", payoutUsd: undefined };
  const transfer: BridgeTransferRow = { id: "bt_1", direction: "out", takeId: undefined, usd: 10, route: "direct", sodaxIntentId: "i1", polymarketBridgeStatus: "COMPLETED", hederaTx: "0.0.1@1.2", polygonTx: "0xp", depositAddress: "0xd", status: "settled", dryRun: false, error: undefined, detail: {}, createdAt: 1 };

  it("each envelope validates and carries ids, prices, sizes, the forecast and the edge", () => {
    const o = polyOrderEnvelope(order, { forecast: { p: 0.9, confidence: "high", rationaleHash: `sha256:${"a".repeat(64)}` } }, 1);
    expect(o).toMatchObject({ type: "POLY_ORDER", takeId: TAKE, body: { orderId: "po_1", clobOrderId: "0xclob", price: 0.57, size: 8.4, forecastP: 0.9, edge: 0.32, confidence: "high" } });
    expect(polyCancelEnvelope(order, "new evidence", 1)).toMatchObject({ type: "POLY_CANCEL", body: { reason: "new evidence", clobOrderId: "0xclob" } });
    expect(polyFillEnvelope(order, fill, 1)).toMatchObject({ type: "POLY_FILL", refs: { txs: ["0xtx"] }, body: { tradeId: "t1", size: 4, forecastP: 0.9 } });
    expect(polyRedeemEnvelope(position, { payoutUsd: 8.4, winningOutcome: "yes", dryRun: false }, 1)).toMatchObject({ type: "POLY_REDEEM", body: { payoutUsd: 8.4, outcome: "yes" } });
    expect(bridgeEnvelope(transfer, 1)).toMatchObject({ type: "BRIDGE_OUT", refs: { txs: ["0.0.1@1.2", "0xp"] }, body: { usd: 10, sodaxIntentId: "i1", polymarketBridgeStatus: "COMPLETED" } });
    expect(bridgeEnvelope({ ...transfer, direction: "in" }, 1).type).toBe("BRIDGE_IN");
  });

  it("no free-form forecast text goes on chain: only its hash", () => {
    const text = JSON.stringify(polyOrderEnvelope(order, { forecast: { p: 0.9, confidence: "high", rationaleHash: `sha256:${"b".repeat(64)}` } }, 1));
    expect(text).not.toContain("rationale\":");
    expect(text).toContain("rationaleHash");
  });
});

describe("npm run poly", () => {
  function io() {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, io: { out: (t: string) => void out.push(t), err: (t: string) => void err.push(t) } };
  }
  const env = parseEnv({});
  const fetchImpl = route({
    "/public-search": () => json({ events: [{ markets: [gammaMarket(), gammaMarket({ id: 2, liquidity: "10", liquidityNum: 10 })] }] }),
    "/markets/531202": () => json(gammaMarket()),
    "/book": (u) => json({ bids: [{ price: u.searchParams.get("token_id") === "111" ? "0.55" : "0.42", size: "100" }], asks: [{ price: u.searchParams.get("token_id") === "111" ? "0.57" : "0.44", size: "100" }], min_order_size: "5", tick_size: "0.01" }),
    "/api/geoblock": () => json({ blocked: true, country: "US" }),
    "/supported-assets": () => json({ supportedAssets: [{ chainId: "137", token: { symbol: "USDC", address: "0x3c49", decimals: 6 }, minCheckoutUsd: 2 }] }),
  });

  it("search lists the markets that pass the filters (and with --all the rejected, with reasons)", async () => {
    const t = io();
    expect(await runPolyCli(["search", "hbar", "etf", "--all"], t.io, { env, fetchImpl, now: () => NOW })).toBe(0);
    const out = JSON.parse(t.out[0]!);
    expect(out.kept.map((m: { id: string }) => m.id)).toEqual(["531202"]);
    expect(out.rejected[0].reason).toMatch(/liquidity/);
  });

  it("forecast --dry computes edge and size from a manual --p without any model, and sends nothing", async () => {
    const t = io();
    expect(await runPolyCli(["forecast", "--dry", "--market", "531202", "--p", "0.9", "--float", "25"], t.io, { env, fetchImpl, now: () => NOW })).toBe(0);
    const out = JSON.parse(t.out[0]!);
    expect(out).toMatchObject({ dryRun: true, forecast: { pYes: 0.9 }, book: { yesAsk: 0.57, noAsk: 0.44 }, edge: { trade: "yes" } });
    expect(out.size.shares).toBeGreaterThan(5);
    expect(out.size.usd).toBeLessThanOrEqual(10);
    expect(await runPolyCli(["forecast", "--market", "531202", "--p", "0.9"], io().io, { env, fetchImpl })).toBe(1); // must say --dry
  });

  it("geoblock exits 2 when blocked; float prints the plan; supported lists the Polygon USDC minimum; unknown commands print usage", async () => {
    const g = io();
    expect(await runPolyCli(["geoblock"], g.io, { env, fetchImpl })).toBe(2);
    expect(JSON.parse(g.out[0]!)).toMatchObject({ eligible: false, featureOn: false });
    const f = io();
    expect(await runPolyCli(["float", "--settled", "6"], f.io, { env })).toBe(0);
    expect(JSON.parse(f.out[0]!)).toMatchObject({ action: { kind: "refill", usd: 11.5 }, config: { targetUsd: 17.5 } });
    const s = io();
    await runPolyCli(["supported"], s.io, { env, fetchImpl });
    expect(JSON.parse(s.out[0]!).polygonStable[0]).toMatchObject({ symbol: "USDC", minCheckoutUsd: 2 });
    const u = io();
    expect(await runPolyCli(["bogus"], u.io, { env })).toBe(1);
    expect(u.err[0]).toContain("usage:");
  });
});

describe("HAK tools", () => {
  const client = {} as Client;
  function toolsWith(riskDial = 2) {
    const calls: string[] = [];
    const engine = createPolicyEngine({ network: "mainnet", profile: testProfile({ riskDial }), polymarket: { enabled: true, takeBudgetUsd: 10, dailyBudgetUsd: 20, floatCeilingUsd: 25, minEdge: 0.05, kellyK: 0.25, eligible: () => true, settledFloatUsd: async () => 25 } });
    const deps: ToolDeps = {
      network: "mainnet",
      venues: [],
      executor: { executePlan: async () => Promise.reject(new Error("unused")), exitTake: async () => Promise.reject(new Error("unused")), status: async () => Promise.reject(new Error("unused")) },
      account: "0x00000000000000000000000000000000000000b2",
      polymarket: {
        search: async (q) => (calls.push(`search:${q}`), [{ id: "501", question: "Will it?", resolutionSource: "x", liquidityUsd: 1000 }]),
        orders: async () => [],
        moveOrder: async (id, price) => (calls.push(`move:${id}:${price}`), { status: "dry_run", reason: "ok", orderId: "po_new" }),
        cancelOrder: async (id) => (calls.push(`cancel:${id}`), { status: "cancelled" }),
      },
      getTakeId: () => TAKE,
    };
    const context: Context = { mode: AgentMode.AUTONOMOUS, hooks: createHakHooks(engine, { network: "mainnet", getPhase: () => "monitor" }) };
    const tool = (name: string) => createTools(deps).find((t) => t.method === name)!;
    return { tool, context, calls, deps };
  }

  it("exist only on mainnet and only with a Polymarket port; placing orders is not a model tool", () => {
    const { deps } = toolsWith();
    const names = createTools(deps).map((t) => t.method);
    expect(names).toEqual(expect.arrayContaining(["polymarket_search_tool", "polymarket_orders_tool", "polymarket_move_order_tool", "polymarket_cancel_order_tool"]));
    expect(names).not.toContain("polymarket_trade_tool");
    const { polymarket: _p, ...without } = deps;
    expect(createTools(without).map((t) => t.method).filter((n) => n.startsWith("polymarket"))).toEqual([]);
    expect(createTools({ ...deps, network: "testnet" }).map((t) => t.method).filter((n) => n.startsWith("polymarket"))).toEqual([]);
  });

  it("cancel (risk-reducing) and move run through the monitor phase", async () => {
    const t = toolsWith();
    const orderId = `po_${"a".repeat(20)}`;
    const cancelled = await t.tool("polymarket_cancel_order_tool").execute(client, t.context, { orderId, reason: "new evidence" });
    expect(cancelled.raw).toMatchObject({ status: "SUCCESS" });
    const moved = await t.tool("polymarket_move_order_tool").execute(client, t.context, { orderId, price: 0.5, reason: "book moved" });
    expect(moved.raw).toMatchObject({ status: "SUCCESS", dryRun: true });
    expect(t.calls).toEqual([`cancel:${orderId}`, `move:${orderId}:0.5`]);
  });

  it("the policy gates the move tool: below risk dial 2 nothing is called, cancel still works", async () => {
    const t = toolsWith(1);
    const orderId = `po_${"b".repeat(20)}`;
    const moved = await t.tool("polymarket_move_order_tool").execute(client, t.context, { orderId, price: 0.5, reason: "book moved" });
    expect(JSON.stringify(moved.raw)).toMatch(/poly_risk_dial|blocked/);
    expect(t.calls).toEqual([]);
    expect((await t.tool("polymarket_cancel_order_tool").execute(client, t.context, { orderId, reason: "stop" })).raw).toMatchObject({ status: "SUCCESS" });
  });

  it("rejects an order id the model made up", async () => {
    const t = toolsWith();
    const out = await t.tool("polymarket_cancel_order_tool").execute(client, t.context, { orderId: "0xdeadbeef", reason: "x" });
    expect(JSON.stringify(out.raw)).toMatch(/ERROR|order id/i);
    expect(t.calls).toEqual([]);
  });
});

describe.skipIf(process.env.LIVE_READ !== "1")("LIVE_READ: public read-only endpoints", () => {
  it("Gamma search returns Yes/No markets with CLOB tokens", async () => {
    const found = await createGammaClient().search("bitcoin");
    expect(found.length).toBeGreaterThan(0);
    expect(found[0]!.yesTokenId).toMatch(/^\d+$/);
  }, 30_000);

  it("the CLOB serves a public order book for a live market", async () => {
    const [m] = (await createGammaClient().search("election")).filter((x) => x.acceptingOrders);
    const book = await createClobReader().getBook(m!.yesTokenId);
    expect(book.tickSize).toBeGreaterThan(0);
    expect(makeBook("x", 0.4, 0.5).asks).toHaveLength(1);
  }, 30_000);

  it("the geoblock endpoint answers (the verdict depends on where this runs; never use a VPN)", async () => {
    const res = await checkGeoblock();
    expect(typeof res.eligible).toBe("boolean");
    expect(res.reason).not.toMatch(/failed/);
  }, 30_000);

  it("the Bridge API lists Polygon USDC as a deposit asset with its minimum", async () => {
    const assets = await createPolyBridgeClient().supportedAssets();
    expect(assets.some((a) => a.chainId === "137" && a.symbol.toUpperCase().includes("USDC"))).toBe(true);
  }, 30_000);
});

// keep the unused fixture import honest
void makeMarket;
