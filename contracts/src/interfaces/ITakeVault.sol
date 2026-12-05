// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice One unwind committed at `openTake`. `adapter` must be an owner-allowlisted vault adapter. `path` is the adapter's packed route:
///         the first 20 bytes are the token sold and the last 20 bytes the token received (V1: packed addresses, V2: token|fee|token...).
struct ExitRoute {
    address adapter;
    bytes path;
    uint16 maxSlippageBps;
}

/// @notice PROPOSAL 6.7. The owner is the user (possibly a threshold-key account); the operator is the agent.
interface ITakeVault {
    // owner
    function setOperator(address operator) external;
    function revokeOperator() external;
    function setLimits(address token, uint256 perTx, uint256 perDay) external;
    function setAdapter(address adapter, bool allowed) external;
    function approveRuleTemplate(bytes32 codehash, bool allowed) external;
    function withdraw(address token, uint256 amount) external; // always to the owner

    // operator
    function openTake(bytes32 takeId, ExitRoute[] calldata exits) external;
    function execute(bytes32 takeId, address adapter, bytes calldata data) external returns (bytes memory);
    function registerRule(bytes32 takeId, address module) external; // codehash must be owner-approved

    // owner, operator, or the take's registered rule module
    function exit(bytes32 takeId, uint8 reason) external;
}
