import { PrivateKey } from "@hiero-ledger/sdk";
import { Hono } from "hono";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import { createStocksApi, registerStocksRoutes } from "../api/stocks-routes.js";
import { ApiError, errorResponse } from "../api/errors.js";
import { getCatalog } from "../catalog/index.js";
import { createManualClock } from "../lib/clock.js";
import { hederaPrefixedMessage, type AccountKey } from "../lib/hedera-signature.js";
import type { MirrorAccount } from "../lib/mirror.js";
import { createPolicyEngine } from "../policy/index.js";
import { FIXTURE_ROUTER, fakePrices, fixtureCatalog, testProfile } from "../policy/fixtures.js";
import type { PriceSource, VenueAdapter } from "../shared/ports.js";
import type { Catalog, PriceTick } from "../shared/schemas.js";
import {
  BLOCKED_STOCK_JURISDICTIONS,
  STOCK_JURISDICTION_BLOCK_REASONS,
  STOCK_MIN_RISK_DIAL,
  StockEligibilityError,
  applyStockMinimum,
  attestStocksEligibility,
  attestationText,
  checkEquityEntitlement,
  createMemoryEligibilityStore,
  createSodaxStockQuoter,
  discoverSodaxStocks,
  evaluateStockAccess,
  isStocksEligible,
  renderStocksModule,
  revokeStocksEligibility,
  stockFeedIds,
  withStockPrices,
  type StockGate,
} from "./index.js";

const owner = privateKeyToAccount(`0x${"07".repeat(32)}`);
const stranger = privateKeyToAccount(`0x${"08".repeat(32)}`);
const clock = createManualClock(1_800_000_000_000);

// --- the deterministic gate (exhaustive) ----------------------------------------------------------------------------------------------
describe("evaluateStockAccess", () => {
  const gate = (enabled: boolean, eligible: boolean | "throws"): StockGate => ({
    enabled,
    eligible: () => {
      if (eligible === "throws") throw new Error("db down");
      return eligible;
    },
  });

  it("is exhaustive over enabled x eligible x selling x stocks", async () => {
    for (const enabled of [false, true])
      for (const eligible of [false, true, "throws"] as const)
        for (const selling of [undefined, "TSLA", "AAPL"])
          for (const stocks of [[], ["TSLA"], ["TSLA", "AAPL"], ["tsla"]]) {
            const v = await evaluateStockAccess({ stocks, sellingStock: selling, userId: "u", gate: gate(enabled, eligible) });
            const gated = [...new Set(stocks.map((s) => s.toUpperCase()))].filter((s) => s !== selling);
            const expected = gated.length === 0 ? "allow" : !enabled ? "stocks_disabled" : eligible === true ? "allow" : "stocks_not_eligible";
            expect(v.allowed ? "allow" : v.rule, JSON.stringify({ enabled, eligible, selling, stocks })).toBe(expected);
          }
  });

  it("denies every stock when no gate is configured (fail closed)", async () => {
    expect((await evaluateStockAccess({ stocks: ["NVDA"], userId: "u", gate: undefined })).rule).toBe("stocks_disabled");
  });

  it("property: with the feature off nothing but a held-stock sale passes", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.constantFrom("TSLA", "AAPL", "NVDA", "SPY"), { maxLength: 4 }), fc.boolean(), async (stocks, eligible) => {
        const v = await evaluateStockAccess({ stocks, userId: "u", gate: gate(false, eligible) });
        expect(v.allowed).toBe(stocks.length === 0);
      }),
    );
  });
});

// --- eligibility + signed attestation -------------------------------------------------------------------------------------------------
const WALLET = "0.0.11706354";
const walletPriv = PrivateKey.generateECDSA();
const walletKey: AccountKey = { _type: "ECDSA_SECP256K1", key: walletPriv.publicKey.toStringRaw() };
/** SignatureMap { sigPair: [ { pubKeyPrefix, <field> sig } ] } as hedera_signMessage returns it. */
function signatureMap(sig: Uint8Array, field: 3 | 6): Buffer {
  const pair = Buffer.concat([Buffer.from([0x0a, 0x02, 0xab, 0xcd]), Buffer.from([(field << 3) | 2, sig.length]), sig]);
  return Buffer.concat([Buffer.from([0x0a, pair.length]), pair]);
}
/** What HashPack returns for hedera_signMessage over the attestation text (base64 SignatureMap). */
const walletSign = (userId: string, jurisdiction: string, key: PrivateKey = walletPriv, encoding: "base64" | "hex" = "base64") =>
  signatureMap(key.sign(hederaPrefixedMessage(attestationText(userId, jurisdiction))), key.type === "ED25519" ? 3 : 6).toString(encoding);
