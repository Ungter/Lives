// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {ISwapRouterV2} from "../interfaces/ISwapRouterV2.sol";
import {IVaultAdapter} from "../interfaces/IVaultAdapter.sol";
import {SafeToken} from "../libraries/SafeToken.sol";
import {AdapterBase} from "./AdapterBase.sol";

/// @title SaucerSwapV2Adapter
/// @notice TakeVault adapter for SaucerSwap V2 (Uniswap V3 style `exactInput`). The path is token | fee (3 bytes) | token | ...; the
///         output goes straight to the vault. Token-to-token only: native HBAR legs use WHBAR (wrap/unwrap are separate steps).
contract SaucerSwapV2Adapter is IVaultAdapter, AdapterBase {
    using SafeToken for address;

    ISwapRouterV2 public immutable ROUTER;

    error NativeNotSupported();

    event Swapped(address indexed vault, address tokenIn, uint256 amountIn, address tokenOut, uint256 amountOut);

    constructor(ISwapRouterV2 router) {
        ROUTER = router;
    }

    function swapExactIn(address tokenIn, uint256 amountIn, address tokenOut, uint256 minOut, bytes calldata path, uint256 deadline)
        external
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
        if (tokenIn == address(0) || tokenOut == address(0)) revert NativeNotSupported();
        if (tokenIn == tokenOut) revert TokenMismatch(tokenIn, tokenOut);
        if (minOut == 0) revert ZeroMinOut();
        if (path.length < 43 || (path.length - 20) % 23 != 0) revert BadPath();
        if (_firstAddress(path) != tokenIn) revert TokenMismatch(tokenIn, _firstAddress(path));
        if (_lastAddress(path) != tokenOut) revert TokenMismatch(tokenOut, _lastAddress(path));

        _pull(tokenIn, amountIn);
        uint256 before = _balanceOf(tokenOut, msg.sender);
        tokenIn.safeApprove(address(ROUTER), amountIn);
        ROUTER.exactInput(
            ISwapRouterV2.ExactInputParams({path: path, recipient: msg.sender, deadline: deadline, amountIn: amountIn, amountOutMinimum: minOut})
        );
        tokenIn.safeApprove(address(ROUTER), 0);
        out = _balanceOf(tokenOut, msg.sender) - before;
        if (out < minOut) revert MinOutNotMet(out, minOut);
        _refund(tokenIn);
        emit Swapped(msg.sender, tokenIn, amountIn, tokenOut, out);
        return (tokenOut, out);
    }
}
