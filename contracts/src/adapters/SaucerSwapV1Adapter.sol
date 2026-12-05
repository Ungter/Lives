// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IUniswapV2Router02} from "../interfaces/IUniswapV2Router02.sol";
import {IVaultAdapter} from "../interfaces/IVaultAdapter.sol";
import {SafeToken} from "../libraries/SafeToken.sol";
import {AdapterBase} from "./AdapterBase.sol";

/// @title SaucerSwapV1Adapter
/// @notice TakeVault adapter for SaucerSwap V1 (Uniswap V2 router interface). Pulls exactly `amountIn` from the vault, swaps along the
///         packed path (token | token | ...), delivers the output straight to the vault, checks `minOut` on the vault's balance.
///         Native HBAR on either end goes through the router's ETH functions (the path then starts/ends with WHBAR).
contract SaucerSwapV1Adapter is IVaultAdapter, AdapterBase {
    using SafeToken for address;

    IUniswapV2Router02 public immutable ROUTER;
    address public immutable WHBAR;

    event Swapped(address indexed vault, address tokenIn, uint256 amountIn, address tokenOut, uint256 amountOut);

    constructor(IUniswapV2Router02 router, address whbar) {
        ROUTER = router;
        WHBAR = whbar;
    }

    /// @notice `execute` entry: swap with an operator-chosen `minOut` and `deadline`.
    function swapExactIn(address tokenIn, uint256 amountIn, address tokenOut, uint256 minOut, bytes calldata path, uint256 deadline)
        external
        payable
        returns (address, uint256)
    {
        return _swap(tokenIn, amountIn, tokenOut, minOut, path, deadline);
    }

    /// @inheritdoc IVaultAdapter
    function exit(address tokenIn, uint256 amountIn, address tokenOut, uint256 minOut, bytes calldata path)
        external
        returns (address, uint256)
    {
        return _swap(tokenIn, amountIn, tokenOut, minOut, path, block.timestamp);
    }

    function _swap(address tokenIn, uint256 amountIn, address tokenOut, uint256 minOut, bytes calldata path, uint256 deadline)
        internal
        returns (address, uint256 out)
    {
        if (minOut == 0) revert ZeroMinOut();
        address[] memory hops = _decode(path);
        address first = tokenIn == address(0) ? WHBAR : tokenIn;
        address last = tokenOut == address(0) ? WHBAR : tokenOut;
        if (hops[0] != first) revert TokenMismatch(first, hops[0]);
        if (hops[hops.length - 1] != last) revert TokenMismatch(last, hops[hops.length - 1]);
        if (tokenIn == tokenOut) revert TokenMismatch(tokenIn, tokenOut);

        _pull(tokenIn, amountIn);
        uint256 before = _balanceOf(tokenOut, msg.sender);
        if (tokenIn == address(0)) {
            ROUTER.swapExactETHForTokens{value: amountIn}(minOut, hops, msg.sender, deadline);
        } else {
            tokenIn.safeApprove(address(ROUTER), amountIn);
            if (tokenOut == address(0)) ROUTER.swapExactTokensForETH(amountIn, minOut, hops, msg.sender, deadline);
            else ROUTER.swapExactTokensForTokens(amountIn, minOut, hops, msg.sender, deadline);
            tokenIn.safeApprove(address(ROUTER), 0);
        }
        out = _balanceOf(tokenOut, msg.sender) - before;
        if (out < minOut) revert MinOutNotMet(out, minOut);
        _refund(tokenIn);
        emit Swapped(msg.sender, tokenIn, amountIn, tokenOut, out);
        return (tokenOut, out);
    }

    function _decode(bytes calldata path) internal pure returns (address[] memory hops) {
        if (path.length < 40 || path.length % 20 != 0) revert BadPath();
        uint256 n = path.length / 20;
        hops = new address[](n);
        for (uint256 i = 0; i < n; i++) {
            hops[i] = address(bytes20(path[i * 20:i * 20 + 20]));
        }
    }
}
