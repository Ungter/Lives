// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IStaderStaking, IStaderUndelegation} from "../interfaces/IStader.sol";
import {IVaultAdapter} from "../interfaces/IVaultAdapter.sol";
import {SafeToken} from "../libraries/SafeToken.sol";
import {AdapterBase} from "./AdapterBase.sol";

/// @title StaderAdapter
/// @notice TakeVault adapter for Stader HBARX liquid staking (mainnet; the testnet deployment is inactive, PROPOSAL 11).
///  - `stake`: HBAR (tinybars, as value) -> HBARX delivered to the vault, `minOut` checked on the HBARX received.
///  - `unstake`: pulls HBARX, opens a withdrawal. The HBAR is claimable after the unbonding period (~1 day), so unstaking is NOT an
///    instant exit: commit a SaucerSwap HBARX -> WHBAR route for the exit and use `unstake` only as a normal leg. `exit` reverts.
///  - `claim`: collects a finished withdrawal and forwards the HBAR to the vault.
/// Single-tenant: the undelegation tickets belong to this adapter, so it only serves the vault it was deployed for.
contract StaderAdapter is IVaultAdapter, AdapterBase {
    using SafeToken for address;

    IStaderStaking public immutable STAKING;
    IStaderUndelegation public immutable UNDELEGATION;
    address public immutable HBARX;
    address public immutable VAULT;

    error NotVault();
    error NoInstantExit();

    event Staked(address indexed vault, uint256 hbar, uint256 hbarx);
    event Unstaked(address indexed vault, uint256 hbarx);
    event Claimed(address indexed vault, uint256 index, uint256 hbar);

    modifier onlyVault() {
        if (msg.sender != VAULT) revert NotVault();
        _;
    }

    constructor(IStaderStaking staking, IStaderUndelegation undelegation, address hbarx, address vault) {
        STAKING = staking;
        UNDELEGATION = undelegation;
        HBARX = hbarx;
        VAULT = vault;
    }

    /// @notice tokenIn must be native HBAR (address(0)), tokenOut HBARX.
    function stake(address tokenIn, uint256 amountIn, address tokenOut, uint256 minOut) external payable onlyVault returns (address, uint256 out) {
        if (tokenIn != address(0)) revert TokenMismatch(address(0), tokenIn);
        if (tokenOut != HBARX) revert TokenMismatch(HBARX, tokenOut);
        if (minOut == 0) revert ZeroMinOut();
        _pull(tokenIn, amountIn);
        uint256 before = _balanceOf(HBARX, address(this));
        STAKING.stake{value: amountIn}();
        out = _balanceOf(HBARX, address(this)) - before;
        if (out < minOut) revert MinOutNotMet(out, minOut);
        _send(HBARX, msg.sender, out);
        _refund(address(0));
        emit Staked(msg.sender, amountIn, out);
        return (HBARX, out);
    }

    /// @notice tokenIn and tokenOut must both be HBARX (no new token comes back now).
    function unstake(address tokenIn, uint256 amountIn, address tokenOut) external onlyVault returns (address, uint256) {
        if (tokenIn != HBARX) revert TokenMismatch(HBARX, tokenIn);
        if (tokenOut != HBARX) revert TokenMismatch(HBARX, tokenOut);
        _pull(tokenIn, amountIn);
        tokenIn.safeApprove(address(STAKING), amountIn);
        STAKING.unStake(amountIn);
        tokenIn.safeApprove(address(STAKING), 0);
        _refund(HBARX);
        emit Unstaked(msg.sender, amountIn);
        return (HBARX, 0);
    }

    /// @notice Collects withdrawal `index` and forwards the HBAR to the vault. The first three arguments follow the adapter prefix
    ///         (no spend, native output); the vault cannot verify the amount because it is unknown beforehand.
    function claim(address tokenIn, uint256 amountIn, address tokenOut, uint256 index) external onlyVault returns (address, uint256 hbar) {
        if (tokenIn != address(0) || amountIn != 0 || tokenOut != address(0)) revert TokenMismatch(address(0), tokenIn);
        uint256 before = address(this).balance;
        UNDELEGATION.withdraw(index);
        hbar = address(this).balance - before;
        if (hbar > 0) _send(address(0), msg.sender, hbar);
        emit Claimed(msg.sender, index, hbar);
        return (address(0), hbar);
    }

    /// @inheritdoc IVaultAdapter
    function exit(address, uint256, address, uint256, bytes calldata) external pure returns (address, uint256) {
        revert NoInstantExit();
    }
}
