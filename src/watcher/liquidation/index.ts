// Bonzo liquidation monitor (lane D, M11). Discovers borrowers from Borrow/Deposit logs (-> bonzo_positions), re-reads health
// factors on price updates and on a timer and, for HF < 1, simulates profit and runs a flash liquidation (dry-run unless LIVE_TX=1).
export { startLiquidationMonitor, pairForReserve } from "./monitor.js";
export type { LiquidationDeps, LiquidationMonitor, LiquidationOutcome, PositionSnapshot } from "./monitor.js";
export { decodeBonzoLog, BORROW_TOPIC, DEPOSIT_TOPIC } from "./decode.js";
export type { PositionEvent } from "./decode.js";
export { evaluateLiquidation } from "./profit.js";
export type { ProfitDecision, ProfitInput } from "./profit.js";
