// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice Stand-in for the HTS system contract at 0x167 (installed with vm.etch). Returns response codes instead of reverting.
contract MockHts {
    int64 internal constant SUCCESS = 22;
    int64 internal constant ALREADY_ASSOCIATED = 194;
    int64 internal constant INVALID_TOKEN_ID = 167;
    /// @dev Token address that always fails with INVALID_TOKEN_ID.
    address public constant FAIL_TOKEN = address(0xBAD);

    mapping(address => mapping(address => bool)) public associated;
    uint256 public calls;

    function associateToken(address account, address token) external returns (int64) {
        calls++;
        if (token == FAIL_TOKEN) return INVALID_TOKEN_ID;
        if (associated[account][token]) return ALREADY_ASSOCIATED;
        associated[account][token] = true;
        return SUCCESS;
    }

    function associateTokens(address account, address[] calldata tokens) external returns (int64) {
        for (uint256 i = 0; i < tokens.length; i++) {
            calls++;
            if (tokens[i] == FAIL_TOKEN) return INVALID_TOKEN_ID;
            associated[account][tokens[i]] = true;
        }
        return SUCCESS;
    }
}