const linkedTo = (key: AccountKey | undefined = walletKey) => async (): Promise<{ accountId: string; key: AccountKey | undefined }> => ({ accountId: WALLET, key });

describe("stock eligibility attestation", () => {
  const sign = (userId: string, jurisdiction: string, who = owner) => who.signMessage({ message: attestationText(userId, jurisdiction) });

  it("refuses with STOCKS_ENABLED=0, with nothing to verify against (no wallet, no owner key), and without a signature", async () => {
    const store = createMemoryEligibilityStore();
    await expect(attestStocksEligibility({ store, enabled: false, clock, linkedWallet: linkedTo() }, { userId: "u", jurisdiction: "DE", ownerSig: walletSign("u", "DE") })).rejects.toMatchObject({ code: "stocks_disabled" });
    // presence-only is gone: any non-empty ownerSig without a wallet or an owner address is refused
    await expect(attestStocksEligibility({ store, enabled: true, clock }, { userId: "u", jurisdiction: "DE", ownerSig: "0x1" })).rejects.toMatchObject({ code: "wallet_not_linked" });
    await expect(attestStocksEligibility({ store, enabled: true, clock, linkedWallet: async () => undefined }, { userId: "u", jurisdiction: "DE", ownerSig: walletSign("u", "DE") })).rejects.toMatchObject({ code: "wallet_not_linked" });
    for (const ownerSig of [undefined, "  "])
      await expect(attestStocksEligibility({ store, enabled: true, clock, linkedWallet: linkedTo() }, { userId: "u", jurisdiction: "DE", ownerSig })).rejects.toMatchObject({ code: "owner_signature_required" });
    expect(await isStocksEligible({ store, enabled: true }, "u")).toBe(false);
  });

  it("accepts a hedera_signMessage SignatureMap by the linked wallet (base64, hex; ECDSA and ED25519)", async () => {
    const store = createMemoryEligibilityStore();
    const rec = await attestStocksEligibility({ store, enabled: true, clock, linkedWallet: linkedTo() }, { userId: "u", jurisdiction: "de", ownerSig: walletSign("u", "DE") });
    expect(rec).toMatchObject({ eligible: true, jurisdiction: "DE", signer: { kind: "wallet", accountId: WALLET } });
    expect(rec.attestationHash).toMatch(/^sha256:/);
    expect(await isStocksEligible({ store, enabled: true }, "u")).toBe(true);
    expect(await isStocksEligible({ store, enabled: false }, "u")).toBe(false); // the global switch wins
    await expect(attestStocksEligibility({ store, enabled: true, linkedWallet: linkedTo() }, { userId: "u", jurisdiction: "FR", ownerSig: walletSign("u", "FR", walletPriv, "hex") })).resolves.toMatchObject({ eligible: true });
    const ed = PrivateKey.generateED25519();
    const edKey = { _type: "ED25519", key: ed.publicKey.toStringRaw() };
    await expect(attestStocksEligibility({ store, enabled: true, linkedWallet: linkedTo(edKey) }, { userId: "u", jurisdiction: "FR", ownerSig: walletSign("u", "FR", ed) })).resolves.toMatchObject({ eligible: true });
  });

  it("rejects a signature by another key, over another jurisdiction or user, and an account key it cannot check", async () => {
    const store = createMemoryEligibilityStore();
    const deps = { store, enabled: true, clock, linkedWallet: linkedTo() };
    const attempt = (ownerSig: string, d = deps) => attestStocksEligibility(d, { userId: "u", jurisdiction: "DE", ownerSig });
    await expect(attempt(walletSign("u", "DE", PrivateKey.generateECDSA()))).rejects.toMatchObject({ code: "owner_signature_invalid" });
    await expect(attempt(walletSign("u", "FR"))).rejects.toMatchObject({ code: "owner_signature_invalid" });
    await expect(attempt(walletSign("someone-else", "DE"))).rejects.toMatchObject({ code: "owner_signature_invalid" });
    await expect(attempt("0xdeadbeef")).rejects.toMatchObject({ code: "owner_signature_invalid" });
    await expect(attempt(await sign("u", "DE"))).rejects.toMatchObject({ code: "owner_signature_invalid" }); // EIP-191 without STOCKS_OWNER_ADDRESS
    await expect(attempt(walletSign("u", "DE"), { ...deps, linkedWallet: async () => ({ accountId: WALLET, key: undefined }) })).rejects.toMatchObject({ code: "owner_signature_invalid" });
    await expect(attempt(walletSign("u", "DE"), { ...deps, linkedWallet: linkedTo({ _type: "ProtobufEncoded", key: "0a00" }) })).rejects.toMatchObject({ code: "owner_signature_invalid", message: expect.stringContaining("ProtobufEncoded") });
    expect(await store.get("u")).toBeUndefined();
  });

  it("verifies the EIP-191 signature against STOCKS_OWNER_ADDRESS (scripts / the operator), alongside the linked wallet", async () => {
    const store = createMemoryEligibilityStore();
    const deps = { store, enabled: true, clock, ownerAddress: owner.address };
    await expect(attestStocksEligibility(deps, { userId: "u", jurisdiction: "DE", ownerSig: await sign("u", "DE", stranger) })).rejects.toBeInstanceOf(StockEligibilityError);
    await expect(attestStocksEligibility(deps, { userId: "u", jurisdiction: "DE", ownerSig: undefined })).rejects.toMatchObject({ code: "owner_signature_required" });
    await expect(attestStocksEligibility(deps, { userId: "u", jurisdiction: "DE", ownerSig: "0xdeadbeef" })).rejects.toMatchObject({ code: "owner_signature_invalid" });
    // a signature over another jurisdiction's text does not carry over
    await expect(attestStocksEligibility(deps, { userId: "u", jurisdiction: "DE", ownerSig: await sign("u", "FR") })).rejects.toMatchObject({ code: "owner_signature_invalid" });
    const rec = await attestStocksEligibility(deps, { userId: "u", jurisdiction: "de", ownerSig: await sign("u", "DE") });
    expect(rec).toMatchObject({ eligible: true, jurisdiction: "DE", signer: { kind: "owner", address: owner.address } });
    // both keys configured: either signature passes
    const both = { ...deps, linkedWallet: linkedTo() };
    await expect(attestStocksEligibility(both, { userId: "u", jurisdiction: "FR", ownerSig: await sign("u", "FR") })).resolves.toMatchObject({ signer: { kind: "owner" } });
    await expect(attestStocksEligibility(both, { userId: "u", jurisdiction: "FR", ownerSig: walletSign("u", "FR") })).resolves.toMatchObject({ signer: { kind: "wallet" } });
  });

  it("rejects malformed jurisdictions and stores signed blocked ones (incl. CA, GB, CH) as ineligible", async () => {
    const store = createMemoryEligibilityStore();
    const linkedWallet = linkedTo();
    for (const j of ["", "C", "CHE", "1A", "U S"]) await expect(attestStocksEligibility({ store, enabled: true, linkedWallet }, { userId: "u", jurisdiction: j, ownerSig: "0x1" })).rejects.toMatchObject({ code: "invalid_jurisdiction" });
    expect(BLOCKED_STOCK_JURISDICTIONS).toEqual(expect.arrayContaining(["US", "CA", "GB", "CH"]));
    for (const j of BLOCKED_STOCK_JURISDICTIONS) {
      expect(STOCK_JURISDICTION_BLOCK_REASONS[j]).toBeTruthy();
      const r = await attestStocksEligibility({ store, enabled: true, linkedWallet }, { userId: "u", jurisdiction: j, ownerSig: walletSign("u", j) });
      expect(r.eligible).toBe(false);
      expect((await store.get("u"))?.jurisdiction).toBe(j);
    }
  });

  it("a later blocked attestation or a revoke withdraws eligibility; a failing store means not eligible", async () => {
    const store = createMemoryEligibilityStore();
    const deps = { store, enabled: true, linkedWallet: linkedTo() };
    await attestStocksEligibility(deps, { userId: "u", jurisdiction: "DE", ownerSig: walletSign("u", "DE") });
    expect(await isStocksEligible({ store, enabled: true }, "u")).toBe(true);
    await attestStocksEligibility(deps, { userId: "u", jurisdiction: "US", ownerSig: walletSign("u", "US") });
    expect(await isStocksEligible({ store, enabled: true }, "u")).toBe(false);
    await attestStocksEligibility(deps, { userId: "u", jurisdiction: "DE", ownerSig: walletSign("u", "DE") });
    await revokeStocksEligibility({ store }, "u");
    expect(await isStocksEligible({ store, enabled: true }, "u")).toBe(false);
    expect(await revokeStocksEligibility({ store }, "nobody")).toBeUndefined();
    const broken = { get: async () => Promise.reject(new Error("down")), put: async () => undefined };
    expect(await isStocksEligible({ store: broken, enabled: true }, "u")).toBe(false);
  });
});

