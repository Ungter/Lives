import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { inspectHederaTransaction } from "@x402/hedera";
import { createMockHcsPublisher } from "../hcs/mock.js";
import { fakePrices } from "../policy/fixtures.js";
import { createX402Client, endpointOf, valueOf, type X402ClientDeps } from "./client.js";
import { FEE_PAYER, NEWS_URL, PAYEE, PAYER, START_MS, TAKE_A, TAKE_B, TESTNET_USDC, createFakeSeller, offlineSigner, policyKit, x402Env, type SellerOptions } from "./testkit.js";
import type { X402Result } from "./types.js";

const USD_001 = "10000"; // 0.01 USDC

function setup(opts: { live?: boolean; seller?: SellerOptions; kit?: Parameters<typeof policyKit>[0]; client?: Partial<X402ClientDeps>; env?: Record<string, string>; signer?: boolean } = {}) {
  const kit = policyKit(opts.kit);
  const seller = createFakeSeller(opts.seller);
  const hcs = createMockHcsPublisher();
  const signer = offlineSigner();
  const client = createX402Client({
    env: x402Env({ LIVE_TX: opts.live ? "1" : "0", ...(opts.env ?? {}) }),
    policy: kit.policy,
    hcs,
    clock: kit.clock,
    prices: fakePrices(kit.clock),
    fetchImpl: seller.fetchImpl,
    ...(opts.signer === false ? {} : { signer }),
    ...(opts.client ?? {}),
  });
  return { ...kit, seller, hcs, signer, client };
}

const rules = (r: X402Result): string[] => (r.kind === "denied" ? r.decision.reasons.filter((x) => x.severity === "block").map((x) => x.rule) : []);

describe("dry-run (the default)", () => {
  it("parses the 402, evaluates the policy and returns payment_required_dry_run without signing, paying or recording", async () => {
    const t = setup({ live: false });
    const res = await t.client.fetch(NEWS_URL, { takeId: TAKE_A });
    expect(res.kind).toBe("payment_required_dry_run");
    if (res.kind !== "payment_required_dry_run") return;
    expect(res.quote).toMatchObject({ symbol: "USDC", assetId: TESTNET_USDC, amount: USD_001, usd: 0.01, payTo: PAYEE, network: "hedera:testnet", endpoint: NEWS_URL });
    expect(res.decision.outcome).toBe("allow");
    expect(t.client.live).toBe(false);
    expect(t.signer.calls).toBe(0);
    expect(t.seller.requests).toEqual([{ path: "/news", paid: false }]);
    expect(t.store.entries).toHaveLength(0);
    expect(t.hcs.published).toHaveLength(0);
    expect(t.decisions).toEqual([{ stage: "postNormalize", outcome: "allow", rules: [] }]);
  });

  it("LIVE_TX=1 can still be forced back to a dry-run, and LIVE_TX=1 without a signer pays nothing", async () => {
    const forced = setup({ live: true, client: { dryRun: true } });
    expect((await forced.client.fetch(NEWS_URL)).kind).toBe("payment_required_dry_run");
    expect(forced.seller.paidCount).toBe(0);
    const unsigned = setup({ live: true, signer: false });
    const res = await unsigned.client.fetch(NEWS_URL);
    expect(res).toMatchObject({ kind: "unsupported" });
    expect(unsigned.seller.paidCount).toBe(0);
  });

  it("a refusal is reported as denied even in a dry-run", async () => {
    const t = setup({ live: false, seller: { amount: "100000" } }); // $0.10 > per-request cap $0.05
    const res = await t.client.fetch(NEWS_URL);
    expect(res.kind).toBe("denied");
    expect(rules(res)).toEqual(["x402_per_request_cap"]);
  });
});

