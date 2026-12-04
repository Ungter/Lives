// STUB (lane D, M11): replaced by the flash executor client (Bonzo state reads, strategy planning, execution).
import type { Env } from "../config/env.js";
import type { Db } from "../db/client.js";
import type { Logger } from "../lib/log.js";
import type { MirrorClient } from "../lib/mirror.js";
import type { HederaPublicClient } from "../lib/rpc.js";
import type { HcsPublisher, PolicyEngine, PriceSource } from "../shared/ports.js";
import type { BonzoAccountState, FlashPlan, FlashRequest, FlashRun } from "../shared/schemas.js";

export interface FlashDeps {
  env: Env;
  /** Flash runs are testnet-only (Bonzo mainnet is paused). */
  mirror: MirrorClient;
  rpc: HederaPublicClient;
  db?: Db;
  hcs?: HcsPublisher;
  policy?: PolicyEngine;
  prices?: PriceSource;
  logger?: Logger;
}

/** Bonzo getUserAccountData for an EVM address or Hedera ID (reads only). */
export function readBonzoState(deps: FlashDeps, account: string): Promise<BonzoAccountState> {
  throw new Error(`not implemented: lane D (flash) readBonzoState(${account}, ${typeof deps})`);
}

/** Computes parameters off-chain (reserve data, router quotes, FLASHLOAN_PREMIUM_TOTAL) and simulates via mirror /contracts/call. */
export function planFlash(deps: FlashDeps, request: FlashRequest): Promise<FlashPlan> {
  throw new Error(`not implemented: lane D (flash) planFlash(${request.strategy}, ${typeof deps})`);
}

/** Runs the policy check, sends (only with LIVE_TX=1 and options.dryRun !== true), records flash_runs and logs FLASH_EXECUTED to HCS. */
export function executeFlash(deps: FlashDeps, plan: FlashPlan, options: { dryRun?: boolean } = {}): Promise<FlashRun> {
  throw new Error(`not implemented: lane D (flash) executeFlash(${plan.request.strategy}, ${typeof deps}, ${options.dryRun})`);
}
