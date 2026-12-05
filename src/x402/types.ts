// x402 data purchasing (N4, PROPOSAL 6.13). Wire protocol: x402 v2 (@x402/core 2.33, Hedera `exact` scheme from @x402/hedera):
// 402 + PAYMENT-REQUIRED header -> PaymentPayload in PAYMENT-SIGNATURE -> PAYMENT-RESPONSE settlement header. The v1 spelling
// (X-PAYMENT / X-PAYMENT-RESPONSE, body requirements) is decoded by the same helpers.
import type { PolicyDecision } from "../shared/schemas.js";

export type X402Symbol = "USDC" | "HBAR";
export type X402Direction = "buy" | "sell";
/** settled: PAYMENT-RESPONSE said success; unconfirmed: 2xx without a settlement header; indeterminate: paid but no answer. */
export type X402PaymentStatus = "settled" | "unconfirmed" | "indeterminate";

/** The payment option the agent picked from a 402. */
export interface X402Quote {
  /** Request URL without query string or fragment (query strings may carry API keys). */
  endpoint: string;
  /** CAIP-2 network of the payment (hedera:testnet | hedera:mainnet). */
  network: string;
  symbol: X402Symbol;
  /** HTS token id, or 0.0.0 for HBAR. */
  assetId: string;
  /** Atomic units (6 dp for USDC, tinybars for HBAR). */
  amount: string;
  usd: number;
  payTo: string;
  maxTimeoutSeconds: number;
}

export interface X402Payment {
  direction: X402Direction;
  takeId?: string;
  endpoint: string;
  amount: string;
  token: X402Symbol;
  assetId: string;
  usd: number;
  txId?: string;
  payer?: string;
  payTo: string;
  network: string;
  status: X402PaymentStatus;
  hcsSeq?: number;
}

/** Cost attributed to a finding (GraphMeta.cost). */
export interface X402Cost {
  amount: string;
  token: string;
  txId?: string;
  usd: number;
  endpoint: string;
}

export type X402Result =
  /** The endpoint answered without asking for payment (any status). */
  | { kind: "free"; status: number; body: string; json?: unknown }
  /** Dry-run (LIVE_TX unset): requirements parsed, policy evaluated and allowing; nothing signed, nothing paid. */
  | { kind: "payment_required_dry_run"; quote: X402Quote; decision: PolicyDecision; wouldPay: true }
  /** The policy refused (cap, budget, endpoint, payee) or wants the owner's approval. Nothing signed. */
  | { kind: "denied"; quote: X402Quote; decision: PolicyDecision }
  /** No acceptable payment option, malformed 402, disallowed endpoint, or no signer for a live payment. */
  | { kind: "unsupported"; reason: string }
  /** The first request failed before any payment was asked for. */
  | { kind: "error"; reason: string }
  | { kind: "paid"; status: number; body: string; json?: unknown; payment: X402Payment; cost: X402Cost }
  /** Payment signed and sent but the data did not arrive. `indeterminate`: funds may have moved (counted against the caps). */
  | { kind: "payment_failed"; quote: X402Quote; status?: number; reason: string; indeterminate: boolean; payment?: X402Payment };

export interface X402RequestOptions {
  /** Take the purchase is attributed to (per-take budget, HCS topic, finding cost). */
  takeId?: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}