// --- /profile/stocks-eligibility ------------------------------------------------------------------------------------------------------
describe("/profile/stocks-eligibility", () => {
  function app(options: { enabled?: boolean; ownerAddress?: string; account?: string; key?: AccountKey | null; mirrorFails?: boolean } = {}) {
    const mirror = {
      getAccount: async (id: string) => {
        if (options.mirrorFails) throw new Error("mirror down");
        return { account: id, key: options.key === null ? null : (options.key ?? walletKey) } as unknown as MirrorAccount;
      },
    };
    const stocks = createStocksApi({
      env: { STOCKS_ENABLED: options.enabled ?? true, STOCKS_OWNER_ADDRESS: options.ownerAddress as never },
      store: createMemoryEligibilityStore(),
      clock,
      mirror,
      linkedAccount: async () => options.account,
    });
    const hono = new Hono();
    hono.onError((err, c) => errorResponse(c, err));
    registerStocksRoutes(hono, { stocks, userOf: async () => "u" });
    const call = (method: string, body?: unknown, path = "/profile/stocks-eligibility") =>
      hono.request(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });
    return { call };
  }
  type ErrBody = { error: { code: string; details?: { reason?: string } } };

  it("403 wallet_not_linked without a linked wallet and without STOCKS_OWNER_ADDRESS", async () => {
    const r = await app().call("POST", { jurisdiction: "DE", ownerSig: walletSign("u", "DE") });
    expect(r.status).toBe(403);
    expect(((await r.json()) as ErrBody).error).toMatchObject({ code: "owner_signature_required", details: { reason: "wallet_not_linked" } });
  });

  it("GET reports the linked account, the blocked list and serves the exact text to sign", async () => {
    const a = app({ account: WALLET });
    expect(await (await a.call("GET")).json()).toMatchObject({ enabled: true, stocksEligible: false, linkedAccount: WALLET, ownerKey: false, blocked: expect.arrayContaining([{ code: "GB", reason: expect.stringContaining("United Kingdom") }]) });
    expect(await (await a.call("GET", undefined, "/profile/stocks-eligibility/attestation?jurisdiction=de")).json()).toEqual({ jurisdiction: "DE", text: attestationText("u", "DE"), blocked: false });
    expect(await (await a.call("GET", undefined, "/profile/stocks-eligibility/attestation?jurisdiction=US")).json()).toMatchObject({ blocked: true, reason: expect.stringContaining("US persons") });
    expect((await a.call("GET", undefined, "/profile/stocks-eligibility/attestation?jurisdiction=USA")).status).toBe(400);
  });

  it("accepts the linked wallet's SignatureMap, refuses another key (403), and DELETE withdraws", async () => {
    const a = app({ account: WALLET });
    const wrong = await a.call("POST", { jurisdiction: "DE", ownerSig: walletSign("u", "DE", PrivateKey.generateECDSA()) });
    expect(wrong.status).toBe(403);
    expect(((await wrong.json()) as ErrBody).error.details?.reason).toBe("owner_signature_invalid");
    expect((await a.call("POST", { jurisdiction: "DE" })).status).toBe(403);
    const ok = await a.call("POST", { jurisdiction: "DE", ownerSig: walletSign("u", "DE") });
    expect(ok.status).toBe(201);
    expect(await ok.json()).toMatchObject({ enabled: true, stocksEligible: true, signer: { kind: "wallet", accountId: WALLET }, record: { jurisdiction: "DE", eligible: true } });
    expect(await (await a.call("DELETE")).json()).toMatchObject({ stocksEligible: false });
  });

  it("accepts an EIP-191 attestation by STOCKS_OWNER_ADDRESS and refuses a stranger's", async () => {
    const a = app({ ownerAddress: owner.address });
    expect((await a.call("POST", { jurisdiction: "DE", ownerSig: await stranger.signMessage({ message: attestationText("u", "DE") }) })).status).toBe(403);
    const ok = await a.call("POST", { jurisdiction: "DE", ownerSig: await owner.signMessage({ message: attestationText("u", "DE") }) });
    expect(ok.status).toBe(201);
    expect(await ok.json()).toMatchObject({ stocksEligible: true, ownerKey: true, signer: { kind: "owner" } });
  });

  it("a signed blocked jurisdiction answers 201 but not eligible; bad bodies 400; feature off 409; mirror down 502", async () => {
    const a = app({ account: WALLET });
    const blocked = await a.call("POST", { jurisdiction: "CH", ownerSig: walletSign("u", "CH") });
    expect(blocked.status).toBe(201);
    expect(await blocked.json()).toMatchObject({ stocksEligible: false, record: { eligible: false, jurisdiction: "CH" }, reason: expect.stringContaining("Switzerland") });
    expect((await a.call("POST", { jurisdiction: "CHE", ownerSig: "0x1" })).status).toBe(400);
    expect((await a.call("POST", { jurisdiction: "DE", extra: 1 })).status).toBe(400);
    expect((await app({ enabled: false, account: WALLET }).call("POST", { jurisdiction: "DE", ownerSig: walletSign("u", "DE") })).status).toBe(409);
    expect((await app({ account: WALLET, mirrorFails: true }).call("POST", { jurisdiction: "DE", ownerSig: walletSign("u", "DE") })).status).toBe(502);
    expect((await app({ account: WALLET, key: null }).call("POST", { jurisdiction: "DE", ownerSig: walletSign("u", "DE") })).status).toBe(403);
    expect(ApiError).toBeDefined();
  });
});

