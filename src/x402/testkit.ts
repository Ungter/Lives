// Test kit for the x402 tests (not imported by production code): a local x402 seller (Hono) that issues 402s and settles, a real offline
// payer signer, and a fake facilitator. Nothing here touches a network.
import { encodePaymentRequiredHeader, encodePaymentResponseHeader, decodePaymentSignatureHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequired, SettleResponse } from "@x402/core/types";
import { PrivateKey, createClientHederaSigner, type ClientHederaSigner } from "@x402/hedera";
import { Hono } from "hono";
import { parseEnv, type Env } from "../config/env.js";
import { createManualClock } from "../lib/clock.js";
import { createPolicyEngine, createMemorySpendStore, type PolicyEngineHandle } from "../policy/index.js";
import { fakePrices, fixtureCatalog, testProfile } from "../policy/fixtures.js";
import type { PolicyEngine, PriceSource } from "../shared/ports.js";

export const PAYEE = "0.0.5000";
export const FEE_PAYER = "0.0.6000";
export const PAYER = "0.0.1234";
export const TESTNET_USDC = "0.0.429274";
export const NEWS_URL = "http://localhost/news";
export const TAKE_A = `0x${"a1".repeat(32)}`;
export const TAKE_B = `0x${"b2".repeat(32)}`;
export const START_MS = 1_800_000_000_000;

export function x402Env(over: Record<string, string> = {}): Env {
  return parseEnv({
    NETWORK: "testnet",
    HEDERA_TESTNET_OPERATOR_ID: PAYER,
    HEDERA_TESTNET_OPERATOR_KEY: "11".repeat(32),
    X402_NEWS_ENDPOINTS: NEWS_URL,
    ...over,
  });
}

export interface SellerOptions {
  /** Atomic units asked for. Default 10000 (0.01 USDC). */
  amount?: string | (() => string);
  asset?: string;
  payTo?: string;
  network?: string;
  /** How the paid retry ends. Default ok. none: 200 without a settlement header; reject: 402 with an error; fail-settle: header says success=false. */
  outcome?: "ok" | "none" | "reject" | "fail-settle" | "drop";
  /** Body of the paid answer. */
  body?: unknown;
  version?: 1 | 2;
  extra?: Record<string, unknown> | null;
  /** Further offers next to the main one. */
  alsoAccept?: { asset: string; amount: string }[];
}

export interface FakeSeller {
  app: Hono;
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;
  /** Every request seen: whether it carried a payment. */
  requests: { path: string; paid: boolean; payload?: PaymentPayload }[];
  readonly paidCount: number;
  options: SellerOptions;
}

export function createFakeSeller(options: SellerOptions = {}): FakeSeller {
  const app = new Hono();
  const requests: FakeSeller["requests"] = [];
  const seller: FakeSeller = {
    app,
    options,
    requests,
    get paidCount() {
      return requests.filter((r) => r.paid).length;
    },
    fetchImpl: async (url, init) => {
      const paid = new Headers(init?.headers).get("payment-signature");
      if (options.outcome === "drop" && paid) {
        requests.push({ path: new URL(url).pathname, paid: true, payload: decodePaymentSignatureHeader(paid) });
        throw new TypeError("fetch failed (connection reset)");
      }
      return app.request(url, init);
    },
  };
  const required = (url: string): PaymentRequired =>
    options.version === 1
      ? ({ x402Version: 1, accepts: [] } as unknown as PaymentRequired)
      : {
          x402Version: 2,
          resource: { url },
          accepts: [
            { asset: options.asset ?? TESTNET_USDC, amount: typeof options.amount === "function" ? options.amount() : (options.amount ?? "10000") },
            ...(options.alsoAccept ?? []),
          ].map((offer) => ({
            scheme: "exact",
            network: (options.network ?? "hedera:testnet") as `${string}:${string}`,
            asset: offer.asset,
            amount: offer.amount,
            payTo: options.payTo ?? PAYEE,
            maxTimeoutSeconds: 60,
            extra: options.extra === null ? {} : { feePayer: FEE_PAYER, ...(options.extra ?? {}) },
          })),
        };

  app.get("/free", (c) => c.json({ items: [{ title: "free headline" }] }));
  app.get("/redirect", (c) => c.redirect("http://evil.test/", 302));
  app.get("/news", (c) => {
    const header = c.req.header("payment-signature");
    if (!header) {
      requests.push({ path: "/news", paid: false });
      const body = options.version === 1 ? { x402Version: 1, accepts: [] } : {};
      return c.json(body, 402, options.version === 1 ? {} : { "PAYMENT-REQUIRED": encodePaymentRequiredHeader(required(c.req.url)) });
    }
    const payload = decodePaymentSignatureHeader(header);
    requests.push({ path: "/news", paid: true, payload });
    switch (options.outcome ?? "ok") {
      case "drop": // answered by fetchImpl (a rejected fetch), never reaches the handler
      case "reject":
        return c.json({ error: "payment rejected" }, 402, { "PAYMENT-REQUIRED": encodePaymentRequiredHeader({ ...required(c.req.url), error: "invalid_payment" }) });
      case "none":
        return c.json(options.body ?? { items: [{ title: "Paid headline", summary: "HBAR volumes rise" }] });
      case "fail-settle":
      case "ok": {
        const settle: SettleResponse = { success: (options.outcome ?? "ok") === "ok", transaction: `${FEE_PAYER}@1800000000.${String(requests.filter((r) => r.paid).length).padStart(9, "0")}`, network: "hedera:testnet", payer: PAYER, ...(options.outcome === "fail-settle" ? { errorReason: "transaction_failed" } : {}) };
        return c.json(options.body ?? { items: [{ title: "Paid headline", summary: "HBAR volumes rise" }] }, 200, { "PAYMENT-RESPONSE": encodePaymentResponseHeader(settle) });
      }
    }
  });
  return seller;
}

