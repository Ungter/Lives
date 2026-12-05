// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice SaucerSwap V2 SwapRouter (Uniswap v3 style): `exactInput` with the `deadline` inside the params. Path: token | fee (3 bytes) | token ...
interface ISwapRouterV2 {
    struct ExactInputParams {
        bytes path;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
    }

    function exactInput(ExactInputParams calldata params) external payable returns (uint256 amountOut);
}
