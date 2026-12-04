// Minimal ABIs for the SaucerSwap contracts we call. Signatures from docs.saucerswap.finance/developers (V1 router = Uniswap V2 Router02 style,
// V2 = Uniswap V3 style with `deadline` inside ExactInputParams and Hedera-specific unwrapWHBAR).
import { parseAbi } from "viem";

export const v1RouterAbi = parseAbi([
  "function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)",
  "function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[] amounts)",
  // Despite the Uniswap names, "ETH" means HBAR: msg.value is in TINYBARS (8 dp) and path[0]/path[last] is the WHBAR token.
  "function swapExactETHForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable returns (uint256[] amounts)",
  "function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[] amounts)",
  "function swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)",
  "function swapExactETHForTokensSupportingFeeOnTransferTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable",
  "function swapExactTokensForETHSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)",
  "function WHBAR() view returns (address)",
]);

export const quoterV2Abi = parseAbi([
  "function quoteExactInput(bytes path, uint256 amountIn) returns (uint256 amountOut, uint160[] sqrtPriceX96AfterList, uint32[] initializedTicksCrossedList, uint256 gasEstimate)",
]);

export const v2RouterAbi = parseAbi([
  "function exactInput((bytes path, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum) params) payable returns (uint256 amountOut)",
  "function multicall(bytes[] data) payable returns (bytes[] results)",
  "function refundETH() payable",
  "function unwrapWHBAR(uint256 amountMinimum, address recipient) payable",
]);

export const positionManagerAbi = parseAbi([
  "function mint((address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, address recipient, uint256 deadline) params) payable returns (uint256 tokenSN, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "function multicall(bytes[] data) payable returns (bytes[] results)",
  "function refundETH() payable",
]);

export const v2FactoryAbi = parseAbi(["function mintFee() view returns (uint256)"]);

/** Fee tiers of SaucerSwap V2 in hundredths of a bip (0.05%, 0.15%, 0.30%, 1.00%). */
export const V2_FEE_TIERS = [500, 1500, 3000, 10000] as const;
export type V2FeeTier = (typeof V2_FEE_TIERS)[number];

/** Tick spacing per fee tier. 500/3000/10000 follow Uniswap V3; 1500 -> 30 is [verify]. */
export const V2_TICK_SPACING: Readonly<Record<V2FeeTier, number>> = { 500: 10, 1500: 30, 3000: 60, 10000: 200 };
