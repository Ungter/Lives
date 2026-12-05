// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {ILendingPool} from "../interfaces/ILendingPool.sol";

/// @notice HealthFactorBelow primitive (PROPOSAL 6.8): the vault's health factor on a Bonzo (Aave v2) LendingPool is strictly below
///         `level` (scaled 1e18). A vault with no debt has no health factor (the pool reports 2**256-1 and `debt == 0`): never triggered.
///         A pool that reverts or returns short data means "not triggered".
library HealthFactorBelow {
    function triggered(address market, address user, uint256 level) internal view returns (bool) {
        (bool called, bytes memory ret) = market.staticcall(abi.encodeCall(ILendingPool.getUserAccountData, (user)));
        if (!called || ret.length < 192) return false;
        (, uint256 debt,,,, uint256 healthFactor) = abi.decode(ret, (uint256, uint256, uint256, uint256, uint256, uint256));
        return debt > 0 && healthFactor < level;
    }
}
