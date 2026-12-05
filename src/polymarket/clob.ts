// CLOB V2 access. Reads are public REST (order books). Trading uses the official `@polymarket/clob-client-v2` with the Session Key (trade-only,
// cannot withdraw) acting for the owner's Deposit Wallet; the client is built lazily and ONLY when live trading is configured, so a dry run never
// loads a signer. `ClobTrader` is the narrow interface the service uses; tests inject a fake client through `clientFactory`.
import { z } from "zod";
import { fetchJson } from "../lib/http.js";
import { createLogger } from "../lib/log.js";
import type { BookLevel, ClobOpenOrder, ClobReader, ClobTrader, PlaceOrderRequest, PlacedOrder, PolyBook } from "./types.js";

export const CLOB_DEFAULT_URL = "https://clob.polymarket.com";
export const POLYGON_CHAIN_ID = 137;

const level = z.object({ price: z.coerce.number(), size: z.coerce.number() });
const BookSchema = z
  .object({
    asset_id: z.string().optional(),
    bids: z.array(level).default([]),
    asks: z.array(level).default([]),
    min_order_size: z.coerce.number().optional(),
    tick_size: z.coerce.number().optional(),
    neg_risk: z.boolean().optional(),
  })
  .passthrough();

export function parseBook(tokenId: string, raw: unknown): PolyBook {
  const b = BookSchema.parse(raw);
  const clean = (levels: BookLevel[]): BookLevel[] => levels.filter((l) => l.price > 0 && l.price < 1 && l.size > 0);
  return { tokenId, bids: clean(b.bids), asks: clean(b.asks), tickSize: b.tick_size ?? 0.01, minOrderSize: b.min_order_size ?? 5, negRisk: b.neg_risk ?? false };
}

/** Public order-book reads: `GET /book?token_id=`. */
export function createClobReader(options: { baseUrl?: string; fetchImpl?: typeof fetch } = {}): ClobReader {
  const base = (options.baseUrl ?? CLOB_DEFAULT_URL).replace(/\/$/, "");
  return {
    async getBook(tokenId) {
      if (!/^\d{1,100}$/.test(tokenId)) throw new Error("invalid token id");
      const raw = await fetchJson<unknown>(`${base}/book?token_id=${tokenId}`, { ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}), timeoutMs: 10_000 });
      return parseBook(tokenId, raw);
    },
  };
}

/** Rounds to the tick: buys round down, sells round up, so a rounded order is never worse for us than the quoted price. */
export function roundToTick(price: number, tick: number, side: "buy" | "sell"): number {
  const steps = price / tick;
  const rounded = side === "buy" ? Math.floor(steps + 1e-9) : Math.ceil(steps - 1e-9);
  const decimals = Math.max(0, Math.ceil(-Math.log10(tick)));
  return Number((rounded * tick).toFixed(decimals));
}

// ---------------------------------------------------------------------------
// Trader (live only)
// ---------------------------------------------------------------------------

/** The slice of ClobClient the trader uses (verified against @polymarket/clob-client-v2 1.3.1 typings). */
export interface ClobClientLike {
  createAndPostOrder(order: { tokenID: string; price: number; size: number; side: unknown }, options: { tickSize: string; negRisk?: boolean }, orderType: unknown, postOnly?: boolean): Promise<{
    success: boolean;
    errorMsg: string;
    orderID: string;
    status: string;
    takingAmount: string;
    makingAmount: string;
    tradeIDs?: string[];
  }>;
  cancelOrder(payload: { orderID: string }): Promise<unknown>;
  getOpenOrders(): Promise<{ id: string; asset_id: string; side: string; price: string; original_size: string; size_matched: string; status: string }[]>;
  getBalanceAllowance(params: { asset_type: unknown }): Promise<{ balance: string }>;
  createOrDeriveApiKey(): Promise<{ key: string; secret: string; passphrase: string }>;
}

export interface ClobClientBundle {
  /** Builds a client; creds are passed once derived. */
  create(creds?: { key: string; secret: string; passphrase: string }): ClobClientLike;
  enums: { Side: { BUY: unknown; SELL: unknown }; OrderType: { GTC: unknown }; AssetType: { COLLATERAL: unknown } };
}

export interface ClobTraderOptions {
  host?: string;
  /** Session Key: a 0x private key scoped to the CLOB. Never logged. */
  sessionKey: string;
  /** The owner's Polymarket Deposit Wallet (the funder: orders trade its balance). */
  depositWallet: string;
  /** 0 EOA, 1 POLY_PROXY, 2 POLY_GNOSIS_SAFE, 3 POLY_1271 (deposit wallet) [verify]. */
  signatureType?: number;
  polygonRpcUrl?: string;
  /** Replaces the dynamic import of the official client (tests). */
  clientFactory?: () => Promise<ClobClientBundle>;
}

