// Minimal ABIs of the contracts the flash client reads. FlashExecutor's own ABI is committed as JSON in ./abi/.
import { parseAbi, type Abi } from "viem";
import flashExecutorJson from "./abi/FlashExecutor.json" with { type: "json" };

export const flashExecutorAbi = flashExecutorJson as Abi;

const reserveData =
  "(uint256 configuration,uint128 liquidityIndex,uint128 variableBorrowIndex,uint128 currentLiquidityRate,uint128 currentVariableBorrowRate,uint128 currentStableBorrowRate,uint40 lastUpdateTimestamp,address aTokenAddress,address stableDebtTokenAddress,address variableDebtTokenAddress,address interestRateStrategyAddress,uint8 id)";

/** Aave v2 LendingPool (Bonzo Lend). Events are the ones the liquidation monitor decodes. */
export const lendingPoolAbi = parseAbi([
  `function getReserveData(address asset) view returns (${reserveData})`,
  "function getReservesList() view returns (address[])",
  "function getUserAccountData(address user) view returns (uint256 totalCollateralETH,uint256 totalDebtETH,uint256 availableBorrowsETH,uint256 currentLiquidationThreshold,uint256 ltv,uint256 healthFactor)",
  "function FLASHLOAN_PREMIUM_TOTAL() view returns (uint256)",
  "function paused() view returns (bool)",
  "event Deposit(address indexed reserve,address user,address indexed onBehalfOf,uint256 amount,uint16 indexed referral)",
  "event Borrow(address indexed reserve,address user,address indexed onBehalfOf,uint256 amount,uint256 borrowRateMode,uint256 borrowRate,uint16 indexed referral)",
]);

export const addressesProviderAbi = parseAbi([
  "function getLendingPool() view returns (address)",
  "function getPriceOracle() view returns (address)",
]);

/** AaveProtocolDataProvider. */
export const dataProviderAbi = parseAbi(["function getAllReservesTokens() view returns ((string symbol,address tokenAddress)[])"]);

export const priceOracleAbi = parseAbi(["function getAssetPrice(address asset) view returns (uint256)"]);

export const erc20Abi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
]);

/** SaucerSwap V1 router (Uniswap v2 interface). */
export const routerAbi = parseAbi([
  "function getAmountsOut(uint256 amountIn,address[] path) view returns (uint256[] amounts)",
  "function getAmountsIn(uint256 amountOut,address[] path) view returns (uint256[] amounts)",
]);
