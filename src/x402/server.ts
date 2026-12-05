// x402-gated evidence feed (reverse direction of PROPOSAL 6.13). Off unless X402_SELL_ENABLED=1.
//   GET /x402/takes/:id/evidence   -> 402 + PAYMENT-REQUIRED (price X402_SELL_PRICE_USD in USDC or HBAR, payTo the operator account)
//                                     -> with a valid PAYMENT-SIGNATURE the facilitator (X402_FACILITATOR_URL) verifies, the feed is
//                                        produced, and the facilitator settles BEFORE the body leaves (a failed settlement answers 402)
// Unknown takes answer 404 before any payment is asked for. Each settled sale is an x402_payments row (direction 'sell') and an
// X402_PAYMENT envelope on the take's topic. Verification and settlement are the facilitator's: this agent never broadcasts a buyer's
// transaction, so selling needs no LIVE_TX and moves no money from the operator.
import { HTTPFacilitatorClient, type FacilitatorClient, type HTTPTransportContext, type RoutesConfig } from "@x402/core/server";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import type { AssetAmount } from "@x402/core/types";
import { HBAR_ASSET_ID } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/server";
import type { Context, Hono } from "hono";
import type { Env } from "../config/env.js";
import type { Db } from "../db/client.js";
import { buildEnvelope } from "../hcs/envelope.js";
import { systemClock } from "../lib/clock.js";
import { createLogger, type Logger } from "../lib/log.js";
import type { Clock, HcsPublisher, PriceSource } from "../shared/ports.js";
import { TakeIdSchema, type Network } from "../shared/schemas.js";
import { usdcAssetIds, valueOf } from "./client.js";
import { loadEvidenceFeed, type EvidenceFeed } from "./feed.js";
import { caip2For } from "./signer.js";
import { recordPayment, setPaymentHcsSeq } from "./store.js";
import type { X402Payment } from "./types.js";

export const EVIDENCE_PATH = "/x402/takes/:id/evidence";

export interface X402SellDeps {
  env: Env;
  db: Db;
  network?: Network;
  /** The account that receives payments (the operator). Without it selling answers 503. */
  payTo?: string;
  /** Verifies and settles payments. Default: HTTPFacilitatorClient over X402_FACILITATOR_URL. */
  facilitator?: FacilitatorClient;
  /** Required to price in HBAR. */
  prices?: PriceSource;
  hcs?: HcsPublisher;
  clock?: Clock;
  logger?: Logger;
  /** Feed producer (default: the take's evidence graph and conviction series). */
  loadFeed?: (takeId: string) => Promise<EvidenceFeed | undefined>;
  /** Asset of the price. Default env.X402_SELL_ASSET. */
  asset?: "USDC" | "HBAR";
}

export interface X402SellHandle {
  readonly enabled: boolean;
  /** Why selling is on but not available (503), when it is not. */
  readonly misconfigured?: string;
}

const TAKE_PATH = /^\/x402\/takes\/(0x[0-9a-fA-F]{64})\/evidence\/?$/;

