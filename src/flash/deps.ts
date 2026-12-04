import type { Env } from "../config/env.js";
import type { Db } from "../db/client.js";
import type { TxSender } from "../executor/types.js";
import type { Logger } from "../lib/log.js";
import type { MirrorClient } from "../lib/mirror.js";
import type { HederaPublicClient } from "../lib/rpc.js";
import type { Clock, HcsPublisher, PolicyEngine, PriceSource } from "../shared/ports.js";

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
  /** Deployed FlashExecutor (0x address or Hedera contract ID). Required to plan and execute; reads need only rpc. */
  executorAddress?: string;
  /** Transaction sender (the same TxSender the executor uses). Only consulted when LIVE_TX=1 and the run is not a dry run. */
  sender?: TxSender;
  /** Operator EVM address that owns the position. Defaults to the EVM alias of HEDERA_TESTNET_OPERATOR_ID from the mirror node. */
  operatorAddress?: string;
  clock?: Clock;
}
