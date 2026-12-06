// Watcher service: kill-condition watcher (rule exits through executor.exitTake) + market sampler (oracle evidence) + the Bonzo
// liquidation monitor (flash liquidation, dry-run unless LIVE_TX=1).
import { createPgTakeRepo } from "../api/repo.pg.js";
import { getProfile } from "../memory/index.js";
import type { ExecutorPort, Stoppable } from "../shared/ports.js";
import { buildConditionalTakes } from "../conditional/runtime.js";
import { startLimitOrderTracker } from "../conditional/controller.js";
import { createPgTriggerStore, startEntryTriggers } from "./triggers.js";
import { startLiquidationMonitor } from "../watcher/liquidation/index.js";
import type { LiquidationMonitor } from "../watcher/liquidation/index.js";
import { startWatcher, type Watcher } from "../watcher/index.js";
import type { PaidNewsSource } from "../x402/news.js";
import { startMarketSampler, type EvidenceAgent } from "./agent.js";
import type { Runtime } from "./runtime.js";
import { buildX402 } from "./x402.js";

export interface WatcherServices extends Stoppable {
  watcher: Watcher;
  liquidation?: LiquidationMonitor;
}

export interface WatcherServiceOptions {
  /** Evidence agent: woken when a rule fires (decision node) and fed oracle findings by the sampler. */
  agent?: EvidenceAgent;
  /** Executor used for armed takes whose entry fired (default: the runtime's; pass the seeding wrapper so the graph is seeded). */
  executor?: ExecutorPort;
  /** Start the market sampler (default: when an agent is given). */
  sampler?: boolean;
  samplerIntervalMs?: number;
  /** Paid news (x402, N4) for the sampler. Default: built from X402_NEWS_ENDPOINTS when the sampler runs; pass `false` to disable. */
  news?: PaidNewsSource | false;
}

export function startWatcherServices(rt: Runtime, options: WatcherServiceOptions = {}): WatcherServices {
  const stops: (() => Promise<void>)[] = [];

  const watcher = startWatcher({
    network: rt.network,
    db: rt.db,
    prices: rt.prices,
    executor: rt.executor,
    hcs: rt.hcs,
    mirror: rt.mirror,
    events: rt.events,
    intervalMs: rt.env.WATCHER_INTERVAL_MS,
    ...(rt.healthFactors ? { healthFactors: rt.healthFactors } : {}),
    ...(options.agent ? { onFire: (info) => options.agent!.recordRuleExit(info) } : {}),
  });
  stops.push(() => watcher.stop());

  if (options.agent && (options.sampler ?? true)) {
    const x402 = options.news === undefined ? buildX402(rt) : undefined;
    const news = options.news === false ? undefined : options.news ?? x402?.news;
    rt.logger.info("market sampler up", {
      paidNews: news ? (x402 ? x402.endpoints.map((e) => e.replace(/^https?:\/\//, "").split(/[/?#]/)[0]) : "custom") : "off (X402_NEWS_ENDPOINTS unset)",
      ...(x402 ? { paying: x402.client.live } : {}),
    });
    const sampler = startMarketSampler({
      db: rt.db,
      prices: rt.prices,
      agent: options.agent,
      network: rt.network,
      ...(news ? { news } : {}),
      intervalMs: options.samplerIntervalMs ?? Math.max(rt.env.WATCHER_INTERVAL_MS * 4, 60_000),
    });
    stops.push(() => sampler.stop());
  }

  // Conditional takes: armed by the API, fired here when their entry condition crosses.
  const triggers = startEntryTriggers({
    repo: createPgTakeRepo(rt.db),
    store: createPgTriggerStore(rt.db, rt.network),
    prices: rt.prices,
    executor: options.executor ?? rt.executor,
    events: rt.events,
    getProfile: (userId) => getProfile(rt.db, userId),
    liveTx: rt.env.LIVE_TX,
    intervalMs: rt.env.WATCHER_INTERVAL_MS,
  });
  stops.push(() => triggers.stop());

  // SODAX limit orders of conditional takes: fill -> open, failure -> rejected, expiry -> cancel the intent.
  const limitOrders = startLimitOrderTracker(buildConditionalTakes(rt), { intervalMs: rt.env.WATCHER_INTERVAL_MS, logger: rt.logger });
  stops.push(() => limitOrders.stop());

  let liquidation: LiquidationMonitor | undefined;
  if (rt.env.LIQUIDATION_MONITOR && rt.flashDeps) {
    liquidation = startLiquidationMonitor({
      flash: rt.flashDeps,
      db: rt.db,
      mirror: rt.mirror,
      prices: rt.prices,
      minProfit: rt.env.LIQUIDATION_MIN_PROFIT,
      dryRun: !rt.env.LIVE_TX,
    });
    stops.push(() => liquidation!.stop());
  } else if (rt.env.LIQUIDATION_MONITOR) {
    rt.logger.warn("LIQUIDATION_MONITOR is set but flash is testnet only; monitor not started", { network: rt.network });
  }

  return {
    watcher,
    ...(liquidation ? { liquidation } : {}),
    async stop() {
      await Promise.allSettled(stops.map((s) => s()));
    },
  };
}