export function registerX402SellRoutes(app: Hono, deps: X402SellDeps): X402SellHandle {
  const { env } = deps;
  if (!env.X402_SELL_ENABLED) return { enabled: false };
  const network = deps.network ?? env.NETWORK;
  const caip2 = caip2For(network);
  const clock = deps.clock ?? systemClock;
  const logger = deps.logger ?? createLogger("x402:sell");
  const asset = deps.asset ?? env.X402_SELL_ASSET;
  const price = env.X402_SELL_PRICE_USD;

  const missing: string[] = [];
  if (!deps.payTo) missing.push("operator account (payTo)");
  if (!deps.facilitator && !env.X402_FACILITATOR_URL) missing.push("X402_FACILITATOR_URL");
  if (!(price > 0)) missing.push("X402_SELL_PRICE_USD > 0");
  if (asset === "HBAR" && !deps.prices) missing.push("a price source for HBAR");
  if (missing.length > 0) {
    const misconfigured = `x402 selling is enabled but not configured: ${missing.join(", ")}`;
    logger.warn(misconfigured);
    app.get(EVIDENCE_PATH, (c) => c.json({ error: { code: "unavailable", message: misconfigured } }, 503));
    return { enabled: true, misconfigured };
  }

  const facilitator = deps.facilitator ?? new HTTPFacilitatorClient({ url: env.X402_FACILITATOR_URL! });
  const loadFeed = deps.loadFeed ?? ((takeId: string) => loadEvidenceFeed(deps.db, takeId, new Date(clock.now())));

  /** The price as atomic units of the sell asset (at least 1). */
  async function priceOf(): Promise<AssetAmount> {
    if (asset === "USDC") return { asset: usdcAssetIds(env, network)[0]!, amount: String(Math.max(1, Math.round(price * 1e6))) };
    const tick = await deps.prices!.latest("HBAR/USD");
    if (!(tick.price > 0)) throw new Error("no HBAR price");
    return { asset: HBAR_ASSET_ID, amount: String(Math.max(1, Math.ceil((price / tick.price) * 1e8))) };
  }

  const server = new x402ResourceServer(facilitator).register(caip2, new ExactHederaScheme());
  server.onAfterSettle(async (ctx) => {
    const request = (ctx.transportContext as HTTPTransportContext | undefined)?.request;
    const takeId = request ? TAKE_PATH.exec(request.path)?.[1] : undefined;
    const amount = BigInt(ctx.requirements.amount);
    const value = await valueOf({ env, prices: deps.prices, clock }, network, ctx.requirements.asset, amount);
    const payment: X402Payment = {
      direction: "sell",
      ...(takeId ? { takeId } : {}),
      endpoint: request?.path ?? EVIDENCE_PATH,
      amount: ctx.requirements.amount,
      token: value?.symbol ?? (ctx.requirements.asset === HBAR_ASSET_ID ? "HBAR" : "USDC"),
      assetId: ctx.requirements.asset,
      usd: value?.usd ?? price,
      ...(ctx.result.transaction ? { txId: ctx.result.transaction } : {}),
      ...(ctx.result.payer ? { payer: ctx.result.payer } : {}),
      payTo: ctx.requirements.payTo,
      network: caip2,
      status: "settled",
    };
    let rowId: number | undefined;
    try {
      rowId = (await recordPayment(deps.db, payment)).id;
    } catch (err) {
      logger.error("x402 sale could not be recorded", { err: err instanceof Error ? err.message : String(err) });
    }
    if (!deps.hcs) return;
    try {
      const res = await deps.hcs.publish(
        buildEnvelope({
          type: "X402_PAYMENT",
          ...(payment.takeId ? { takeId: payment.takeId } : {}),
          ts: clock.now(),
          ...(payment.txId ? { refs: { txs: [payment.txId] } } : {}),
          body: {
            kind: "x402_payment",
            direction: "sell",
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
      if (rowId) await setPaymentHcsSeq(deps.db, rowId, res.seq);
    } catch (err) {
      logger.warn("X402_PAYMENT envelope for a sale could not be published", { err: err instanceof Error ? err.message : String(err) });
    }
  });

  const routes: RoutesConfig = {
    [`GET ${EVIDENCE_PATH}`]: {
      accepts: { scheme: "exact", network: caip2, payTo: deps.payTo!, price: () => priceOf(), maxTimeoutSeconds: 60 },
      description: "Live evidence graph and conviction series of one take (hash-checkable against its HCS topic)",
      mimeType: "application/json",
      unpaidResponseBody: () => ({ contentType: "application/json", body: { error: "payment_required", description: "pay with x402 to read this take's evidence feed" } }),
    },
  };

  // 404 / 400 before the payment middleware: nobody pays for a take that does not exist.
  app.use(EVIDENCE_PATH, async (c: Context, next) => {
    if (c.req.method !== "GET") return next();
    const id = TakeIdSchema.safeParse(c.req.param("id"));
    if (!id.success) return c.json({ error: { code: "validation_error", message: "invalid take id (expected a bytes32 hex string)" } }, 400);
    const exists = await deps.db.query("SELECT 1 FROM takes WHERE id = $1", [id.data]);
    if (exists.rowCount === 0) return c.json({ error: { code: "not_found", message: "take not found" } }, 404);
    return next();
  });
  app.use(EVIDENCE_PATH, paymentMiddleware(routes, server));
  app.get(EVIDENCE_PATH, async (c) => {
    const takeId = TakeIdSchema.parse(c.req.param("id"));
    const feed = await loadFeed(takeId);
    if (!feed) return c.json({ error: { code: "not_found", message: "take not found" } }, 404);
    return c.json(feed);
  });
  return { enabled: true };
}
