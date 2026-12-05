// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice Aave v2 LendingPool stand-in whose `getUserAccountData` is settable (what HealthFactorBelow reads).
contract MockMarket {
    uint256 public collateral;
    uint256 public debt;
    uint256 public healthFactor = type(uint256).max;
    bool public reverts;
    bool public shortReturn;

    function set(uint256 collateral_, uint256 debt_, uint256 healthFactor_) external {
        collateral = collateral_;
        debt = debt_;
        healthFactor = healthFactor_;
    }

    function setReverts(bool value) external {
        reverts = value;
    }

    function setShortReturn(bool value) external {
        shortReturn = value;
    }

    function getUserAccountData(address) external view returns (uint256, uint256, uint256, uint256, uint256, uint256) {
        require(!reverts, "market down");
        if (shortReturn) {
            assembly {
                mstore(0, 1)
                mstore(0x20, 1)
                return(0, 0x40)
            }
        }
        return (collateral, debt, 0, 8000, 7000, healthFactor);
    }
}

/// @notice A "feed" that answers `latestRoundData` with the wrong shape (two words), and one with out-of-range words.
contract MalformedFeed {
    uint8 public constant decimals = 8;
    uint256 public mode; // 0 = two words, 1 = roundId above uint80

    function setMode(uint256 mode_) external {
        mode = mode_;
    }

    fallback() external {
        if (mode == 0) {
            assembly {
                mstore(0, 1)
                mstore(0x20, 1)
                return(0, 0x40)
            }
        }
        assembly {
            mstore(0, shl(100, 1)) // roundId does not fit uint80
            mstore(0x20, 1)
            mstore(0x40, 0)
            mstore(0x60, timestamp())
            mstore(0x80, shl(100, 1))
            return(0, 0xa0)
        }
    }
}

/// @notice Records what a rule module calls on the vault (for tests that must prove "only `exit`, only its own take").
contract SpyVault {
    struct Nav {
        uint8 status;
        uint256 entryValue;
        bool entryComplete;
        uint256 value;
        bool complete;
    }

    Nav public nav;
    uint256 public exitCalls;
    bytes32 public lastTakeId;
    uint8 public lastReason;
    address public lastCaller;
    uint256 public otherCalls;
    bytes4 public lastOtherSelector;
    bytes public lastOtherData;

    function setNav(uint8 status, uint256 entryValue, bool entryComplete, uint256 value, bool complete) external {
        nav = Nav(status, entryValue, entryComplete, value, complete);
    }

    function exit(bytes32 takeId, uint8 reason) external {
        exitCalls++;
        lastTakeId = takeId;
        lastReason = reason;
        lastCaller = msg.sender;
    }

    function navValue() external view returns (uint256, bool) {
        return (nav.value, nav.complete);
    }

    function takeInfo(bytes32) external view returns (uint8, address, uint64, uint256, bool, uint8, uint256) {
        return (nav.status, address(0), 0, nav.entryValue, nav.entryComplete, 0, 0);
    }

    fallback() external payable {
        otherCalls++;
        lastOtherSelector = msg.sig;
        lastOtherData = msg.data;
    }
}
