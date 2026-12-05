// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IAggregatorV3} from "../interfaces/IAggregatorV3.sol";
import {ExitMath} from "../libraries/ExitMath.sol";
import {Op} from "./RuleTypes.sol";

/// @notice PriceCross primitive (PROPOSAL 6.8): a Chainlink answer strictly below / above a level, read with consumer-side bounds.
///
/// An answer is usable only when it is positive, from a complete round (`answeredInRound >= roundId`), with a real `updatedAt` that is not
/// ahead of `block.timestamp` and at most `maxStaleness` seconds old (exactly the maximum is still fresh), and not absurdly large
/// (`> MAX_ANSWER`, which keeps every product below 2**200). A feed that reverts, returns short data or out-of-range words is unusable.
/// Anything unusable means "not triggered": a rule fails closed and never fires on data it cannot trust.
///
/// Optional secondary feed: when set it must be usable too (same `maxStaleness`) and agree with the primary within `maxDeviationBps` of the
/// primary after both are brought to the same decimals; otherwise the rule does not fire. Supra's feeds are UNVERIFIED on Hedera (see
/// src/config/networks.ts), so the secondary is optional: leave it unset unless a second independent AggregatorV3-compatible feed exists
/// on the network (for example Chainlink HBAR/USD as primary and a Pyth-fed or Supra AggregatorV3 wrapper as secondary, once verified).
library PriceCross {
    uint256 internal constant MAX_ANSWER = 2 ** 120;
    uint256 internal constant BPS = 10_000;

    /// @dev Reads and validates `feed`. `ok == false` for every failure mode.
    function readValid(address feed, uint256 maxStaleness) internal view returns (bool ok, uint256 answer) {
        (bool called, bytes memory ret) = feed.staticcall(abi.encodeCall(IAggregatorV3.latestRoundData, ()));
        if (!called || ret.length < 160) return (false, 0);
        (uint256 roundId, int256 raw, , uint256 updatedAt, uint256 answeredInRound) = abi.decode(ret, (uint256, int256, uint256, uint256, uint256));
        if (roundId > type(uint80).max || answeredInRound > type(uint80).max) return (false, 0);
        if (!ExitMath.priceValid(raw, updatedAt, uint80(roundId), uint80(answeredInRound), block.timestamp, maxStaleness)) return (false, 0);
        if (uint256(raw) > MAX_ANSWER) return (false, 0);
        return (true, uint256(raw));
    }

    /// @dev `a` and `b` agree when |a - b| <= maxDeviationBps / 10_000 * a, after scaling both to the larger decimals. Decimals <= 18.
    function withinDeviation(uint256 a, uint8 aDecimals, uint256 b, uint8 bDecimals, uint256 maxDeviationBps) internal pure returns (bool) {
        if (aDecimals < bDecimals) a *= 10 ** (bDecimals - aDecimals);
        else if (bDecimals < aDecimals) b *= 10 ** (aDecimals - bDecimals);
        uint256 diff = a > b ? a - b : b - a;
        return diff * BPS <= maxDeviationBps * a;
    }

    function crossed(Op op, uint256 answer, uint256 level) internal pure returns (bool) {
        return op == Op.Lt ? answer < level : answer > level;
    }

    function triggered(
        address feed,
        Op op,
        uint256 level,
        uint256 maxStaleness,
        uint8 feedDecimals,
        address secondary,
        uint8 secondaryDecimals,
        uint256 maxDeviationBps
    ) internal view returns (bool) {
        (bool ok, uint256 answer) = readValid(feed, maxStaleness);
        if (!ok || !crossed(op, answer, level)) return false;
        if (secondary == address(0)) return true;
        (bool okSecondary, uint256 other) = readValid(secondary, maxStaleness);
        return okSecondary && withinDeviation(answer, feedDecimals, other, secondaryDecimals, maxDeviationBps);
    }
}