/** Real x402 Hedera payer signer with a throwaway key: builds and signs the transfer offline, submits nothing. */
export function offlineSigner(): ClientHederaSigner & { calls: number } {
  const real = createClientHederaSigner(PAYER, PrivateKey.generateECDSA(), { network: "hedera:testnet" });
  const wrapped = {
    calls: 0,
    accountId: real.accountId,
    createPartiallySignedTransferTransaction: async (requirements: Parameters<ClientHederaSigner["createPartiallySignedTransferTransaction"]>[0]) => {
      wrapped.calls += 1;
      return real.createPartiallySignedTransferTransaction(requirements);
    },
  };
  return wrapped;
}

export function policyKit(opts: { profileCaps?: Record<string, number>; x402Caps?: { perRequestUsd?: number; perTakeUsd?: number; perDayUsd?: number }; origins?: readonly string[] | null; prices?: PriceSource } = {}) {
  const clock = createManualClock(START_MS);
  const store = createMemorySpendStore();
  const engine: PolicyEngineHandle = createPolicyEngine({
    network: "testnet",
    profile: testProfile({ caps: opts.profileCaps ?? {} }),
    catalog: fixtureCatalog("testnet"),
    prices: opts.prices ?? fakePrices(clock),
    clock,
    spendStore: store,
    ...(opts.x402Caps ? { x402Caps: opts.x402Caps } : {}),
    ...(opts.origins === null ? {} : { x402Origins: opts.origins ?? ["http://localhost"] }),
  });
  const decisions: { stage: string; outcome: string; rules: string[] }[] = [];
  const policy: Pick<PolicyEngine, "evaluate" | "recordSpend"> = {
    evaluate: async (stage, ctx) => {
      const d = await engine.evaluate(stage, ctx);
      decisions.push({ stage, outcome: d.outcome, rules: d.reasons.filter((r) => r.severity === "block").map((r) => r.rule) });
      return d;
    },
    recordSpend: (r) => engine.recordSpend(r),
  };
  return { clock, store, engine, policy, decisions };
}

/** A facilitator that accepts every payment and "settles" it, recording what it was asked. */
export function fakeFacilitator(over: { verify?: boolean; settle?: boolean; network?: string } = {}): FacilitatorClient & { verified: PaymentPayload[]; settled: PaymentPayload[] } {
  const verified: PaymentPayload[] = [];
  const settled: PaymentPayload[] = [];
  return {
    verified,
    settled,
    async getSupported() {
      return { kinds: [{ x402Version: 2, scheme: "exact", network: (over.network ?? "hedera:testnet") as `${string}:${string}`, extra: { feePayer: FEE_PAYER } }], extensions: [], signers: { "hedera:*": [FEE_PAYER] } };
    },
    async verify(payload) {
      verified.push(payload);
      return over.verify === false ? { isValid: false, invalidReason: "invalid_signature" } : { isValid: true, payer: PAYER };
    },
    async settle(payload) {
      settled.push(payload);
      return over.settle === false
        ? { success: false, errorReason: "transaction_failed", transaction: "", network: "hedera:testnet" }
        : { success: true, transaction: `${FEE_PAYER}@1800000001.000000009`, network: "hedera:testnet", payer: PAYER };
    },
  };
}