// --- the policy engine's stock rule -----------------------------------------------------------------------------------------------------
describe("policy engine stock gate (preTool / postNormalize)", () => {
  const base = fixtureCatalog("mainnet");
  const catalog: Catalog = {
    ...base,
    assets: [...base.assets, { id: "TSLA", symbol: "TSLA", name: "Tesla", kind: "stock", decimals: 8, networks: ["mainnet"], tokenIds: { mainnet: "0.0.10840034" }, evmAddresses: {}, venues: ["sodax"], minRiskDial: STOCK_MIN_RISK_DIAL, tags: [] } as never],
  };
  function engine(gate: StockGate | undefined) {
    return createPolicyEngine({ network: "mainnet", profile: testProfile({ riskDial: 3 }), prices: fakePrices(clock, { "TSLA/USD": 250, "USDC/USD": 1, "HBAR/USD": 0.2 }), catalog, clock, allowedContracts: [FIXTURE_ROUTER], ...(gate ? { stocks: gate } : {}) });
  }
  const ctx = (params: Record<string, string>, over: { assets?: string[] } = {}) => ({
    network: "mainnet" as const,
    phase: "execute" as const,
    toolName: "sodax_swap_intent_tool",
    venue: "sodax" as const,
    action: "swap",
    actor: "agent" as const,
    params,
    ...over,
  });
  const buy = { assetIn: "USDC", assetOut: "TSLA", amountIn: "10000000" };
  const gates = {
    off: { enabled: false, eligible: () => true },
    ineligible: { enabled: true, eligible: () => false },
    eligible: { enabled: true, eligible: () => true },
  } satisfies Record<string, StockGate>;

  it("denies a stock buy when STOCKS_ENABLED=0, when the user is ineligible, and without any gate", async () => {
    const off = await engine(gates.off).evaluate("preTool", ctx(buy));
    expect(off.outcome).toBe("deny");
    expect(off.reasons.map((r) => r.rule)).toContain("stocks_disabled");
    const inel = await engine(gates.ineligible).evaluate("preTool", ctx(buy));
    expect(inel.outcome).toBe("deny");
    expect(inel.reasons.map((r) => r.rule)).toContain("stocks_not_eligible");
    expect((await engine(undefined).evaluate("preTool", ctx(buy))).reasons.map((r) => r.rule)).toContain("stocks_disabled");
  });

  it("denies when the stock is only referenced through ctx.assets or as the output side", async () => {
    const e = engine(gates.ineligible);
    expect((await e.evaluate("preTool", ctx({}, { assets: ["TSLA"] }))).reasons.map((r) => r.rule)).toContain("stocks_not_eligible");
    expect((await e.evaluate("preTool", ctx({ assetIn: "TSLA", assetOut: "USDC" }))).reasons.map((r) => r.rule)).toContain("stocks_not_eligible"); // not a risk-reducing action
  });

  it("does not touch non-stock swaps and allows an eligible user", async () => {
    const plain = await engine(gates.ineligible).evaluate("preTool", ctx({ assetIn: "USDC", assetOut: "HBAR", amountIn: "10000000" }));
    expect(plain.reasons.map((r) => r.rule)).not.toContain("stocks_not_eligible");
    const ok = await engine(gates.eligible).evaluate("preTool", ctx(buy));
    expect(ok.reasons.map((r) => r.rule)).not.toContain("stocks_not_eligible");
    expect(ok.reasons.map((r) => r.rule)).not.toContain("stocks_disabled");
  });
});

