// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {ILendingPool} from "../interfaces/ILendingPool.sol";
import {IVaultAdapter} from "../interfaces/IVaultAdapter.sol";
import {SafeToken} from "../libraries/SafeToken.sol";
import {AdapterBase} from "./AdapterBase.sol";

/// @title BonzoAdapter
/// @notice TakeVault adapter for Bonzo Lend (Aave v2). Every position belongs to the vault (`onBehalfOf` / `to` = the caller).
///  - `deposit`: asset -> aToken minted to the vault.
///  - `withdraw`: aToken -> asset sent to the vault (also the committed exit route: path = aToken | asset).
///  - `repay`: asset (the unspent part is returned).
///  - `borrow`: variable-rate debt on the vault; needs the owner's `approveBorrowDelegation(debtToken, adapter, amount)` first.
contract BonzoAdapter is IVaultAdapter, AdapterBase {
    using SafeToken for address;

    uint256 internal constant VARIABLE_RATE = 2;

    ILendingPool public immutable POOL;

    error WrongAToken(address expected, address actual);

    event Deposited(address indexed vault, address asset, uint256 amount, uint256 aTokens);
    event Withdrawn(address indexed vault, address asset, uint256 amount);
    event Repaid(address indexed vault, address asset, uint256 paid);
    event Borrowed(address indexed vault, address asset, uint256 amount);

    constructor(ILendingPool pool) {
        POOL = pool;
    }

    /// @notice tokenIn = asset, tokenOut = its aToken.
    function deposit(address asset, uint256 amount, address aToken) external returns (address, uint256 minted) {
        if (aToken != _aToken(asset)) revert WrongAToken(_aToken(asset), aToken);
        _pull(asset, amount);
        uint256 before = _balanceOf(aToken, msg.sender);
        asset.safeApprove(address(POOL), amount);
        POOL.deposit(asset, amount, msg.sender, 0);
        asset.safeApprove(address(POOL), 0);
        minted = _balanceOf(aToken, msg.sender) - before;
        if (minted == 0) revert MinOutNotMet(0, 1);
        _refund(asset);
        emit Deposited(msg.sender, asset, amount, minted);
        return (aToken, minted);
    }

    /// @notice tokenIn = aToken, tokenOut = the underlying asset; `minOut` is checked on the vault's balance of the asset.
    function withdraw(address aToken, uint256 amount, address asset, uint256 minOut) external returns (address, uint256) {
        return _withdraw(aToken, amount, asset, minOut);
    }

    /// @notice tokenIn = asset repaid, tokenOut = the same asset (the unspent part comes back, nothing new is required).
    function repay(address asset, uint256 amount, address tokenOut) external returns (address, uint256 paid) {
        if (tokenOut != asset) revert TokenMismatch(asset, tokenOut);
        _pull(asset, amount);
        asset.safeApprove(address(POOL), amount);
        paid = POOL.repay(asset, amount, VARIABLE_RATE, msg.sender);
        asset.safeApprove(address(POOL), 0);
        _refund(asset);
        emit Repaid(msg.sender, asset, paid);
        return (asset, paid);
    }

    /// @notice No spend: tokenIn = address(0), amountIn = 0; tokenOut = the borrowed asset (required to arrive in the vault).
    function borrow(address tokenIn, uint256 amountIn, address asset, uint256 amount) external returns (address, uint256) {
        if (tokenIn != address(0) || amountIn != 0) revert TokenMismatch(address(0), tokenIn);
        if (amount == 0) revert ZeroAmount();
        POOL.borrow(asset, amount, VARIABLE_RATE, 0, msg.sender);
        uint256 got = _refund(asset);
        emit Borrowed(msg.sender, asset, got);
        return (asset, got);
    }

    /// @inheritdoc IVaultAdapter
    function exit(address tokenIn, uint256 amountIn, address tokenOut, uint256 minOut, bytes calldata path)
        external
        returns (address, uint256)
    {
        if (path.length < 40 || _firstAddress(path) != tokenIn || _lastAddress(path) != tokenOut) revert BadPath();
        return _withdraw(tokenIn, amountIn, tokenOut, minOut);
    }

    function _withdraw(address aToken, uint256 amount, address asset, uint256 minOut) internal returns (address, uint256 out) {
        if (minOut == 0) revert ZeroMinOut();
        if (aToken != _aToken(asset)) revert WrongAToken(_aToken(asset), aToken);
        _pull(aToken, amount);
        uint256 before = _balanceOf(asset, msg.sender);
        POOL.withdraw(asset, amount, msg.sender);
        out = _balanceOf(asset, msg.sender) - before;
        if (out < minOut) revert MinOutNotMet(out, minOut);
        _refund(aToken);
        emit Withdrawn(msg.sender, asset, out);
        return (asset, out);
    }

    function _aToken(address asset) internal view returns (address) {
        return POOL.getReserveData(asset).aTokenAddress;
    }
}
