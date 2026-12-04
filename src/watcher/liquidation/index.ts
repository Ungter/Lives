// STUB (lane D, M11): replaced by the Bonzo liquidation monitor.
import type { Db } from "../../db/client.js";
import type { Logger } from "../../lib/log.js";
import type { MirrorClient } from "../../lib/mirror.js";
import type { Clock, PriceSource, Stoppable } from "../../shared/ports.js";
import type { FlashDeps } from "../../flash/index.js";

export interface LiquidationDeps {
  flash: FlashDeps;
  db: Db;
  mirror: MirrorClient;
  prices: PriceSource;
  /** Minimum profit (base units of the debt asset) a liquidation must clear after premium and price impact. */
  minProfit: string;
  clock?: Clock;
  logger?: Logger;
}

/**
 * Discovers borrowers from Bonzo Borrow/Deposit logs (-> bonzo_positions), re-reads health factors on price updates and,
 * for HF < 1, simulates profit and executes a flash liquidation within policy caps (dry-run unless LIVE_TX=1).
 */
export function startLiquidationMonitor(deps: LiquidationDeps): Stoppable {
  throw new Error(`not implemented: lane D (liquidation) startLiquidationMonitor(${deps.minProfit})`);
}
