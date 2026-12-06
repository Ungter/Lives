import { describe, expect, it, vi } from "vitest";
import { createApi } from "../api/index.js";
import { createMemoryTakeRepo } from "../api/repo.memory.js";
import { createTestApi } from "../api/testing.js";
import { getCatalog } from "../catalog/index.js";
import { parseEnv } from "../config/env.js";
import { createMemoryFadeStore, createSkeptic, type SkepticPort } from "../agent/skeptic/index.js";
import { createMockHcsPublisher } from "../hcs/mock.js";
import { createMockLlm } from "../llm/index.js";
import { createManualClock } from "../lib/clock.js";
import { createManualPriceSource } from "../services/prices.js";
import { startEntryTriggers, type TriggerStore } from "../services/triggers.js";
import type { IntentStatus } from "../shared/ports.js";
import { defaultProfile, type BuildTxRequest } from "../shared/schemas.js";
import { sanitizeUntrusted } from "../agent/evidence/parse.js";
import { createTakeService } from "../api/service.js";
import { createSdkSodaxGateway, createSodaxAdapter, encodeLimitOrderIntent, type SodaxGateway } from "../venues/sodax/index.js";
import type { SodaxSdkLike as SodaxSdkLikeForTests } from "../venues/sodax/gateway.js";
import { armConditionalTake } from "./arm.js";
import { createConditionalTakes } from "./controller.js";
import { createSodaxLimitOrders, DRY_RUN_INTENT_PREFIX, limitMinAmountOut } from "./limit-order.js";
import { createMemoryConditionalStore } from "./store.js";
import type { IEvmWalletProvider } from "@sodax/sdk";

/** A wallet that signs for ACCOUNT and never sends anything. */
function fakeWallet(): IEvmWalletProvider {
  return {
    chainType: "EVM",
    getWalletAddress: async () => ACCOUNT,
    sendTransaction: async () => {
      throw new Error("not in this test");
    },
    waitForTransactionReceipt: async () => ({ status: "0x1" }) as never,
  };
}


const NOW = 1_800_000_000_000;
const mainnet = getCatalog("mainnet");
const testnet = getCatalog("testnet");
const ACCOUNT = "0x00000000000000000000000000000000b0b0b0b0";

interface World {
  clock: ReturnType<typeof createManualClock>;
  repo: ReturnType<typeof createMemoryTakeRepo>;
  store: ReturnType<typeof createMemoryConditionalStore>;
  app: ReturnType<typeof createApi>;
  t: ReturnType<typeof createTestApi>;
  gateway: SodaxGateway & { submitted: BuildTxRequest[]; cancelled: string[]; state: IntentStatus; failCancel: boolean };
  conditional: ReturnType<typeof createConditionalTakes>;
  prices: ReturnType<typeof createManualPriceSource>;
  arm(body: Record<string, unknown>): Promise<{ status: number; json: any }>;
  post(path: string): Promise<{ status: number; json: any }>;
}

