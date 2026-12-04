// STUB (lane B, M4): replaced by the execution engine (simulation, sagas, idempotency).
import type { Env } from "../config/env.js";
import type { Db } from "../db/client.js";
import type { MirrorClient } from "../lib/mirror.js";
import type { HederaPublicClient } from "../lib/rpc.js";
import type { Logger } from "../lib/log.js";
import type { Clock, ExecutorPort, GraphEvents, HcsPublisher, PolicyEngine, VenueAdapter } from "../shared/ports.js";
import type { Network } from "../shared/schemas.js";

export interface ExecutorDeps {
  env: Env;
  network: Network;
  db: Db;
  venues: readonly VenueAdapter[];
  policy: PolicyEngine;
  hcs: HcsPublisher;
  mirror: MirrorClient;
  rpc?: HederaPublicClient;
  events?: GraphEvents;
  clock?: Clock;
  logger?: Logger;
}

/**
 * Executes Plans as a saga: simulate every EVM step (mirror /contracts/call estimate), run steps in DAG order,
 * honour idempotency keys, compensate on failure, publish HCS messages. Dry-run unless env.LIVE_TX.
 */
export function createExecutor(deps: ExecutorDeps): ExecutorPort {
  throw new Error(`not implemented: lane B (executor) createExecutor(${deps.network})`);
}
