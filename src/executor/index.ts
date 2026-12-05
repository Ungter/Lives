// Execution engine (PROPOSAL 6.4, M4): simulation before every EVM step, policy at every stage, idempotent sends, sagas.
export { createExecutor } from "./executor.js";
export type { DecisionMeta, ExecutorDeps, ExecutorHandle, TxSender, SendResult, NativeAction, BalanceChange, Compensator, CompensationContext } from "./types.js";
export { createSdkSender, buildEvmTransaction, buildNativeTransaction, SendUncertainError } from "./sender.js";
export { orderSteps, groupSteps, PlanGraphError } from "./dag.js";
export { createLedger, decideClaim, type Ledger, type ExecutionRow, type ClaimAction } from "./ledger.js";
export { accountingFromResult, addAmounts, heldAmount, COST_USD_MICROS } from "./accounting.js";
export { oracleMinOut } from "./pricing.js";
export { TakeNotFoundError } from "./store.js";
