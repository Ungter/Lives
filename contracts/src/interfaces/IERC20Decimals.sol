// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice `decimals()` of an ERC-20 / HTS token facade (HIP-218).
interface IERC20Decimals {
    function decimals() external view returns (uint8);
}
