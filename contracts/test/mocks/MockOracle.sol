// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice Price in base units (1e18 = one base unit, like Aave's ETH base) per ONE WHOLE token (10**decimals raw units).
contract MockOracle {
    mapping(address => uint256) public price;

    function setPrice(address asset, uint256 value) external {
        price[asset] = value;
    }
}