// --- quote minimum --------------------------------------------------------------------------------------------------------------------
describe("applyStockMinimum", () => {
  const leg = (id: string, weight: number, group = "g", stock = true) => ({ id, weight, stock, group });
  const opts = { amountUsd: 100, minUsd: 5, maxLegWeight: 0.5 };

  it("merges a small leg into the largest sibling of its group that has headroom", () => {
    const r = applyStockMinimum([leg("a", 0.3), leg("b", 0.02), leg("c", 0.2)], opts);
    expect(r.merged).toEqual([{ from: "b", into: "a", weight: 0.02 }]);
    expect(r.weights).toMatchObject({ a: 0.32, b: 0 });
  });
  it("drops it when no sibling can absorb it (other group, or no headroom)", () => {
    expect(applyStockMinimum([leg("a", 0.3, "x"), leg("b", 0.02, "y")], opts).dropped.map((d) => d.id)).toEqual(["b"]);
    expect(applyStockMinimum([leg("a", 0.49), leg("b", 0.02)], opts).dropped.map((d) => d.id)).toEqual(["b"]);
  });
  it("never touches non-stock legs", () => {
    const r = applyStockMinimum([leg("h", 0.01, "g", false), leg("a", 0.3)], opts);
    expect(r.weights.h).toBe(0.01);
    expect(r.merged).toEqual([]);
  });
  it("property: total weight never grows, no stock leg ends below the minimum, merged weight is conserved", () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ weight: fc.double({ min: 0, max: 0.5, noNaN: true }), stock: fc.boolean(), group: fc.constantFrom("g1", "g2") }), { minLength: 1, maxLength: 8 }),
        (rows) => {
          const legs = rows.map((r, i) => ({ id: `l${i}`, ...r }));
          const r = applyStockMinimum(legs, opts);
          const before = legs.reduce((s, l) => s + l.weight, 0);
          const after = Object.values(r.weights).reduce((s, w) => s + w, 0);
          const dropped = r.dropped.reduce((s, d) => s + d.weight, 0);
          expect(after + dropped).toBeCloseTo(before, 9);
          for (const l of legs) if (l.stock && r.weights[l.id]! > 1e-9) expect(r.weights[l.id]! * opts.amountUsd + 1e-6).toBeGreaterThanOrEqual(opts.minUsd);
          for (const w of Object.values(r.weights)) expect(w).toBeLessThanOrEqual(Math.max(0.5, ...legs.map((l) => l.weight)) + 1e-9);
        },
      ),
    );
  });
});

