// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "../interfaces/IERC20.sol";
import {SafeToken} from "../libraries/SafeToken.sol";

/// @notice Shared plumbing of the TakeVault adapters. Adapters are stateless: they only ever touch tokens `msg.sender` approved for the
///         call (or sent as value), return everything to `msg.sender`, and keep no balances between calls.
abstract contract AdapterBase {
    using SafeToken for address;

    error NativeMismatch(uint256 value, uint256 amountIn);
    error TokenMismatch(address expected, address actual);
    error BadPath();
    error ZeroMinOut();
    error ZeroAmount();
    error MinOutNotMet(uint256 received, uint256 minOut);
    error NativeTransferFailed();

    /// @dev Accepts native HBAR from routers (swap to native) and from Stader; forwarded to the caller inside the same call.
    receive() external payable {}

    function _balanceOf(address token, address who) internal view returns (uint256) {
        return token == address(0) ? who.balance : IERC20(token).balanceOf(who);
    }

    /// @dev Pulls `amountIn` from the caller: native must have arrived as `msg.value`, tokens are taken with `transferFrom`.
    function _pull(address tokenIn, uint256 amountIn) internal {
        if (amountIn == 0) revert ZeroAmount();
        if (tokenIn == address(0)) {
            if (msg.value != amountIn) revert NativeMismatch(msg.value, amountIn);
        } else {
            if (msg.value != 0) revert NativeMismatch(msg.value, 0);
            tokenIn.safeTransferFrom(msg.sender, address(this), amountIn);
        }
    }

    /// @dev Returns whatever of `token` this adapter still holds to the caller (leftovers must never stay behind).
    function _refund(address token) internal returns (uint256 amount) {
        amount = _balanceOf(token, address(this));
        if (amount == 0) return 0;
        _send(token, msg.sender, amount);
    }

    function _send(address token, address to, uint256 amount) internal {
        if (token == address(0)) {
            (bool ok,) = to.call{value: amount}("");
            if (!ok) revert NativeTransferFailed();
        } else {
            token.safeTransfer(to, amount);
        }
    }

    function _firstAddress(bytes calldata path) internal pure returns (address) {
        return address(bytes20(path[0:20]));
    }

    function _lastAddress(bytes calldata path) internal pure returns (address) {
        return address(bytes20(path[path.length - 20:]));
    }
}
