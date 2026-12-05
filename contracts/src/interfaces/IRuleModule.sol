// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice PROPOSAL 6.8. A rule module may call `vault.exit(takeId, reason)` for its own take only, and only while `check()` is triggered.
interface IRuleModule {
    function takeId() external view returns (bytes32);
    function check() external view returns (bool triggered, uint8 reason);
    /// @dev Permissionless: reads the feeds, exits the vault if `check()` is true, otherwise re-arms its schedule.
    function poke() external;
}