describe("what is acceptable", () => {
  it("passes a non-402 answer through, does not follow redirects, and refuses odd URLs", async () => {
    const t = setup({ live: true });
    expect(await t.client.fetch("http://localhost/free")).toMatchObject({ kind: "free", status: 200, json: { items: [{ title: "free headline" }] } });
    expect(await t.client.fetch("http://localhost/redirect")).toMatchObject({ kind: "free", status: 302 });
    expect(await t.client.fetch("http://example.com/news")).toMatchObject({ kind: "unsupported", reason: expect.stringContaining("https") });
    expect(await t.client.fetch("https://user:pw@example.com/news")).toMatchObject({ kind: "unsupported", reason: expect.stringContaining("credentials") });
    expect(await t.client.fetch("not a url")).toMatchObject({ kind: "unsupported" });
    expect(t.seller.paidCount).toBe(0);
  });

  it("only contacts allowed origins", async () => {
    const t = setup({ client: { allowedOrigins: ["https://news.example"] } });
    expect(await t.client.fetch(NEWS_URL)).toMatchObject({ kind: "unsupported", reason: expect.stringContaining("not an allowed") });
    expect(t.seller.requests).toHaveLength(0);
  });

  it("refuses other networks, unknown assets, v1 bodies, other transfer methods, missing fee payer and bad amounts", async () => {
    for (const seller of [
      { network: "hedera:mainnet" },
      { asset: "0.0.999999" },
      { version: 1 as const },
      { extra: { assetTransferMethod: "transferExecutor" } },
      { extra: null },
      { amount: "0" },
      { amount: "1e3" },
      { payTo: "not-an-account" },
    ]) {
      const t = setup({ live: true, seller });
      const res = await t.client.fetch(NEWS_URL);
      expect(res.kind, JSON.stringify(seller)).toBe("unsupported");
      expect(t.signer.calls).toBe(0);
    }
  });

  it("values HBAR options with the oracle price and refuses them without one", async () => {
    const seller = { asset: "0.0.0", amount: "5000000" }; // 0.05 HBAR at $0.20 = $0.01
    const priced = setup({ live: false, seller });
    const res = await priced.client.fetch(NEWS_URL);
    expect(res).toMatchObject({ kind: "payment_required_dry_run", quote: { symbol: "HBAR", assetId: "0.0.0" } });
    expect(res.kind === "payment_required_dry_run" && res.quote.usd).toBeCloseTo(0.01, 10);
    const unpriced = setup({ live: false, seller, client: { prices: undefined } });
    expect((await unpriced.client.fetch(NEWS_URL)).kind).toBe("unsupported");
    // a stale oracle tick is not a price
    const t = setup({ live: false, seller });
    t.clock.advance(10 * 60_000);
    const stale = { latest: async () => ({ pair: "HBAR/USD", price: 0.2, confidence: 0, publishTime: Math.floor(START_MS / 1000), source: "mock" as const }), subscribe: () => () => undefined };
    expect(await valueOf({ env: x402Env(), prices: stale, clock: t.clock }, "testnet", "0.0.0", 1n)).toBeUndefined();
  });

  it("picks the cheapest of several options", async () => {
    const hbarCheaper = setup({ live: true, seller: { amount: "100000", alsoAccept: [{ asset: "0.0.0", amount: "5000000" }] } }); // $0.10 USDC vs $0.01 HBAR
    const res = await hbarCheaper.client.fetch(NEWS_URL);
    expect(res).toMatchObject({ kind: "paid", payment: { token: "HBAR" } });
    const usdcCheaper = setup({ live: false, seller: { amount: "10000", alsoAccept: [{ asset: "0.0.0", amount: "100000000" }] } });
    expect(await usdcCheaper.client.fetch(NEWS_URL)).toMatchObject({ kind: "payment_required_dry_run", quote: { symbol: "USDC" } });
    expect(endpointOf(new URL("https://a.example/p?key=secret#f"))).toBe("https://a.example/p");
  });
});

