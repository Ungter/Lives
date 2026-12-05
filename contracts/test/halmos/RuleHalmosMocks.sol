// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice LendingPool whose `getUserAccountData` answer is chosen by the prover (immutables, so no storage is needed).
contract SymMarket {
    uint256 public immutable collateral;
    uint256 public immutable debt;
    uint256 public immutable healthFactor;

    constructor(uint256 collateral_, uint256 debt_, uint256 healthFactor_) {
        collateral = collateral_;
        debt = debt_;
        healthFactor = healthFactor_;
    }

    function getUserAccountData(address) external view returns (uint256, uint256, uint256, uint256, uint256, uint256) {
        return (collateral, debt, 0, 0, 0, healthFactor);
    }
}

/// @notice A market that reverts, and a market that answers with too little data: HealthFactorBelow must read both as "not triggered".
contract RevertingMarket {
    fallback() external {
        revert("down");
    }
}

contract ShortMarket {
    fallback() external {
        assembly {
            mstore(0, 1)
            mstore(0x20, 1)
            return(0, 0x40)
        }
    }
}

/// @notice Tries to initialize a module from an address that is not its factory.
contract Intruder {
    function tryInit(address module, bytes memory callData) external returns (bool ok) {
        (ok,) = module.call(callData);
    }
}