async function officialBundle(options: ClobTraderOptions): Promise<ClobClientBundle> {
  const [sdk, viem, chains, accounts] = await Promise.all([import("@polymarket/clob-client-v2"), import("viem"), import("viem/chains"), import("viem/accounts")]);
  const key = (options.sessionKey.startsWith("0x") ? options.sessionKey : `0x${options.sessionKey}`) as `0x${string}`;
  const account = accounts.privateKeyToAccount(key);
  const signer = viem.createWalletClient({ account, chain: chains.polygon, transport: viem.http(options.polygonRpcUrl) });
  return {
    create: (creds) =>
      new sdk.ClobClient({
        host: options.host ?? CLOB_DEFAULT_URL,
        chain: sdk.Chain.POLYGON,
        signer,
        ...(creds ? { creds } : {}),
        signatureType: (options.signatureType ?? sdk.SignatureTypeV2.POLY_1271) as number,
        funderAddress: options.depositWallet,
      }) as unknown as ClobClientLike,
    enums: { Side: sdk.Side, OrderType: sdk.OrderType, AssetType: sdk.AssetType },
  };
}

const num = (v: string | undefined): number => (v === undefined || v === "" ? 0 : Number(v));

export function createClobTrader(options: ClobTraderOptions): ClobTrader {
  const log = createLogger("polymarket:clob");
  let ready: Promise<{ client: ClobClientLike; bundle: ClobClientBundle; creds: { key: string; secret: string; passphrase: string } }> | undefined;
  const ensure = () =>
    (ready ??= (async () => {
      const bundle = await (options.clientFactory ? options.clientFactory() : officialBundle(options));
      const creds = await bundle.create().createOrDeriveApiKey();
      return { client: bundle.create(creds), bundle, creds };
    })().catch((err: unknown) => {
      ready = undefined;
      throw err;
    }));

  return {
    async place(req: PlaceOrderRequest): Promise<PlacedOrder> {
      const { client, bundle } = await ensure();
      const res = await client.createAndPostOrder(
        { tokenID: req.tokenId, price: req.price, size: req.size, side: req.side === "buy" ? bundle.enums.Side.BUY : bundle.enums.Side.SELL },
        { tickSize: String(req.tickSize), negRisk: req.negRisk },
        bundle.enums.OrderType.GTC,
        req.postOnly === true,
      );
      if (!res.success || !res.orderID) {
        log.warn("order rejected", { error: res.errorMsg });
        return { orderId: res.orderID ?? "", status: "rejected", filledSize: 0, tradeIds: [], error: res.errorMsg || "rejected" };
      }
      const matched = res.status === "matched";
      // For a buy takingAmount is shares received, for a sell makingAmount is shares given.
      const filled = matched ? num(req.side === "buy" ? res.takingAmount : res.makingAmount) : 0;
      return { orderId: res.orderID, status: matched ? (filled >= req.size - 1e-9 ? "filled" : "partial") : "open", filledSize: filled, tradeIds: res.tradeIDs ?? [] };
    },
    async cancel(orderId) {
      const { client } = await ensure();
      await client.cancelOrder({ orderID: orderId });
    },
    async openOrders(): Promise<ClobOpenOrder[]> {
      const { client } = await ensure();
      const rows = await client.getOpenOrders();
      return rows.map((r) => ({ id: r.id, tokenId: r.asset_id, side: r.side.toLowerCase() === "sell" ? "sell" : "buy", price: num(r.price), size: num(r.original_size), filled: num(r.size_matched), status: r.status }));
    },
    async collateralUsd() {
      const { client, bundle } = await ensure();
      const res = await client.getBalanceAllowance({ asset_type: bundle.enums.AssetType.COLLATERAL });
      return num(res.balance) / 1e6;
    },
    async streamAuth() {
      const { creds } = await ensure();
      return { apiKey: creds.key, secret: creds.secret, passphrase: creds.passphrase };
    },
  };
}

// ---------------------------------------------------------------------------
// Dry-run trader
// ---------------------------------------------------------------------------

/**
 * Records orders without sending them: the CLOB is never contacted for trading. Fills never happen; tests drive fills through the stream
 * handler. `orders` lists what would have been sent.
 */
export function createDryRunTrader(): ClobTrader & { orders: PlaceOrderRequest[]; cancelled: string[] } {
  const orders: PlaceOrderRequest[] = [];
  const cancelled: string[] = [];
  return {
    orders,
    cancelled,
    async place(req) {
      orders.push(req);
      return { orderId: `dry:${orders.length}`, status: "open", filledSize: 0, tradeIds: [] };
    },
    async cancel(orderId) {
      cancelled.push(orderId);
    },
    async openOrders() {
      return [];
    },
    async collateralUsd() {
      return 0;
    },
    async streamAuth() {
      throw new Error("dry run: no user stream");
    },
  };
}
