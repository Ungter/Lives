// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice What every TakeVault adapter looks like (PROPOSAL 6.7).
///
/// Adapters are stateless: they pull an exact amount from `msg.sender` (the vault) with `transferFrom`, act, return the output to
/// `msg.sender`, and emit an event. Every function the vault may `execute` starts with the same three arguments, which the vault reads
/// from the calldata to enforce its limits and balance checks:
///
///     fn(address tokenIn, uint256 amountIn, address tokenOut, ...)  returns (address tokenOut, uint256 amountOut)
///
/// `address(0)` means native HBAR in tinybars: as `tokenIn` it is sent as `msg.value` and equals `amountIn`, and `amountIn == 0`
/// with `tokenIn == address(0)` means nothing is spent (a borrow); as `tokenOut` the vault requires native HBAR to arrive.
/// `tokenOut == tokenIn` declares that no new token is required (a repay, an unstake request).
interface IVaultAdapter {
    /// @notice Committed-route unwind used by `TakeVault.exit`. Pulls `amountIn` of `tokenIn`, delivers at least `minOut` of `tokenOut`
    ///         to `msg.sender`. `path` is the packed route committed at `openTake`.
    function exit(address tokenIn, uint256 amountIn, address tokenOut, uint256 minOut, bytes calldata path)
        external
        returns (address tokenOutReturned, uint256 amountOut);
}
