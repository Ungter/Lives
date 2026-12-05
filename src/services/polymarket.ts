// Polymarket service wiring (N12): the runtime's collaborators assembled into src/polymarket, the cron jobs (float, sweep, redemption) and the
// user order/fill stream. Dry-run unless LIVE_TX=1 AND POLYMARKET_ENABLED=1 AND a Session Key + Deposit Wallet are configured. Nothing here
// sends money by itself: refills and sweeps are SODAX intents behind a wallet-bound gateway that is not part of the default runtime.
import { operatorFor } from "../config/env.js";
import { createLogger } from "../lib/log.js";
import {
  createClobReader,
  createClobTrader,
  createFloatManager,
  createGammaClient,
  createPolyBridgeClient,
  createPolymarketService,
  createViemPolygonWallet,
  floatConfigFromEnv,
  polymarketServiceConfig,
  startUserStream,
  type ClobTrader,
  type FloatManager,
  type PolymarketService,
  type RedeemPort,
  type WithdrawPort,
} from "../polymarket/index.js";
import type { PolymarketToolPort } from "../tools/index.js";
import type { Stoppable } from "../shared/ports.js";
import { evmAddressFromPrivateKey } from "../lib/rpc.js";
import type { CronScheduler } from "./cron.js";
import type { Runtime } from "./runtime.js";

export interface PolymarketServices {
  service: PolymarketService;
  float: FloatManager;
  /** Port for the HAK tools (search, orders, move, cancel). */
  toolPort: PolymarketToolPort;
  /** The Session Key's CLOB trader; present only when orders are live. */
  trader?: ClobTrader;
}

export interface BuildPolymarketOptions {
  fetchImpl?: typeof fetch;
  /** The owner's withdraw signer for sweeps and the owner's redeem sender; absent = those steps park as awaiting_owner. */
  withdraw?: WithdrawPort;
  redeem?: RedeemPort;
}

