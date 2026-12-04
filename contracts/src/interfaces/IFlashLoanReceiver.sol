// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice Aave v2 flash-loan receiver (Bonzo Lend is an Aave v2 fork).
interface IFlashLoanReceiver {
    /// @dev Must return true and leave `amounts[i] + premiums[i]` of each asset approved to the pool.
    function executeOperation(
        address[] calldata assets,
        uint256[] calldata amounts,
        uint256[] calldata premiums,
        address initiator,
        bytes calldata params
    ) external returns (bool);
}
