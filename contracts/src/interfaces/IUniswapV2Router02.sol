// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice Uniswap v2 router subset. SaucerSwap V1 (router 0.0.19264 on testnet) exposes the same interface.
interface IUniswapV2Router02 {
    function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] calldata path, address to, uint256 deadline)
        external
        returns (uint256[] memory amounts);
    function getAmountsOut(uint256 amountIn, address[] calldata path) external view returns (uint256[] memory amounts);
    /// @dev "ETH" is HBAR: `msg.value` is in tinybars and the path starts (or ends) with WHBAR.
    function swapExactETHForTokens(uint256 amountOutMin, address[] calldata path, address to, uint256 deadline)
        external
        payable
        returns (uint256[] memory amounts);
    function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, address[] calldata path, address to, uint256 deadline)
        external
        returns (uint256[] memory amounts);
}
