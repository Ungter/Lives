// STUB (lane C, M7): replaced by the off-chain watcher (kill-condition monitoring with automatic exit).
import type { Db } from "../db/client.js";
import type { MirrorClient } from "../lib/mirror.js";
import type { Logger } from "../lib/log.js";
import type { Clock, ExecutorPort, GraphEvents, HcsPublisher, PriceSource, Stoppable } from "../shared/ports.js";
import type { KillCondition, KillEvaluation, KillSnapshot, Network } from "../shared/schemas.js";

export interface WatcherDeps {
  network: Network;
  db: Db;
  prices: PriceSource;
  executor: ExecutorPort;
  hcs: HcsPublisher;
  mirror?: MirrorClient;
  events?: GraphEvents;
  clock?: Clock;
  logger?: Logger;
}

/** Subscribes to prices and polls open takes; on a triggered kill condition calls executor.exitTake(takeId, reason, 'rule'). */
export function startWatcher(deps: WatcherDeps): Stoppable {
  throw new Error(`not implemented: lane C (watcher) startWatcher(${deps.network})`);
}

/**
 * Pure: evaluates each kill condition against a snapshot. Stale or missing inputs yield decidable=false and never trigger
 * (never exit on stale data, section 9).
 */
export function evaluateKillConditions(conditions: readonly KillCondition[], snapshot: KillSnapshot): KillEvaluation[] {
  throw new Error(`not implemented: lane C (watcher) evaluateKillConditions(${conditions.length}, ${snapshot.now})`);
}
