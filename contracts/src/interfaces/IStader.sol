// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice Stader HBARX staking contract (mainnet 0.0.1027588): `stake()` payable mints HBARX to the caller; `unStake` burns HBARX
///         (needs an HTS allowance) and opens a withdrawal claimable after the unbonding period (~1 day).
interface IStaderStaking {
    function stake() external payable;
    function unStake(uint256 amount) external;
}

/// @notice Stader undelegation contract (mainnet 0.0.1027587): pays the HBAR of a finished unstake.
interface IStaderUndelegation {
    function withdraw(uint256 index) external;
}