describe("live payments", () => {
  it("signs the transfer offline, retries with PAYMENT-SIGNATURE and books spend, row-less record, HCS envelope and cost", async () => {
    const t = setup({ live: true });
    const res = await t.client.fetch(NEWS_URL, { takeId: TAKE_A });
    expect(res.kind).toBe("paid");
    if (res.kind !== "paid") return;
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ items: [{ title: "Paid headline" }] });
    expect(t.signer.calls).toBe(1);
    expect(t.seller.requests.map((r) => r.paid)).toEqual([false, true]);

    // what was sent to the seller: a partially signed TransferTransaction debiting the operator and crediting the payee, nothing else
    const sent = t.seller.requests[1]!.payload!;
    expect(sent.accepted).toMatchObject({ amount: USD_001, payTo: PAYEE, asset: TESTNET_USDC });
    const tx = inspectHederaTransaction((sent.payload as { transaction: string }).transaction);
    expect(tx).toMatchObject({ hasNonTransferOperations: false, transactionIdAccountId: FEE_PAYER });
    expect(tx.tokenTransfers[TESTNET_USDC]).toEqual(expect.arrayContaining([{ accountId: PAYER, amount: `-${USD_001}` }, { accountId: PAYEE, amount: USD_001 }]));

    expect(res.payment).toMatchObject({ direction: "buy", takeId: TAKE_A, status: "settled", token: "USDC", usd: 0.01, txId: `${FEE_PAYER}@1800000000.000000001`, payer: PAYER, hcsSeq: 1 });
    expect(res.cost).toEqual({ amount: USD_001, token: "USDC", txId: `${FEE_PAYER}@1800000000.000000001`, usd: 0.01, endpoint: NEWS_URL });
    expect(t.store.entries).toEqual([{ takeId: TAKE_A, usd: 0.01, asset: "x402.USDC", kind: "data", txId: `${FEE_PAYER}@1800000000.000000001`, tsMs: START_MS }]);
    const [envelope] = t.hcs.ofType("X402_PAYMENT");
    expect(envelope).toMatchObject({ takeId: TAKE_A, refs: { txs: [`${FEE_PAYER}@1800000000.000000001`] }, body: { kind: "x402_payment", direction: "buy", endpoint: NEWS_URL, amount: USD_001, token: "USDC", usd: 0.01, payTo: PAYEE, status: "settled" } });
  });

  it("never records the query string (API keys) in the endpoint", async () => {
    const t = setup({ live: true });
    const res = await t.client.fetch(`${NEWS_URL}?apikey=SECRET&symbols=HBAR`);
    expect(res.kind).toBe("paid");
    expect(JSON.stringify(t.hcs.published)).not.toContain("SECRET");
    expect(res.kind === "paid" && res.payment.endpoint).toBe(NEWS_URL);
  });

  it("a rejected payment costs nothing and records nothing", async () => {
    const t = setup({ live: true, seller: { outcome: "reject" } });
    const res = await t.client.fetch(NEWS_URL, { takeId: TAKE_A });
    expect(res).toMatchObject({ kind: "payment_failed", indeterminate: false, status: 402 });
    expect(t.store.entries).toHaveLength(0);
    expect(t.hcs.published).toHaveLength(0);
    const failed = setup({ live: true, seller: { outcome: "fail-settle" } });
    expect(await failed.client.fetch(NEWS_URL)).toMatchObject({ kind: "payment_failed", indeterminate: false, reason: "transaction_failed" });
    expect(failed.store.entries).toHaveLength(0);
  });

  it("no answer after paying is indeterminate: it counts against the caps and is on the books", async () => {
    const t = setup({ live: true, seller: { outcome: "drop" } });
    const res = await t.client.fetch(NEWS_URL, { takeId: TAKE_A });
    expect(res).toMatchObject({ kind: "payment_failed", indeterminate: true, payment: { status: "indeterminate" } });
    expect(res.kind === "payment_failed" && res.payment?.txId).toMatch(/^0\.0\.6000@/);
    expect(t.store.entries).toHaveLength(1);
    expect(t.hcs.ofType("X402_PAYMENT")).toHaveLength(1);
  });

  it("a 2xx without a settlement header is unconfirmed but still booked", async () => {
    const t = setup({ live: true, seller: { outcome: "none" } });
    const res = await t.client.fetch(NEWS_URL, { takeId: TAKE_A });
    expect(res).toMatchObject({ kind: "paid", payment: { status: "unconfirmed" } });
    expect(t.store.entries).toHaveLength(1);
  });

  it("an HBAR payment is valued at the oracle price and recorded as x402.HBAR", async () => {
    const t = setup({ live: true, seller: { asset: "0.0.0", amount: "5000000" } });
    const res = await t.client.fetch(NEWS_URL, { takeId: TAKE_A });
    expect(res.kind).toBe("paid");
    expect(t.store.entries[0]).toMatchObject({ asset: "x402.HBAR", kind: "data" });
    expect(t.store.entries[0]!.usd).toBeCloseTo(0.01, 10);
  });
});