// --- mark-to-market ---------------------------------------------------------------------------------------------------------------------
describe("withStockPrices", () => {
  const tick = (pair: string, price: number, source: PriceTick["source"] = "pyth"): PriceTick => ({ pair, price, confidence: 0.1, publishTime: 1, source });
  const stocks = new Set(["TSLA"]);

  it("uses Pyth while the key is entitled", async () => {
    const quote = vi.fn(async () => 999);
    const base: PriceSource = { latest: async (p) => tick(p, 250), subscribe: () => () => undefined };
    const src = withStockPrices(base, { stocks, quote, clock });
    expect(await src.latest("TSLA/USD")).toMatchObject({ price: 250, source: "pyth" });
    expect(quote).not.toHaveBeenCalled();
  });

  it("falls back to the SODAX quote on 'not entitled', and parks the feed for the TTL", async () => {
    const latest = vi.fn(async () => {
      throw new Error("HTTP 403: Not entitled to this feed");
    });
    const quote = vi.fn(async () => 251.5);
    const src = withStockPrices({ latest, subscribe: () => () => undefined }, { stocks, quote, clock, deniedTtlMs: 60_000 });
    expect(await src.latest("TSLA/USD")).toMatchObject({ price: 251.5, source: "sodax" });
    await src.latest("TSLA/USD");
    expect(latest).toHaveBeenCalledTimes(1); // parked
    clock.advance(61_000);
    await src.latest("TSLA/USD");
    expect(latest).toHaveBeenCalledTimes(2); // retried after the TTL
  });

  it("falls back for one call on any other Pyth error, without parking", async () => {
    const latest = vi.fn(async () => {
      throw new Error("ECONNRESET");
    });
    const src = withStockPrices({ latest, subscribe: () => () => undefined }, { stocks, quote: async () => 250, clock });
    await src.latest("TSLA/USD");
    await src.latest("TSLA/USD");
    expect(latest).toHaveBeenCalledTimes(2);
  });

  it("passes non-stock pairs straight through and propagates their errors", async () => {
    const base: PriceSource = { latest: async () => Promise.reject(new Error("no feed")), subscribe: () => () => undefined };
    await expect(withStockPrices(base, { stocks, quote: async () => 1, clock }).latest("HBAR/USD")).rejects.toThrow("no feed");
  });

  it("subscribe polls stock pairs through the SODAX quote and delegates the rest", async () => {
    vi.useFakeTimers();
    try {
      const sub = vi.fn(() => () => undefined);
      const src = withStockPrices({ latest: async () => Promise.reject(new Error("Not entitled")), subscribe: sub }, { stocks, quote: async () => 250, clock, pollMs: 1000 });
      const ticks: PriceTick[] = [];
      const stop = src.subscribe(["HBAR/USD", "TSLA/USD"], (t) => ticks.push(t));
      await vi.advanceTimersByTimeAsync(2500);
      stop();
      expect(sub).toHaveBeenCalledWith(["HBAR/USD"], expect.anything(), undefined);
      expect(ticks.length).toBeGreaterThanOrEqual(2);
      expect(ticks.every((t) => t.pair === "TSLA/USD" && t.source === "sodax")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the SODAX quoter prices one whole token in USDC and refuses an unquotable asset", async () => {
    const catalog = getCatalog("mainnet");
    const adapter = { quote: async (req: { amountIn: string }) => ({ amountOut: String(Number(req.amountIn) / 1e8 * 250 * 1e6) }) } as unknown as VenueAdapter;
    expect(await createSodaxStockQuoter(() => adapter, catalog)("TSLA")).toBeCloseTo(250, 6);
    await expect(createSodaxStockQuoter(() => adapter, catalog)("HBAR")).rejects.toThrow(/no SODAX quote path/);
    await expect(createSodaxStockQuoter(() => undefined, catalog)("TSLA")).rejects.toThrow();
  });

  it("checkEquityEntitlement classifies 200 / 403 not entitled / other", async () => {
    const res = (status: number, body = "") => (async () => new Response(body, { status })) as unknown as typeof fetch;
    expect(await checkEquityEntitlement({ feedId: "ab", fetchImpl: res(200, "{}") })).toBe("entitled");
    expect(await checkEquityEntitlement({ feedId: "ab", fetchImpl: res(403, "Not entitled to feed") })).toBe("not_entitled");
    expect(await checkEquityEntitlement({ feedId: "ab", fetchImpl: res(500) })).toBe("error");
    expect(await checkEquityEntitlement({ feedId: "ab", fetchImpl: (async () => Promise.reject(new Error("x"))) as unknown as typeof fetch })).toBe("error");
  });
});

// --- catalog + discovery ----------------------------------------------------------------------------------------------------------------
describe("catalog stocks", () => {
  it("stocks are mainnet-only, spot-only (minRiskDial documented), SODAX-venue assets with a token id", () => {
    expect(getCatalog("testnet").assets.filter((a) => a.kind === "stock")).toEqual([]);
    const stocks = getCatalog("mainnet").assets.filter((a) => a.kind === "stock");
    expect(stocks.length).toBeGreaterThan(10);
    for (const s of stocks) {
      expect(s.networks).toEqual(["mainnet"]);
      expect(s.venues).toEqual(["sodax"]);
      expect(s.minRiskDial).toBe(STOCK_MIN_RISK_DIAL);
      expect(s.tokenIds.mainnet).toMatch(/^0\.0\.\d+$/);
    }
  });
  it("stockFeedIds maps the catalog's equity feeds", () => {
    const feeds = stockFeedIds(getCatalog("mainnet"));
    expect(feeds["TSLA/USD"]).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("discoverSodaxStocks", () => {
  const tok = (symbol: string, address: string, chainKey = "hedera") => ({ symbol, name: `${symbol} Inc`, decimals: 8, address, chainKey });
  const A = "0x0000000000000000000000000000000000a59b82"; // long-zero of 0.0.10836866

  it("keeps real-world assets on the Hedera spoke that are HTS (long-zero) tokens, sorted and de-duplicated", async () => {
    const tokens = [tok("tsla", A), tok("AAPL", "0x0000000000000000000000000000000000a59b83"), tok("TSLA", A), tok("USDC", "0x000000000000000000000000000000000006f89a"), tok("EVMX", "0x1234567890123456789012345678901234567890"), tok("BTC", A, "0x1.base")];
    const rwa = new Set(["TSLA", "AAPL", "EVMX", "BTC"]);
    const found = await discoverSodaxStocks({ tokens, isRealWorldAsset: (t) => tokens.some((x) => x.address === t.address && rwa.has(x.symbol) && x.chainKey === t.chainKey) });
    expect(found.map((s) => s.id)).toEqual(["AAPL", "TSLA"]);
    expect(found[1]).toMatchObject({ tokenId: expect.stringMatching(/^0\.0\.\d+$/), decimals: 8 });
  });
  it("renders a module the catalog can import", () => {
    const src = renderStocksModule([{ id: "TSLA", name: "Tesla", tokenId: "0.0.10840034", address: "0x", decimals: 8, pythFeedId: "ab" }]);
    expect(src).toContain('{ id: "TSLA", name: "Tesla", tokenId: "0.0.10840034", decimals: 8, pythFeedId: "ab" },');
    expect(src).toContain("MAINNET");
  });
  it.skipIf(process.env.LIVE_READ !== "1")("LIVE_READ: the SDK registry lists the stocks the catalog was generated from", async () => {
    const found = await discoverSodaxStocks();
    expect(found.length).toBeGreaterThan(10);
    const catalog = new Set(getCatalog("mainnet").assets.filter((a) => a.kind === "stock").map((a) => a.id));
    expect(found.map((s) => s.id).filter((id) => !catalog.has(id))).toEqual([]);
  });
});
