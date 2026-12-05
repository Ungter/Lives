// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {SymTest} from "halmos-cheatcodes/SymTest.sol";
import {IRuleModule} from "../../src/interfaces/IRuleModule.sol";
import {Kind, Node, Op, RuleReasons} from "../../src/rules/RuleTypes.sol";
import {SpyVault} from "../mocks/RuleMocks.sol";
import {MockScheduleService} from "../mocks/MockScheduleService.sol";

interface IPerTakeHevm {
    function assume(bool condition) external pure;
    function warp(uint256 timestamp) external;
    function etch(address target, bytes calldata code) external;
    function deal(address who, uint256 newBalance) external;
}

/// @notice SpyVault that also records `deleverage` (the S7 variant of the rule module calls it instead of `exit` when the health factor
///         rule fires). Any other function still lands in the fallback and counts as `otherCalls`.
contract DeleverageSpyVault is SpyVault {
    uint256 public deleverageCalls;
    bytes32 public lastDeleverageTake;
    uint8 public lastDeleverageReason;
    address public lastDeleverageCaller;

    function deleverage(bytes32 takeId, uint8 reason) external {
        deleverageCalls++;
        lastDeleverageTake = takeId;
        lastDeleverageReason = reason;
        lastDeleverageCaller = msg.sender;
    }
}

/// @title PerTakeBase
/// @notice The FIXED, reviewed part of the per-take deploy gate (PROPOSAL 6.8 "Per-take symbolic checks", 6.20). `src/factory/templates.ts`
///         fills the per-take properties (`PerTakeProps`) from a take's kill conditions with literals only; the model never writes a
///         property. This file holds what every filled template shares: the vault spy, the HSS mock, what a usable Chainlink answer is
///         (written without the module's code), node builders and the poke assertion.
abstract contract PerTakeBase is SymTest {
    IPerTakeHevm internal constant vm = IPerTakeHevm(address(uint160(uint256(keccak256("hevm cheat code")))));

    bytes32 internal constant TAKE = bytes32(uint256(1));
    /// @dev The module's own rule: an answer above 2**120 is untrusted.
    uint256 internal constant MAX_ANSWER = 2 ** 120;
    /// @dev Block time of the concrete scenarios.
    uint256 internal constant START = 1_000_000;

    DeleverageSpyVault internal spy;
    MockScheduleService internal hss;

    function setUp() public virtual {
        spy = new DeleverageSpyVault();
        vm.etch(address(0x16b), address(new MockScheduleService()).code);
        hss = MockScheduleService(address(0x16b));
    }

    /// @dev What a usable Chainlink answer is, written without ExitMath or the module's code.
    function _usable(uint256 roundId, int256 answer, uint256 updatedAt, uint256 answeredInRound, uint256 nowTs, uint256 maxStaleness)
        internal
        pure
        returns (bool)
    {
        if (answer <= 0 || uint256(answer) > MAX_ANSWER) return false;
        if (answeredInRound < roundId) return false;
        if (updatedAt == 0 || updatedAt > nowTs) return false;
        return nowTs - updatedAt <= maxStaleness;
    }

    function _bound(uint256 x, uint256 lo, uint256 hi) internal pure returns (uint256) {
        if (hi <= lo) return lo;
        if (x >= lo && x <= hi) return x;
        return lo + (x % (hi - lo + 1));
    }

    // ---- node builders (the literals of the take's rule go through these) ----

    function _price(address feed, bool gt, uint256 level, uint8 feedDecimals, uint32 maxStaleness, address secondary, uint8 secondaryDecimals, uint16 maxDeviationBps)
        internal
        pure
        returns (Node memory n)
    {
        n.kind = Kind.PriceCross;
        n.op = gt ? Op.Gt : Op.Lt;
        n.source = feed;
        n.level = level;
        n.feedDecimals = feedDecimals;
        n.maxStaleness = maxStaleness;
        n.secondary = secondary;
        n.secondaryDecimals = secondaryDecimals;
        n.maxDeviationBps = maxDeviationBps;
    }

    function _health(address pool, uint256 level) internal pure returns (Node memory n) {
        n.kind = Kind.HealthFactorBelow;
        n.source = pool;
        n.level = level;
    }

    function _time(uint256 unix) internal pure returns (Node memory n) {
        n.kind = Kind.TimeAfter;
        n.level = unix;
    }

    function _drawdown(uint256 bps) internal pure returns (Node memory n) {
        n.kind = Kind.DrawdownBelow;
        n.level = bps;
    }

    function _anyOf(uint16 mask) internal pure returns (Node memory n) {
        n.kind = Kind.AnyOf;
        n.childMask = mask;
    }

    // ---- the poke contract: nothing but vault.exit (or vault.deleverage), for its own take, only when triggered, no funds moved ----

    /// @param deleverageVariant S7: a fired HealthFactorBelow rule calls `vault.deleverage(take, DELEVERAGE)` instead of `vault.exit`.
    function _pokeAndAssert(IRuleModule m, bool deleverageVariant) internal {
        vm.deal(address(m), 10 ether);
        uint256 balance = address(m).balance;
        (bool t, uint8 r) = m.check();
        m.poke();
        assert(spy.otherCalls() == 0); // nothing but exit / deleverage was ever called on the vault
        assert(address(spy).balance == 0); // no funds went to the vault
        if (!t) {
            assert(spy.exitCalls() == 0 && spy.deleverageCalls() == 0);
        } else if (deleverageVariant && r == RuleReasons.HEALTH) {
            assert(spy.deleverageCalls() == 1 && spy.exitCalls() == 0);
            assert(spy.lastDeleverageTake() == TAKE);
            assert(spy.lastDeleverageReason() == RuleReasons.DELEVERAGE);
            assert(spy.lastDeleverageCaller() == address(m));
            assert(address(m).balance == balance);
        } else {
            assert(spy.exitCalls() == 1 && spy.deleverageCalls() == 0);
            assert(spy.lastTakeId() == TAKE);
            assert(spy.lastReason() == r && r != 0);
            assert(spy.lastCaller() == address(m));
            assert(address(m).balance == balance);
        }
    }
}
