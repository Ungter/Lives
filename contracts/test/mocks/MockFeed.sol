// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice Chainlink-style feed whose every `latestRoundData` field is settable, to exercise the consumer-side checks
///         (stale, future-dated, non-positive, incomplete round).
contract MockFeed {
    uint8 public immutable decimals;
    uint80 public roundId = 1;
    int256 public answer;
    uint256 public startedAt;
    uint256 public updatedAt;
    uint80 public answeredInRound = 1;
    bool public reverts;

    constructor(uint8 decimals_, int256 answer_) {
        decimals = decimals_;
        answer = answer_;
        startedAt = updatedAt = block.timestamp;
    }

    /// @dev A fresh complete round with `answer_` at the current block time.
    function push(int256 answer_) external {
        roundId += 1;
        answeredInRound = roundId;
        answer = answer_;
        startedAt = updatedAt = block.timestamp;
    }

    function setRaw(uint80 roundId_, int256 answer_, uint256 updatedAt_, uint80 answeredInRound_) external {
        roundId = roundId_;
        answer = answer_;
        startedAt = updatedAt = updatedAt_;
        answeredInRound = answeredInRound_;
    }

    function setReverts(bool value) external {
        reverts = value;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        require(!reverts, "feed down");
        return (roundId, answer, startedAt, updatedAt, answeredInRound);
    }
}