describe("caps", () => {
  it("per-take budget: payments stop when the next one would exceed it, other takes are unaffected", async () => {
    const t = setup({ live: true, kit: { x402Caps: { perTakeUsd: 0.03 } } });
    for (let i = 0; i < 3; i++) expect((await t.client.fetch(NEWS_URL, { takeId: TAKE_A })).kind).toBe("paid");
    const fourth = await t.client.fetch(NEWS_URL, { takeId: TAKE_A });
    expect(fourth.kind).toBe("denied");
    expect(rules(fourth)).toEqual(["x402_take_budget"]);
    expect(t.seller.paidCount).toBe(3);
    expect(t.signer.calls).toBe(3);
    expect((await t.client.fetch(NEWS_URL, { takeId: TAKE_B })).kind).toBe("paid");
  });

  it("daily cap: denied when the day is used up, allowed again 24 h later", async () => {
    const t = setup({ live: true, kit: { x402Caps: { perDayUsd: 0.025 } } });
    expect((await t.client.fetch(NEWS_URL, { takeId: TAKE_A })).kind).toBe("paid");
    expect((await t.client.fetch(NEWS_URL, { takeId: TAKE_B })).kind).toBe("paid");
    const third = await t.client.fetch(NEWS_URL);
    expect(rules(third)).toEqual(["x402_daily_cap"]);
    t.clock.advance(24 * 3600_000 + 1);
    expect((await t.client.fetch(NEWS_URL)).kind).toBe("paid");
  });

  it("the profile's data caps apply too and the lower of profile and env wins", async () => {
    const profileLower = setup({ live: false, kit: { profileCaps: { dataPerRequestUsd: 0.005 }, x402Caps: { perRequestUsd: 0.05 } } });
    expect(rules(await profileLower.client.fetch(NEWS_URL))).toEqual(["x402_per_request_cap"]);
    const envLower = setup({ live: false, kit: { profileCaps: { dataPerRequestUsd: 0.05 }, x402Caps: { perRequestUsd: 0.005 } } });
    expect(rules(await envLower.client.fetch(NEWS_URL))).toEqual(["x402_per_request_cap"]);
    const profileTake = setup({ live: true, kit: { profileCaps: { dataPerTakeUsd: 0.01 } } });
    expect((await profileTake.client.fetch(NEWS_URL, { takeId: TAKE_A })).kind).toBe("paid");
    expect(rules(await profileTake.client.fetch(NEWS_URL, { takeId: TAKE_A }))).toEqual(["x402_take_budget"]);
  });

  it("trading spend does not eat the data budget and vice versa", async () => {
    const t = setup({ live: true, kit: { x402Caps: { perDayUsd: 0.01 } } });
    await t.engine.recordSpend({ usd: 400, kind: "trade", asset: "USDC" });
    await t.engine.recordSpend({ usd: 4, kind: "data", asset: "X_API" });
    expect((await t.client.fetch(NEWS_URL)).kind).toBe("paid");
    expect(await t.engine.remainingDailyUsd()).toBe(100); // x402 spend is not trade spend
  });

  it("endpoint allowlist in the engine: an origin that is not configured is refused", async () => {
    const t = setup({ live: false, kit: { origins: ["https://news.example"] } });
    expect(rules(await t.client.fetch(NEWS_URL))).toEqual(["x402_endpoint_not_allowed"]);
    const none = setup({ live: false, kit: { origins: [] } });
    expect(rules(await none.client.fetch(NEWS_URL))).toEqual(["x402_endpoint_not_allowed"]);
  });

  it("concurrent requests cannot jointly exceed a budget that only some fit under", async () => {
    const t = setup({ live: true, kit: { x402Caps: { perTakeUsd: 0.03 } } });
    const results = await Promise.all(Array.from({ length: 6 }, () => t.client.fetch(NEWS_URL, { takeId: TAKE_A })));
    expect(results.filter((r) => r.kind === "paid")).toHaveLength(3);
    expect(results.filter((r) => r.kind === "denied")).toHaveLength(3);
    expect(t.seller.paidCount).toBe(3);
    expect(t.store.entries.reduce((s, e) => s + e.usd, 0)).toBeCloseTo(0.03, 10);
  });

  it("a policy engine that throws fails closed", async () => {
    const t = setup({ live: true, client: { policy: { evaluate: async () => Promise.reject(new Error("boom")), recordSpend: async () => undefined } } });
    const res = await t.client.fetch(NEWS_URL);
    expect(rules(res)).toEqual(["engine_error"]);
    expect(t.signer.calls).toBe(0);
  });

  it("a payment without a USD value is refused by the rule", async () => {
    const t = setup({});
    const d = await t.engine.evaluate("postNormalize", { network: "testnet", actor: "agent", params: { kind: "x402", payTo: PAYEE, endpoint: NEWS_URL } });
    expect(d.outcome).toBe("deny");
    expect(d.reasons.map((r) => r.rule)).toContain("x402_usd_unavailable");
    const badPayee = await t.engine.evaluate("postNormalize", { network: "testnet", actor: "agent", usdValue: 0.01, params: { kind: "x402", payTo: "0xabc", endpoint: NEWS_URL } });
    expect(badPayee.reasons.map((r) => r.rule)).toContain("x402_payee_invalid");
    const wrongNetwork = await t.engine.evaluate("postNormalize", { network: "mainnet", actor: "agent", usdValue: 0.01, params: { kind: "x402", payTo: PAYEE, endpoint: NEWS_URL } });
    expect(wrongNetwork.reasons.map((r) => r.rule)).toContain("network_binding");
  });
});

