// x402 client with spend caps (N4, PROPOSAL 6.13). Flow per request:
//   1. plain request; anything but 402 is returned as `free`
//   2. 402: parse PaymentRequired (v2), pick one acceptable Hedera `exact` option, value it in USD
//   3. policy engine, stage postNormalize, kind 'x402': per-request max, per-take data budget, daily cap, payee and endpoint checks
//   4. dry-run (LIVE_TX unset, the default): return `payment_required_dry_run` / `denied`; nothing is signed or paid
//   5. live: sign the Hedera transfer with the operator key (never submitted here), retry with PAYMENT-SIGNATURE, read the
//      PAYMENT-RESPONSE settlement, then record the spend, the x402_payments row and an X402_PAYMENT envelope.
// Steps 3-5 of concurrent calls run one at a time, so two requests cannot both pass a cap that only one fits under.
import { x402Client, x402HTTPClient } from "@x402/core/client";
import { readLimitedText } from "@x402/core/http";
import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { HBAR_ASSET_ID, HEDERA_MAINNET_USDC, HEDERA_TESTNET_USDC, inspectHederaTransaction, type ClientHederaSigner } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import type { Env } from "../config/env.js";
import type { Db } from "../db/client.js";
import { buildEnvelope } from "../hcs/envelope.js";
import { systemClock } from "../lib/clock.js";
import { createLogger, type Logger } from "../lib/log.js";
import type { Clock, HcsPublisher, PolicyEngine, PriceSource } from "../shared/ports.js";
import type { Network, PolicyDecision } from "../shared/schemas.js";
import { caip2For } from "./signer.js";
import { recordPayment, setPaymentHcsSeq } from "./store.js";
import type { X402Cost, X402Payment, X402PaymentStatus, X402Quote, X402RequestOptions, X402Result, X402Symbol } from "./types.js";

export interface X402ClientDeps {
  env: Env;
  /** Evaluates the x402 rule (postNormalize, kind 'x402') and records spend after a payment. */
  policy: Pick<PolicyEngine, "evaluate" | "recordSpend">;
  db?: Db;
  hcs?: HcsPublisher;
  /** Signs payments without submitting them. Without one the client can only parse, evaluate and dry-run. */
  signer?: ClientHederaSigner;
  clock?: Clock;
  /** Values HBAR payments in USD (HBAR/USD); without it HBAR options are not acceptable. */
  prices?: PriceSource;
  network?: Network;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  logger?: Logger;
  /** Only these origins are contacted at all (default: any https origin; plain http only for localhost). */
  allowedOrigins?: readonly string[];
  /** Force a dry-run even when LIVE_TX=1 (tests, CLIs). A live payment can never be forced from here. */
  dryRun?: boolean;
  timeoutMs?: number;
  /**
   * The payer's balance of an asset in atomic units ("0.0.0" = HBAR in tinybars), or undefined when unknown. When given, an offer the
   * payer cannot cover is skipped (e.g. a seller asking 0.01 USDC or 0.1 HBAR from an operator holding no USDC pays in HBAR).
   */
  balanceOf?: (assetId: string) => Promise<bigint | undefined>;
  maxBodyBytes?: number;
}

export interface X402Client {
  /** True when a 402 would really be paid: LIVE_TX=1, not forced to dry-run, and a signer is present. */
  readonly live: boolean;
  fetch(url: string, options?: X402RequestOptions): Promise<X402Result>;
}

const HEDERA_ID = /^\d+\.\d+\.\d+$/;
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_BODY = 512 * 1024;
const MAX_PRICE_AGE_SEC = 300;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** `origin + path`: no query string (API keys), no fragment, no credentials. */
export function endpointOf(url: URL): string {
  return `${url.origin}${url.pathname}`;
}

export function usdcAssetIds(env: Env, network: Network): string[] {
  const ids = [network === "mainnet" ? HEDERA_MAINNET_USDC : HEDERA_TESTNET_USDC];
  const configured = network === "mainnet" ? env.USDC_TOKEN_MAINNET : env.USDC_TOKEN_TESTNET;
  if (configured) ids.push(configured);
  return ids;
}

