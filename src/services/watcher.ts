// Watcher service: kill-condition watcher (rule exits through executor.exitTake) + market sampler (oracle evidence) + the Bonzo
// liquidation monitor (flash liquidation, dry-run unless LIVE_TX=1).
import type { Stoppable } from "../shared/ports.js";
import { startLiquidationMonitor } from "../watcher/liquidation/index.js";
import type { LiquidationMonitor } from "../watcher/liquidation/index.js";
import { startWatcher, type Watcher } from "../watcher/index.js";
import { startMarketSampler, type EvidenceAgent } from "./agent.js";
import type { Runtime } from "./runtime.js";

export interface WatcherServices extends Stoppable {
  watcher: Watcher;
  liquidation?: LiquidationMonitor;
}

export interface WatcherServiceOptions {
  /** Evidence agent: woken when a rule fires (decision node) and fed oracle findings by the sampler. */
  agent?: EvidenceAgent;
  /** Start the market sampler (default: when an agent is given). */
  sampler?: boolean;
  samplerIntervalMs?: number;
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
    const sampler = startMarketSampler({
      db: rt.db,
      prices: rt.prices,
      agent: options.agent,
      network: rt.network,
      intervalMs: options.samplerIntervalMs ?? Math.max(rt.env.WATCHER_INTERVAL_MS * 4, 60_000),
    });
    stops.push(() => sampler.stop());
  }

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
