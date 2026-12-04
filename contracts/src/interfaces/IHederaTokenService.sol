// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice HTS system contract at 0x167, association calls only. Every call returns a response code (22 = SUCCESS); it does not revert on failure.
interface IHederaTokenService {
    function associateToken(address account, address token) external returns (int64 responseCode);
    function associateTokens(address account, address[] calldata tokens) external returns (int64 responseCode);
}