/** The USD value of a payment amount: USDC at par (6 dp), HBAR at the oracle price (8 dp). Undefined when it cannot be valued. */
export async function valueOf(
  deps: Pick<X402ClientDeps, "env" | "prices" | "clock">,
  network: Network,
  assetId: string,
  amount: bigint,
): Promise<{ symbol: X402Symbol; usd: number } | undefined> {
  if (usdcAssetIds(deps.env, network).includes(assetId)) return { symbol: "USDC", usd: Number(amount) / 1e6 };
  if (assetId === HBAR_ASSET_ID && deps.prices) {
    try {
      const tick = await deps.prices.latest("HBAR/USD");
      const now = (deps.clock ?? systemClock).now() / 1000;
      if (!(tick.price > 0) || now - tick.publishTime > MAX_PRICE_AGE_SEC) return undefined;
      return { symbol: "HBAR", usd: (Number(amount) / 1e8) * tick.price };
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function parseJson(text: string): unknown {
  const t = text.trimStart();
  if (!t.startsWith("{") && !t.startsWith("[")) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function createX402Client(deps: X402ClientDeps): X402Client {
  const { env } = deps;
  const network = deps.network ?? env.NETWORK;
  const clock = deps.clock ?? systemClock;
  const logger = deps.logger ?? createLogger("x402");
  const doFetch = deps.fetchImpl ?? ((url: string, init?: RequestInit) => fetch(url, init));
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBody = deps.maxBodyBytes ?? DEFAULT_MAX_BODY;
  const caip2 = caip2For(network);
  const live = env.LIVE_TX && deps.dryRun !== true && deps.signer !== undefined;

  // The package client builds the signed payload. Our policy engine is the spend control; the package's own controls stay on as a
  // second layer (USDC capped at the per-request limit; HBAR admitted explicitly, its USD cap is the policy's job).
  const core = new x402Client();
  if (deps.signer) {
    core.register(caip2, new ExactHederaScheme(deps.signer));
    core.setSpendControls({
      maxAmountPerPayment: Math.max(env.X402_MAX_PER_REQUEST_USD, 0),
      allowedAssets: [{ network: caip2, asset: HBAR_ASSET_ID }],
    });
  }
  const http = new x402HTTPClient(core);

  let chain: Promise<unknown> = Promise.resolve();
  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => undefined);
    return run;
  };

  function target(raw: string): URL | string {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return "not a valid URL";
    }
    if (url.username || url.password) return "URLs with credentials are not allowed";
    if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) return "only https endpoints are allowed (http only for localhost)";
    if (deps.allowedOrigins && !deps.allowedOrigins.includes(url.origin)) return `${url.origin} is not an allowed x402 origin`;
    return url;
  }

  async function quoteFor(required: PaymentRequired, url: URL): Promise<{ quote: X402Quote; chosen: PaymentRequirements } | string> {
    if (required.x402Version !== 2) return `unsupported x402 version ${required.x402Version} (Hedera payments need v2)`;
    let best: { quote: X402Quote; chosen: PaymentRequirements } | undefined;
    let why = "none of the offered options is exact-scheme on this network";
    for (const req of required.accepts) {
      if (req.scheme !== "exact" || req.network !== caip2) continue;
      if (!/^\d+$/.test(req.amount) || BigInt(req.amount) <= 0n) {
        why = "an offered amount is not a positive integer";
        continue;
      }
      if (!HEDERA_ID.test(req.payTo)) {
        why = "an offered payee is not a Hedera account id";
        continue;
      }
      const method = req.extra?.assetTransferMethod;
      if (method !== undefined && method !== null && method !== "cryptoTransfer") {
        why = `asset transfer method ${String(method)} is not supported`;
        continue;
      }
      if (typeof req.extra?.feePayer !== "string") {
        why = "an offered option names no facilitator fee payer";
        continue;
      }
      const value = await valueOf(deps, network, req.asset, BigInt(req.amount));
      if (!value) {
        why = `asset ${req.asset} is not USDC or priced HBAR`;
        continue;
      }
      if (deps.balanceOf) {
        const held = await deps.balanceOf(req.asset).catch(() => undefined);
        if (held !== undefined && held < BigInt(req.amount)) {
          why = `the payer holds too little ${value.symbol} (${held} of ${req.amount} atomic units)`;
          continue;
        }
      }
      const quote: X402Quote = {
        endpoint: endpointOf(url),
        network: caip2,
        symbol: value.symbol,
        assetId: req.asset,
        amount: req.amount,
        usd: value.usd,
        payTo: req.payTo,
        maxTimeoutSeconds: req.maxTimeoutSeconds,
      };
      if (!best || quote.usd < best.quote.usd) best = { quote, chosen: req };
    }
    return best ?? `no acceptable payment option: ${why}`;
  }

  async function evaluate(quote: X402Quote, takeId: string | undefined): Promise<PolicyDecision> {
    try {
      return await deps.policy.evaluate("postNormalize", {
        network,
        ...(takeId ? { takeId } : {}),
        toolName: "x402_fetch",
        actor: "agent",
        usdValue: quote.usd,
        params: { kind: "x402", endpoint: quote.endpoint, payTo: quote.payTo, asset: quote.symbol, assetId: quote.assetId, amount: quote.amount, network: quote.network },
      });
    } catch (err) {
      return { stage: "postNormalize", outcome: "deny", reasons: [{ rule: "engine_error", message: `x402 policy evaluation failed: ${messageOf(err)}`, severity: "block" }] };
    }
  }

  /** Spend, row and HCS envelope of a charged payment. Bookkeeping failures are logged, never thrown: the money has moved. */
  async function book(payment: X402Payment): Promise<X402Payment> {
    try {
      await deps.policy.recordSpend({ ...(payment.takeId ? { takeId: payment.takeId } : {}), usd: payment.usd, asset: `x402.${payment.token}`, kind: "data", ...(payment.txId ? { txId: payment.txId } : {}), ts: new Date(clock.now()).toISOString() });
    } catch (err) {
      logger.error("x402 spend could not be recorded", { endpoint: payment.endpoint, err: messageOf(err) });
    }
    let rowId: number | undefined;
    if (deps.db) {
      try {
        rowId = (await recordPayment(deps.db, payment)).id;
      } catch (err) {
        logger.error("x402 payment row could not be written", { endpoint: payment.endpoint, err: messageOf(err) });
      }
    }
    if (deps.hcs) {
      try {
        const res = await deps.hcs.publish(
          buildEnvelope({
            type: "X402_PAYMENT",
            ...(payment.takeId ? { takeId: payment.takeId } : {}),
            ts: clock.now(),
            ...(payment.txId ? { refs: { txs: [payment.txId] } } : {}),
            body: {
              kind: "x402_payment",
              direction: payment.direction,
              endpoint: payment.endpoint,
              amount: payment.amount,
              token: payment.token,
              assetId: payment.assetId,
              usd: payment.usd,
              payTo: payment.payTo,
              ...(payment.payer ? { payer: payment.payer } : {}),
              network: payment.network,
              status: payment.status,
            },
          }),
        );
        payment = { ...payment, hcsSeq: res.seq };
        if (deps.db && rowId) await setPaymentHcsSeq(deps.db, rowId, res.seq);
      } catch (err) {
        logger.warn("X402_PAYMENT envelope could not be published", { endpoint: payment.endpoint, err: messageOf(err) });
      }
    }
    return payment;
  }

  async function pay(url: URL, opts: X402RequestOptions, init: RequestInit, required: PaymentRequired, picked: { quote: X402Quote; chosen: PaymentRequirements }): Promise<X402Result> {
    const { quote, chosen } = picked;
    const base: Omit<X402Payment, "status"> = {
      direction: "buy",
      ...(opts.takeId ? { takeId: opts.takeId } : {}),
      endpoint: quote.endpoint,
      amount: quote.amount,
      token: quote.symbol,
      assetId: quote.assetId,
      usd: quote.usd,
      payTo: quote.payTo,
      network: quote.network,
    };
    let header: Record<string, string>;
    let expectedTx: string | undefined;
    try {
      const payload = await http.createPaymentPayload({ ...required, accepts: [chosen] });
      header = http.encodePaymentSignatureHeader(payload);
      const tx = (payload.payload as { transaction?: unknown }).transaction;
      if (typeof tx === "string") {
        try {
          expectedTx = inspectHederaTransaction(tx).transactionId;
        } catch {
          expectedTx = undefined;
        }
      }
    } catch (err) {
      // Nothing was signed or sent.
      return { kind: "payment_failed", quote, reason: `could not create the payment: ${messageOf(err)}`, indeterminate: false };
    }

    let res: Response;
    let body: string;
    try {
      res = await doFetch(url.href, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), ...header }, signal: AbortSignal.timeout(timeoutMs) });
      body = await readLimitedText(res, maxBody);
    } catch (err) {
      // The signed transfer may have been broadcast by the facilitator: count it against the caps.
      const payment = await book({ ...base, ...(expectedTx ? { txId: expectedTx } : {}), status: "indeterminate" });
      return { kind: "payment_failed", quote, reason: `no answer after paying: ${messageOf(err)}`, indeterminate: true, payment };
    }

    let settled: { success: boolean; transaction?: string; payer?: string; errorReason?: string } | undefined;
    try {
      settled = http.getPaymentSettleResponse((n) => res.headers.get(n));
    } catch {
      settled = undefined;
    }
    const charged = settled?.success === true;
    if (!charged && (res.status === 402 || !res.ok || settled !== undefined)) {
      const why = settled?.errorReason ?? (res.status === 402 ? "the server rejected the payment" : `the server answered ${res.status}`);
      return { kind: "payment_failed", quote, status: res.status, reason: why, indeterminate: false };
    }
    const status: X402PaymentStatus = charged ? "settled" : "unconfirmed";
    const txId = (settled?.transaction && settled.transaction.length > 0 ? settled.transaction : undefined) ?? expectedTx;
    const payment = await book({ ...base, ...(txId ? { txId } : {}), ...(settled?.payer ? { payer: settled.payer } : {}), status });
    const cost: X402Cost = { amount: quote.amount, token: quote.symbol, ...(txId ? { txId } : {}), usd: quote.usd, endpoint: quote.endpoint };
    return { kind: "paid", status: res.status, body, json: parseJson(body), payment, cost };
  }

  async function fetchPaid(rawUrl: string, opts: X402RequestOptions = {}): Promise<X402Result> {
    const url = target(rawUrl);
    if (typeof url === "string") return { kind: "unsupported", reason: url };
    const init: RequestInit = {
      method: opts.method ?? "GET",
      headers: { accept: "application/json, text/plain;q=0.9", ...(opts.headers ?? {}) },
      ...(opts.body !== undefined ? { body: opts.body } : {}),
      // A redirect could move a signed payment to another origin.
      redirect: "manual",
    };

    let res: Response;
    let text: string;
    try {
      res = await doFetch(url.href, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      text = await readLimitedText(res, maxBody);
    } catch (err) {
      return { kind: "error", reason: messageOf(err) };
    }
    if (res.status !== 402) return { kind: "free", status: res.status, body: text, json: parseJson(text) };

    let required: PaymentRequired;
    try {
      required = http.getPaymentRequiredResponse((n) => res.headers.get(n), parseJson(text));
    } catch (err) {
      return { kind: "unsupported", reason: `malformed 402 response: ${messageOf(err)}` };
    }
    const picked = await quoteFor(required, url);
    if (typeof picked === "string") return { kind: "unsupported", reason: picked };

    return serialize(async () => {
      const decision = await evaluate(picked.quote, opts.takeId);
      if (decision.outcome !== "allow") return { kind: "denied", quote: picked.quote, decision } as const;
      if (!live) {
        if (env.LIVE_TX && deps.dryRun !== true && !deps.signer) return { kind: "unsupported", reason: "LIVE_TX=1 but no payment signer (operator account and key) is configured" } as const;
        return { kind: "payment_required_dry_run", quote: picked.quote, decision, wouldPay: true } as const;
      }
      return pay(url, opts, init, required, picked);
    });
  }

  return { live, fetch: fetchPaid };
}
