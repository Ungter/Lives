// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice Settable Chainlink-style feed (AggregatorV3 plus the legacy `latestAnswer` that Aave v2's AaveOracle reads).
///         Used as a price source on local forks only (the M11 fork demo); never deployed to a network.
contract MockAggregator {
    uint8 public immutable decimals;
    string public description;
    int256 public latestAnswer;
    uint256 public latestTimestamp;
    uint80 public latestRound;

    event AnswerUpdated(int256 indexed current, uint256 indexed roundId, uint256 updatedAt);

    constructor(uint8 decimals_, string memory description_, int256 answer) {
        decimals = decimals_;
        description = description_;
        _set(answer);
    }

    function setAnswer(int256 answer) external {
        _set(answer);
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (latestRound, latestAnswer, latestTimestamp, latestTimestamp, latestRound);
    }

    function _set(int256 answer) internal {
        latestAnswer = answer;
        latestTimestamp = block.timestamp;
        latestRound += 1;
        emit AnswerUpdated(answer, latestRound, block.timestamp);
    }
}