export function buildPolymarket(rt: Runtime, options: BuildPolymarketOptions = {}): PolymarketServices {
  const { env } = rt;
  const base = rt.polymarket;
  const log = createLogger("polymarket");
  const operator = operatorFor(env, rt.network);
  const trader = base.live && env.POLYMARKET_SESSION_KEY && env.POLYMARKET_DEPOSIT_WALLET ? createClobTrader({ host: env.POLYMARKET_CLOB_URL, sessionKey: env.POLYMARKET_SESSION_KEY, depositWallet: env.POLYMARKET_DEPOSIT_WALLET, polygonRpcUrl: env.POLYGON_RPC_URL }) : undefined;
  const clob = { ...createClobReader({ baseUrl: env.POLYMARKET_CLOB_URL, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) }), ...(trader ? { trader } : {}) };
  const polygon = base.live && operator ? createViemPolygonWallet({ privateKey: operator.privateKeyHex, rpcUrl: env.POLYGON_RPC_URL }) : undefined;
  const ownPolygon = env.POLY_POLYGON_ADDRESS ?? (operator ? evmAddressFromPrivateKey(operator.privateKeyHex) : undefined);

  const float = createFloatManager({
    store: base.store,
    cfg: floatConfigFromEnv(env),
    live: base.live,
    ...(rt.venues.find((v) => v.id === "sodax") ? { sodax: rt.venues.find((v) => v.id === "sodax")! } : {}),
    bridge: createPolyBridgeClient({ baseUrl: env.POLYMARKET_BRIDGE_URL, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) }),
    ...(polygon ? { polygon } : {}),
    route: env.POLY_SODAX_ROUTE,
    ...(env.POLYMARKET_DEPOSIT_WALLET ? { depositWallet: env.POLYMARKET_DEPOSIT_WALLET } : {}),
    ...(rt.account ? { operatorAddress: rt.account } : {}),
    ...(ownPolygon ? { ownPolygonAddress: ownPolygon } : {}),
    ...(options.withdraw ? { withdraw: options.withdraw } : {}),
    ...(trader ? { trader } : {}),
    hcs: rt.hcs,
    logger: createLogger("polymarket:float"),
  });

  const service = createPolymarketService({
    cfg: polymarketServiceConfig(env, base),
    store: base.store,
    gamma: createGammaClient({ baseUrl: env.POLYMARKET_GAMMA_URL, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) }),
    clob,
    llm: rt.llm,
    policy: rt.policy,
    hcs: rt.hcs,
    eligibility: base.gate,
    float,
    ...(options.redeem ? { redeemPort: options.redeem } : {}),
    ...(env.POLYMARKET_SESSION_KEY ? { sessionKeyAddress: evmAddressFromPrivateKey(env.POLYMARKET_SESSION_KEY) } : {}),
    logger: log,
  });
  rt.polymarket.service = service;

  const toolPort: PolymarketToolPort = {
    async search(query) {
      const found = await service.search(query);
      return found.kept.map((m) => ({ id: m.id, question: m.question, resolutionSource: m.resolutionSource, ...(m.endDate ? { endDate: m.endDate } : {}), liquidityUsd: m.liquidityUsd }));
    },
    async orders(takeId) {
      return (await service.openOrders(takeId)).map((o) => ({ id: o.id, ...(o.takeId ? { takeId: o.takeId } : {}), marketId: o.marketId, question: o.question, outcome: o.outcome, side: o.side, price: o.price, size: o.size, filled: o.filled, status: o.status, dryRun: o.dryRun }));
    },
    async moveOrder(orderId, price, reason) {
      const out = await service.moveOrder(orderId, price, reason);
      return { status: out.status, reason: out.reason, ...(out.order ? { orderId: out.order.id } : {}) };
    },
    async cancelOrder(orderId, reason) {
      const done = await service.cancelOrder(orderId, reason);
      return { status: done?.status ?? "not_found" };
    },
  };
  rt.polymarket.toolPort = toolPort;
  return { service, float, toolPort, ...(trader ? { trader } : {}) };
}

/**
 * Float, sweep and redemption jobs (the cron registry) plus the user stream when orders are live. Only for an enabled, eligible account:
 * a disabled feature registers nothing and an ineligible account never refills.
 */
export function startPolymarketJobs(rt: Runtime, pm: PolymarketServices, cron: CronScheduler): Stoppable {
  const { env } = rt;
  const base = rt.polymarket;
  const log = createLogger("polymarket:jobs");
  if (!base.enabled) return { stop: async () => undefined };
  const eligible = async (): Promise<boolean> => {
    const status = await base.gate.status();
    if (!status.eligible) log.warn("polymarket jobs skipped: not eligible", { reason: status.reason });
    return status.eligible;
  };
  cron.registerJob({
    name: "polymarket-float",
    everyMs: 60_000,
    async run() {
      await pm.float.advanceAll();
      if (await eligible()) await pm.float.manage();
    },
  });
  cron.registerJob({
    name: "polymarket-sweep",
    dailyAtUtcHour: env.POLY_SWEEP_HOUR_UTC,
    async run() {
      if (await eligible()) await pm.float.manage({ scheduled: true });
    },
  });
  cron.registerJob({ name: "polymarket-redeem", everyMs: 600_000, run: async () => void (await pm.service.redeemResolved()) });

  const trader = pm.trader;
  if (!trader) return { stop: async () => undefined };
  const stream = startUserStream({
    url: env.POLYMARKET_WS_URL,
    auth: () => trader.streamAuth(),
    markets: async () => [...new Set((await base.store.listOrders({ statuses: ["open", "partial"] })).map((o) => o.conditionId).filter(Boolean))],
    onEvent: (event) => pm.service.applyStreamEvent(event),
    logger: createLogger("polymarket:stream"),
  });
  return { stop: () => stream.stop() };
}
