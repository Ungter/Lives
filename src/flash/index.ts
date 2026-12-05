// Flash executor client (lane D, M11): Bonzo state reads, strategy planning, simulation and (gated) execution.
// The on-chain side is contracts/src/FlashExecutor.sol; its ABI is committed in ./abi/FlashExecutor.json.
export type { FlashDeps } from "./deps.js";
export { readBonzoState, readBonzoMarket, readUserAccountData, readAssetPrices, resolveAccountAddress, bonzoAddresses, findReserve } from "./bonzo.js";
export type { BonzoAddresses, BonzoMarket, BonzoReserve, UserAccountData } from "./bonzo.js";
export { planFlash, FlashPlanError, resolveOperator } from "./plan.js";
export type { FlashPlanRequest } from "./plan.js";
export { executeFlash } from "./execute.js";
export * as deleverage from "./deleverage.js";
export { flashExecutorAbi } from "./abis.js";
export * as flashMath from "./math.js";