function world(options: { network?: "mainnet" | "testnet"; live?: boolean; noLimit?: boolean } = {}): World {
  const network = options.network ?? "mainnet";
  const clock = createManualClock(NOW);
  const repo = createMemoryTakeRepo({ now: () => new Date(clock.now()) });
  repo.autonomy.set("default", "auto");
  const store = createMemoryConditionalStore({ now: () => new Date(clock.now()) });
  const gateway = {
    submitted: [] as BuildTxRequest[],
    cancelled: [] as string[],
    state: { state: "pending" } as IntentStatus,
    failCancel: false,
    async getSwapQuote(input: { amount: bigint }) {
      return input.amount * 1000n;
    },
    async submit(request: BuildTxRequest) {
      gateway.submitted.push(request);
      return { intentId: `0xintent${gateway.submitted.length}` };
    },
    async status() {
      return gateway.state;
    },
    async cancel(id: string) {
      if (gateway.failCancel) throw new Error("wallet offline");
      gateway.cancelled.push(id);
    },
  } as World["gateway"];
  const env = parseEnv(options.live ? { LIVE_TX: "1" } : {});
  const adapter = createSodaxAdapter({ env, sodax: gateway, clock });
  const limit = options.noLimit || network !== "mainnet" ? undefined : createSodaxLimitOrders({ adapter, catalog: mainnet, liveTx: env.LIVE_TX, account: ACCOUNT });
  const t = createTestApi();
  const conditional = createConditionalTakes({ repo, store, network, catalog: network === "mainnet" ? mainnet : testnet, ...(limit ? { limit } : {}), events: t.events, clock });
  const app = createApi({ ...t.deps, repo, network, conditional, conditionalStore: store, clock });
  const call = async (path: string, init?: RequestInit) => {
    const res = await app.request(path, init);
    return { status: res.status, json: (await res.json()) as any };
  };
  return {
    clock, repo, store, app, t, gateway, conditional, prices: createManualPriceSource(clock),
    arm: (body) => call("/takes/conditional", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    post: (path) => call(path, { method: "POST" }),
  };
}

const HBAR_DIP = { asset: "HBAR", op: "<", price: 0.05, amountUsd: 50 };

describe("SODAX limit-order encoding (mocked SDK)", () => {
  const request = async (): Promise<BuildTxRequest> => {
    const adapter = createSodaxAdapter({ env: parseEnv({}), sodax: world().gateway, clock: createManualClock(NOW) });
    const order = await createSodaxLimitOrders({ adapter, catalog: mainnet, liveTx: false, account: ACCOUNT }).build({
      takeId: "t1",
      spec: { pair: "HBAR/USD", op: "<", level: 0.05 },
      amountUsd: 50,
    });
    return order.request;
  };

  it("builds a swap request marked as a limit order with deadline 0 and the output floor from the limit price", async () => {
    const req = await request();
    expect(req.params).toMatchObject({ limitOrder: true, deadline: "0", minOutputAmount: "100000000000", allowPartialFill: false, idempotencyKey: "limit:t1" });
    expect(req.quote).toMatchObject({ venue: "sodax", action: "swap", assetIn: "USDC", assetOut: "HBAR", amountIn: "50000000" });
    expect(limitMinAmountOut(50, 0.05, 6, 8)).toEqual({ amountIn: 50_000_000n, minOut: 100_000_000_000n });
  });

  it("encodes the SDK CreateLimitOrderParams: deadline 0n, min output, tokens and chains from the quote", async () => {
    const p = encodeLimitOrderIntent(await request());
    expect(p).toMatchObject({
      deadline: 0n,
      minOutputAmount: 100_000_000_000n,
      inputAmount: 50_000_000n,
      allowPartialFill: false,
      srcChainKey: "hedera",
      dstChainKey: "hedera",
      srcAddress: ACCOUNT,
      dstAddress: ACCOUNT,
      data: "0x",
    });
    expect(p.inputToken).toMatch(/^0x[0-9a-f]{40}$/);
    expect(p.outputToken).toBe("0x0000000000000000000000000000000000000000"); // native HBAR
  });

  it("rejects a request without a positive minOutputAmount", async () => {
    const req = await request();
    expect(() => encodeLimitOrderIntent({ ...req, params: { ...req.params, minOutputAmount: "0" } })).toThrow(/minOutputAmount/);
  });

  it("the SDK gateway calls swaps.createLimitOrder with the encoded params and the injected wallet; no wallet means no submission", async () => {
    const req = await request();
    // getStatus keys on the hub intent tx (intentDeliveryInfo.dstTxHash), not on the solver's intent_hash
    const createLimitOrder = vi.fn(async () => ({ ok: true as const, value: { solverExecutionResponse: { intent_hash: "0xfeed" }, intentDeliveryInfo: { srcTxHash: "0xspoke", dstTxHash: "0xhub" } } }));
    // USDC input: the allowance is checked first (already sufficient here, so nothing is approved)
    const isAllowanceValid = vi.fn(async () => ({ ok: true as const, value: true }));
    const approve = vi.fn();
    const sdk = { swaps: { getQuote: vi.fn(), getStatus: vi.fn(), createLimitOrder, isAllowanceValid, approve } } as unknown as SodaxSdkLikeForTests;
    const wallet = fakeWallet();
    const withWallet = createSdkSodaxGateway(parseEnv({}), { sdk, walletProvider: wallet });
    expect(await withWallet.submit(req)).toEqual({ intentId: "0xhub" });
    expect(isAllowanceValid).toHaveBeenCalledTimes(1);
    expect(approve).not.toHaveBeenCalled();
    expect(createLimitOrder).toHaveBeenCalledTimes(1);
    const arg = createLimitOrder.mock.calls[0] as unknown as [{ params: { deadline: bigint; minOutputAmount: bigint }; walletProvider: unknown }];
    expect(arg[0].params.deadline).toBe(0n);
    expect(arg[0].params.minOutputAmount).toBe(100_000_000_000n);
    expect(arg[0].walletProvider).toBe(wallet);

    const noWallet = createSdkSodaxGateway(parseEnv({}), { sdk });
    await expect(noWallet.submit(req)).rejects.toThrow(/wallet/);
    expect(createLimitOrder).toHaveBeenCalledTimes(1);
    await expect(noWallet.cancel!("0xfeed")).rejects.toThrow(/wallet/);
  });

  it("a failing SDK result surfaces as a venue error", async () => {
    const req = await request();
    const sdk = { swaps: { isAllowanceValid: async () => ({ ok: true as const, value: true }), createLimitOrder: async () => ({ ok: false as const, error: { message: "solver down" } }) } } as unknown as SodaxSdkLikeForTests;
    await expect(createSdkSodaxGateway(parseEnv({}), { sdk, walletProvider: fakeWallet() }).submit(req)).rejects.toThrow(/solver down/);
  });
});

describe("arming conditional takes through the API", () => {
  it("mainnet SODAX asset, plain price entry: native limit order, submitted as a dry run (nothing reaches the gateway)", async () => {
    const w = world();
    const res = await w.arm({ ...HBAR_DIP, expiresAt: new Date(NOW + 3_600_000).toISOString() });
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({ armed: true, spec: { pair: "HBAR/USD", op: "<", level: 0.05 } });
    const row = (await w.store.get(res.json.takeId))!;
    expect(row).toMatchObject({ mechanism: "sodax_limit", state: "armed", intentStatus: "pending" });
    expect(row.intentId?.startsWith(DRY_RUN_INTENT_PREFIX)).toBe(true);
    expect(row.intent).toMatchObject({ params: { limitOrder: true, deadline: "0" } });
    expect(w.gateway.submitted).toHaveLength(0);
    expect((await w.repo.getTake(res.json.takeId))?.status).toBe("armed");
  });

  it("with LIVE_TX=1 and a gateway, the limit order is submitted once", async () => {
    const w = world({ live: true });
    const res = await w.arm(HBAR_DIP);
    const row = (await w.store.get(res.json.takeId))!;
    expect(row).toMatchObject({ mechanism: "sodax_limit", intentId: "0xintent1" });
    expect(w.gateway.submitted).toHaveLength(1);
    expect(w.gateway.submitted[0]?.params).toMatchObject({ limitOrder: true, deadline: "0" });
  });

  it("a venue failure at submit time degrades to the price watcher instead of leaving the take unwatched", async () => {
    const w = world({ live: true });
    w.gateway.submit = async () => {
      throw new Error("no_wallet");
    };
    const res = await w.arm(HBAR_DIP);
    expect(await w.store.get(res.json.takeId)).toMatchObject({ mechanism: "watcher", state: "armed", detail: expect.stringContaining("limit order failed") });
  });

  it("breakouts, testnet and non-SODAX assets use the watcher", async () => {
    const w = world();
    const up = await w.arm({ ...HBAR_DIP, op: ">" });
    expect((await w.store.get(up.json.takeId))?.mechanism).toBe("watcher");
    const sauce = await w.arm({ asset: "SAUCE", op: "<", price: 0.01, amountUsd: 20 });
    expect((await w.store.get(sauce.json.takeId))?.mechanism).toBe("watcher");
    const tn = world({ network: "testnet" });
    const t1 = await tn.arm(HBAR_DIP);
    expect((await tn.store.get(t1.json.takeId))?.mechanism).toBe("watcher");
  });

  it("validates the spec: one of asset/pair, a future expiry, a positive level", async () => {
    const w = world();
    expect((await w.arm({ ...HBAR_DIP, pair: "HBAR/USD" })).status).toBe(400);
    expect((await w.arm({ asset: "HBAR", op: "<", price: 0, amountUsd: 50 })).status).toBe(400);
    expect((await w.arm({ ...HBAR_DIP, expiresAt: new Date(NOW - 1000).toISOString() })).status).toBe(400);
    expect((await w.arm({ ...HBAR_DIP, op: "=" })).status).toBe(400);
    expect((await w.arm({ pair: "hbar/usd", op: "<", price: 1, amountUsd: 5 })).status).toBe(400);
  });

  it("armConditionalTake is callable directly (X bot path) and carries source and post id", async () => {
    const w = world({ network: "testnet" });
    const out = await armConditionalTake({ service: createServiceFor(w), clock: w.clock }, { userId: "default", pair: "HBAR/USD", op: "<", price: 0.04, amountUsd: 10, source: "x", postId: "1850000000000000001" });
    expect(out.armed).toBe(true);
    expect((await w.repo.getTake(out.takeId))).toMatchObject({ source: "x", status: "armed", intake: { condition: { pair: "HBAR/USD", op: "<", level: 0.04 } } });
  });

  describe("Skeptic review (N6)", () => {
    const wrongSign = { kind: "wrong_sign_leg", severity: "high", legId: "leg1", detail: "leg1 loses if HBAR rises" };
    const sizing = { kind: "sizing", severity: "medium", detail: "too large for the pool" };
    const rebut = { responses: [{ index: 0, stance: "rebut", rationale: "caps handle it" }] };
    const skepticWith = (objects: unknown[]): SkepticPort => createSkeptic({ llm: createMockLlm({ objects }), hcs: createMockHcsPublisher(), fade: false, fadeStore: createMemoryFadeStore() });
    const input = { userId: "default", pair: "HBAR/USD", op: "<" as const, price: 0.04, amountUsd: 10 };
    const fromX = { ...input, source: "x" as const, postId: "185000000000000001" };

    it("a blocked proposal is not armed: the result says so (typed), the take stays a draft", async () => {
      const w = world({ network: "testnet" });
      const service = createServiceFor(w, skepticWith([{ objections: [wrongSign] }, { responses: [{ index: 0, stance: "accept", rationale: "yes" }] }, { objections: [wrongSign] }]));
      const out = await armConditionalTake({ service, clock: w.clock }, fromX);
      expect(out).toMatchObject({ armed: false, skepticHold: { status: "blocked" }, outcome: { kind: "draft" } });
      expect(out.skepticHold?.message).toMatch(/Skeptic blocked/);
      expect((await w.repo.getTake(out.takeId))?.status).toBe("draft");
    });

    it("objections that need the owner hold the arm; the app can acknowledge, an X mention cannot in advance", async () => {
      const w = world({ network: "testnet" });
      const held = await armConditionalTake({ service: createServiceFor(w, skepticWith([{ objections: [sizing] }, rebut])), clock: w.clock }, { ...fromX, acknowledgeSkeptic: true });
      expect(held).toMatchObject({ armed: false, skepticHold: { status: "needs_confirmation" } });

      const w2 = world({ network: "testnet" });
      const app = await armConditionalTake(
        { service: createServiceFor(w2, skepticWith([{ objections: [sizing] }, rebut])), clock: w2.clock },
        { ...input, source: "app", acknowledgeSkeptic: true },
      );
      expect(app).toMatchObject({ armed: true });
      expect(app.skepticHold).toBeUndefined();
    });
  });

  it("lists armed triggers", async () => {
    const w = world();
    const a = await w.arm(HBAR_DIP);
    const res = await (await w.app.request("/takes/conditional")).json() as any;
    expect(res.triggers).toHaveLength(1);
    expect(res.triggers[0]).toMatchObject({ take: { id: a.json.takeId }, mechanism: "sodax_limit", state: "armed", condition: { pair: "HBAR/USD" } });
  });
});

function createServiceFor(w: World, skeptic?: SkepticPort) {
  return createTakeService({
    ...(skeptic ? { skeptic } : {}),
    repo: w.repo,
    executor: w.t.executor,
    events: w.t.events,
    hcs: w.t.deps.hcs,
    network: "testnet",
    liveTx: false,
    compileThesis: w.t.deps.compileThesis!,
    planBasket: w.t.deps.planBasket!,
    getProfile: async () => defaultProfile("default"),
    sanitize: sanitizeUntrusted,
    clock: w.clock,
    conditional: w.conditional,
  });
}

describe("cancelling", () => {
  it("cancels an armed limit order: the intent is cancelled, the take is rejected as cancelled and nothing fires", async () => {
    const w = world({ live: true });
    const a = await w.arm(HBAR_DIP);
    const res = await w.post(`/takes/${a.json.takeId}/cancel`);
    expect(res.status).toBe(200);
    expect(res.json.take).toMatchObject({ status: "rejected", displayStatus: "cancelled" });
    expect(w.gateway.cancelled).toEqual(["0xintent1"]);
    expect(await w.store.get(a.json.takeId)).toMatchObject({ state: "cancelled" });
    w.gateway.state = { state: "settled" };
    expect(await w.conditional.trackLimitOrders()).toEqual({});
    expect((await w.repo.getTake(a.json.takeId))?.status).toBe("rejected");
    // cancelling twice is a conflict
    expect((await w.post(`/takes/${a.json.takeId}/cancel`)).status).toBe(409);
  });

  it("a failed intent cancel keeps the take armed (the order may still fill)", async () => {
    const w = world({ live: true });
    const a = await w.arm(HBAR_DIP);
    w.gateway.failCancel = true;
    expect((await w.post(`/takes/${a.json.takeId}/cancel`)).status).toBeGreaterThanOrEqual(500);
    expect((await w.repo.getTake(a.json.takeId))?.status).toBe("armed");
    expect(await w.store.get(a.json.takeId)).toMatchObject({ state: "armed" });
  });

  it("only armed or pending takes can be cancelled", async () => {
    const w = world();
    const a = await w.arm(HBAR_DIP);
    await w.repo.setStatus(a.json.takeId, "open");
    expect((await w.post(`/takes/${a.json.takeId}/cancel`)).status).toBe(409);
  });

  it("exiting an armed take also cancels its limit order", async () => {
    const w = world({ live: true });
    const a = await w.arm(HBAR_DIP);
    await w.app.request(`/takes/${a.json.takeId}/exit`, { method: "POST" });
    expect(w.gateway.cancelled).toEqual(["0xintent1"]);
    expect(await w.store.get(a.json.takeId)).toMatchObject({ state: "cancelled" });
  });
});

describe("SODAX limit order tracking", () => {
  it("a fill opens the take exactly once, even when passes run concurrently", async () => {
    const w = world({ live: true });
    const a = await w.arm(HBAR_DIP);
    expect(await w.conditional.trackLimitOrders()).toEqual({ [a.json.takeId]: "waiting" });
    w.gateway.state = { state: "settled", txHashes: ["0xfill"] };
    const outcomes = await Promise.all([w.conditional.trackLimitOrders(), w.conditional.trackLimitOrders(), w.conditional.trackLimitOrders()]);
    const results = outcomes.map((o) => o[a.json.takeId]);
    expect(results.filter((r) => r === "filled")).toHaveLength(1);
    const take = (await w.repo.getTake(a.json.takeId))!;
    expect(take.status).toBe("open");
    expect(take.intake.condition).toBeUndefined();
    expect(await w.store.get(a.json.takeId)).toMatchObject({ state: "fired", intentStatus: "settled" });
    expect(w.t.events.history.get(a.json.takeId)?.filter((e) => e.kind === "take_status" && e.status === "open")).toHaveLength(1);
    expect(await w.conditional.trackLimitOrders()).toEqual({});
  });

  it("a failed intent rejects the take", async () => {
    const w = world({ live: true });
    const a = await w.arm(HBAR_DIP);
    w.gateway.state = { state: "failed", detail: "solver reported FAILED" };
    expect(await w.conditional.trackLimitOrders()).toEqual({ [a.json.takeId]: "failed" });
    expect(await w.repo.getTake(a.json.takeId)).toMatchObject({ status: "rejected", intake: { rejectedReason: "solver reported FAILED" } });
  });

  it("expiry cancels the intent and expires the take; a failed cancel is retried next pass", async () => {
    const w = world({ live: true });
    const a = await w.arm({ ...HBAR_DIP, expiresAt: new Date(NOW + 60_000).toISOString() });
    expect(await w.conditional.trackLimitOrders()).toEqual({ [a.json.takeId]: "waiting" });
    w.clock.advance(61_000);
    w.gateway.failCancel = true;
    expect(await w.conditional.trackLimitOrders()).toEqual({ [a.json.takeId]: "cancel_failed" });
    expect((await w.repo.getTake(a.json.takeId))?.status).toBe("armed");
    w.gateway.failCancel = false;
    expect(await w.conditional.trackLimitOrders()).toEqual({ [a.json.takeId]: "expired" });
    expect(w.gateway.cancelled).toEqual(["0xintent1"]);
    expect((await w.repo.getTake(a.json.takeId))?.status).toBe("expired");
    expect(await w.store.get(a.json.takeId)).toMatchObject({ state: "expired" });
  });

  it("a dry-run order never fills", async () => {
    const w = world();
    const a = await w.arm(HBAR_DIP);
    w.gateway.state = { state: "settled" };
    expect(await w.conditional.trackLimitOrders()).toEqual({ [a.json.takeId]: "waiting" });
    expect((await w.repo.getTake(a.json.takeId))?.status).toBe("armed");
  });
});

describe("watcher triggers for conditional takes", () => {
  function watching(options: { expiresAt?: string } = {}) {
    const w = world({ network: "testnet" });
    const store: TriggerStore = {
      listArmed: async () => {
        const out: string[] = [];
        for (const t of await w.repo.listTakes("default", { status: "armed", limit: 50 })) if ((await w.store.get(t.id))?.mechanism !== "sodax_limit") out.push(t.id);
        return out;
      },
      claim: (() => {
        const seen = new Set<string>();
        return async (key: string) => (seen.has(key) ? false : (seen.add(key), true));
      })(),
    };
    const triggers = startEntryTriggers({
      repo: w.repo, store, prices: w.prices, executor: w.t.executor, events: w.t.events,
      getProfile: async () => defaultProfile("default"), liveTx: false, clock: w.clock, intervalMs: 3_600_000,
    });
    return { w, triggers, arm: () => w.arm({ ...HBAR_DIP, ...(options.expiresAt ? { expiresAt: options.expiresAt } : {}) }) };
  }

  it("fires exactly once when concurrent ticks all see the crossed price", async () => {
    const { w, triggers, arm } = watching();
    const a = await arm();
    w.prices.set("HBAR/USD", 0.049);
    const outcomes = await Promise.all([triggers.tickOnce(), triggers.tickOnce(), triggers.tickOnce(), triggers.tickOnce()]);
    expect(outcomes.map((o) => o[a.json.takeId]).filter((o) => o === "executed")).toHaveLength(1);
    expect(w.t.executor.executed).toEqual([{ takeId: a.json.takeId, dryRun: true }]);
    expect(await triggers.tickOnce()).toEqual({});
    expect(w.t.executor.executed).toHaveLength(1);
    await triggers.stop();
  });

  it("ignores a stale price and an unmet condition", async () => {
    const { w, triggers, arm } = watching();
    const a = await arm();
    w.prices.set("HBAR/USD", 0.049);
    w.clock.advance(10 * 60_000); // the tick is now 10 minutes old
    expect(await triggers.tickOnce()).toEqual({ [a.json.takeId]: "stale" });
    w.prices.set("HBAR/USD", 0.06);
    expect(await triggers.tickOnce()).toEqual({ [a.json.takeId]: "waiting" });
    expect(w.t.executor.executed).toHaveLength(0);
    await triggers.stop();
  });

  it("expires instead of firing once the window has passed", async () => {
    const { w, triggers, arm } = watching({ expiresAt: new Date(NOW + 60_000).toISOString() });
    const a = await arm();
    w.clock.advance(61_000);
    w.prices.set("HBAR/USD", 0.04);
    expect(await triggers.tickOnce()).toEqual({ [a.json.takeId]: "expired" });
    expect((await w.repo.getTake(a.json.takeId))?.status).toBe("expired");
    expect(w.t.executor.executed).toHaveLength(0);
    await triggers.stop();
  });

  it("a cancelled take never fires", async () => {
    const { w, triggers, arm } = watching();
    const a = await arm();
    expect((await w.post(`/takes/${a.json.takeId}/cancel`)).status).toBe(200);
    w.prices.set("HBAR/USD", 0.01);
    expect(await triggers.tickOnce()).toEqual({});
    expect(w.t.executor.executed).toHaveLength(0);
    await triggers.stop();
  });
});