describe("property: the caps hold for any sequence of prices", () => {
  it("booked x402 spend never exceeds the per-take or the daily cap, and every refusal is explained", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 1, max: 80_000 }), { minLength: 1, maxLength: 14 }),
        fc.integer({ min: 1, max: 60 }),
        fc.integer({ min: 1, max: 100 }),
        async (amounts, takeCapCents, dayCapCents) => {
          const perTakeUsd = takeCapCents / 100;
          const perDayUsd = dayCapCents / 100;
          let i = 0;
          const t = setup({ live: true, seller: { amount: () => String(amounts[i++ % amounts.length]) }, kit: { x402Caps: { perTakeUsd, perDayUsd, perRequestUsd: 0.05 } } });
          for (let n = 0; n < amounts.length; n++) {
            const res = await t.client.fetch(NEWS_URL, { takeId: TAKE_A });
            expect(["paid", "denied"]).toContain(res.kind);
            if (res.kind === "denied") expect(rules(res).length).toBeGreaterThan(0);
            const spent = t.store.entries.reduce((s, e) => s + e.usd, 0);
            expect(spent).toBeLessThanOrEqual(Math.min(perTakeUsd, perDayUsd) + 1e-9);
            for (const e of t.store.entries) expect(e.usd).toBeLessThanOrEqual(0.05 + 1e-9);
          }
        },
      ),
      { numRuns: 25 },
    );
  });
});
