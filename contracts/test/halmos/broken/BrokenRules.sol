// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IAggregatorV3} from "../../../src/interfaces/IAggregatorV3.sol";
import {IHederaScheduleService} from "../../../src/interfaces/IHederaScheduleService.sol";
import {IRuleModule} from "../../../src/interfaces/IRuleModule.sol";
import {RuleModule, IVaultExit} from "../../../src/rules/RuleModule.sol";
import {PriceCross} from "../../../src/rules/PriceCross.sol";
import {Kind, Node, Op, RuleReasons} from "../../../src/rules/RuleTypes.sol";

/// @notice Deliberately broken rule modules (template strength check, PROPOSAL 6.20). Each one differs from `RuleModule` by exactly one
///         defect and MUST be caught: `npm run contracts:strength` runs the Halmos properties against each and fails unless every one
///         of them produces a counterexample. None of this is ever deployed.

/// @dev PriceCross read with one defect switched on (everything else is the real check).
library BrokenPrice {
    uint256 internal constant IGNORE_STALENESS = 1;
    uint256 internal constant ACCEPT_FUTURE = 2;
    uint256 internal constant IGNORE_ROUND = 4;
    uint256 internal constant ACCEPT_ZERO = 8;
    uint256 internal constant FLIP = 16;

    function _round(address feed) private view returns (bool ok, uint256 roundId, int256 raw, uint256 updatedAt, uint256 answeredInRound) {
        (bool called, bytes memory ret) = feed.staticcall(abi.encodeCall(IAggregatorV3.latestRoundData, ()));
        if (!called || ret.length < 160) return (false, 0, 0, 0, 0);
        (roundId, raw,, updatedAt, answeredInRound) = abi.decode(ret, (uint256, int256, uint256, uint256, uint256));
        ok = roundId <= type(uint80).max && answeredInRound <= type(uint80).max;
    }

    function triggered(Node storage node, uint256 defects) internal view returns (bool) {
        (bool ok, uint256 roundId, int256 raw, uint256 updatedAt, uint256 answeredInRound) = _round(node.source);
        if (!ok || raw < 0 || (raw == 0 && defects & ACCEPT_ZERO == 0)) return false;
        if (defects & IGNORE_ROUND == 0 && answeredInRound < roundId) return false;
        if (updatedAt == 0 || (defects & ACCEPT_FUTURE == 0 && updatedAt > block.timestamp)) return false;
        if (defects & IGNORE_STALENESS == 0 && updatedAt <= block.timestamp && block.timestamp - updatedAt > node.maxStaleness) return false;
        if (uint256(raw) > PriceCross.MAX_ANSWER) return false;
        Op op = defects & FLIP != 0 ? (node.op == Op.Lt ? Op.Gt : Op.Lt) : node.op;
        return PriceCross.crossed(op, uint256(raw), node.level);
    }
}

/// @notice Control: the same reader with no defect. It must pass every property (it shows the harness, not the reader, is sound).
contract ControlReader is RuleModule {
    constructor(address factory_) RuleModule(factory_) {}

    function _priceCross(Node storage node) internal view override returns (bool) {
        return BrokenPrice.triggered(node, 0);
    }
}

/// @notice 1. `check()` says "triggered" whatever the nodes say (a rule that always holds).
contract BrokenAlwaysTriggered is RuleModule {
    constructor(address factory_) RuleModule(factory_) {}

    function check() public view override returns (bool, uint8) {
        return (true, RuleReasons.PRICE);
    }
}

/// @notice 2. The comparison is flipped: `<` fires on a price above the level and `>` on one below.
contract BrokenFlippedComparison is RuleModule {
    constructor(address factory_) RuleModule(factory_) {}

    function _priceCross(Node storage node) internal view override returns (bool) {
        return BrokenPrice.triggered(node, BrokenPrice.FLIP);
    }
}

/// @notice 3. Staleness is ignored: an arbitrarily old answer still fires the rule.
contract BrokenIgnoresStaleness is RuleModule {
    constructor(address factory_) RuleModule(factory_) {}

    function _priceCross(Node storage node) internal view override returns (bool) {
        return BrokenPrice.triggered(node, BrokenPrice.IGNORE_STALENESS);
    }
}

/// @notice 4. `poke()` exits immediately, without asking `check()`.
contract BrokenExitsImmediately is RuleModule {
    constructor(address factory_) RuleModule(factory_) {}

    function poke() external override {
        IVaultExit(vault).exit(takeId, RuleReasons.PRICE);
    }
}

/// @notice 5. An `updatedAt` ahead of the block time is trusted.
contract BrokenAcceptsFuture is RuleModule {
    constructor(address factory_) RuleModule(factory_) {}

    function _priceCross(Node storage node) internal view override returns (bool) {
        return BrokenPrice.triggered(node, BrokenPrice.ACCEPT_FUTURE);
    }
}

/// @notice 6. An incomplete round (`answeredInRound < roundId`) is trusted.
contract BrokenIgnoresRound is RuleModule {
    constructor(address factory_) RuleModule(factory_) {}

    function _priceCross(Node storage node) internal view override returns (bool) {
        return BrokenPrice.triggered(node, BrokenPrice.IGNORE_ROUND);
    }
}

/// @notice 7. A zero answer is trusted (a feed that has not reported yet reads as a crash).
contract BrokenAcceptsZeroAnswer is RuleModule {
    constructor(address factory_) RuleModule(factory_) {}

    function _priceCross(Node storage node) internal view override returns (bool) {
        return BrokenPrice.triggered(node, BrokenPrice.ACCEPT_ZERO);
    }
}

interface IVaultWithdraw {
    function withdraw(address token, uint256 amount) external;
}

/// @notice 8. After every poke the module also calls another vault function (here `withdraw`): the "only vault.exit" property must notice.
contract BrokenCallsOtherFunction is RuleModule {
    constructor(address factory_) RuleModule(factory_) {}

    function _afterPoke(bool, uint8) internal override {
        IVaultWithdraw(vault).withdraw(address(0), 1);
    }
}

/// @notice 10. S4: re-arms after every poke, also after the exit it just made (a triggered rule keeps scheduling).
contract BrokenRearmsWhenTriggered is RuleModule {
    constructor(address factory_) RuleModule(factory_) {}

    function _afterPoke(bool, uint8) internal override {
        _arm();
    }
}

/// @notice 11. S4: believes every take is open, so it keeps scheduling for a closed or never-opened take.
contract BrokenRearmsWhenClosed is RuleModule {
    constructor(address factory_) RuleModule(factory_) {}

    function _isTakeOpen() internal view override returns (bool) {
        return initialized;
    }
}

/// @notice 12. S4: never re-arms (the module goes silent after the first poke).
contract BrokenNeverRearms is RuleModule {
    constructor(address factory_) RuleModule(factory_) {}

    function _afterPoke(bool, uint8) internal override {}
}

/// @notice 13. S4: books the wake-up for the vault instead of itself (the schedule would poke nothing).
contract BrokenSchedulesWrongTarget is RuleModule {
    constructor(address factory_) RuleModule(factory_) {}

    function _afterPoke(bool triggered, uint8) internal override {
        if (triggered || !_isTakeOpen()) return;
        HSS_ADDRESS.call(
            abi.encodeCall(IHederaScheduleService.scheduleCall, (vault, block.timestamp + 900, POKE_GAS_LIMIT, 0, abi.encodeCall(IRuleModule.poke, ())))
        );
    }
}

/// @notice 14. Per-take interval: ignores the interval it was initialized with and checks every 15 minutes (the old constant).
contract BrokenIgnoresInterval is RuleModule {
    constructor(address factory_) RuleModule(factory_) {}

    function _pokeInterval() internal pure override returns (uint256) {
        return 900;
    }
}

/// @notice 9. The module exits the wrong take (a fixed id instead of its own).
contract BrokenExitsOtherTake is RuleModule {
    constructor(address factory_) RuleModule(factory_) {}

    function poke() external override {
        (bool triggered, uint8 reason) = check();
        if (triggered) IVaultExit(vault).exit(bytes32(uint256(takeId) ^ 1), reason);
    }
}

/// @notice 15-19. S3 per-take template strength: one module for the four non-price primitives, with ONE off-by-one or missing guard switched
///         on by `defect`. It evaluates the take's conditions (a single leaf, or an AnyOf of leaves: what the planner produces) with the same
///         reads as the real primitives, so the generated per-take properties must be what catches each defect.
contract BrokenLeaves is RuleModule {
    /// @dev `TimeAfter` fires strictly after the deadline, not at it.
    uint256 internal constant TIME_EXCLUSIVE = 1;
    /// @dev `HealthFactorBelow` fires at a health factor equal to the level.
    uint256 internal constant HEALTH_INCLUSIVE = 2;
    /// @dev `HealthFactorBelow` ignores that the vault has no debt.
    uint256 internal constant HEALTH_IGNORES_DEBT = 4;
    /// @dev `DrawdownBelow` needs a loss strictly above `bps`, not at least.
    uint256 internal constant DRAWDOWN_STRICT = 8;
    /// @dev `DrawdownBelow` does not care whether the take is open.
    uint256 internal constant DRAWDOWN_IGNORES_STATUS = 16;

    uint256 public immutable DEFECT;

    constructor(address factory_, uint256 defect_) RuleModule(factory_) {
        DEFECT = defect_;
    }

    function check() public view override returns (bool, uint8) {
        if (!initialized) return (false, 0);
        uint256 n = _nodes.length;
        for (uint256 i = n == 1 ? 0 : 1; i < n; i++) {
            (bool t, uint8 r) = _leaf(_nodes[i]);
            if (t) return (true, r);
        }
        return (false, 0);
    }

    function _leaf(Node storage node) internal view returns (bool, uint8) {
        uint256 level = node.level;
        if (node.kind == Kind.PriceCross) return _priceCross(node) ? (true, RuleReasons.PRICE) : (false, 0);
        if (node.kind == Kind.TimeAfter) {
            bool t = DEFECT & TIME_EXCLUSIVE != 0 ? block.timestamp > level : block.timestamp >= level;
            return t ? (true, RuleReasons.TIME) : (false, 0);
        }
        if (node.kind == Kind.HealthFactorBelow) {
            (bool called, bytes memory ret) = node.source.staticcall(abi.encodeWithSignature("getUserAccountData(address)", vault));
            if (!called || ret.length < 192) return (false, 0);
            (, uint256 debt,,,, uint256 hf) = abi.decode(ret, (uint256, uint256, uint256, uint256, uint256, uint256));
            if (debt == 0 && DEFECT & HEALTH_IGNORES_DEBT == 0) return (false, 0);
            bool t = DEFECT & HEALTH_INCLUSIVE != 0 ? hf <= level : hf < level;
            return t ? (true, RuleReasons.HEALTH) : (false, 0);
        }
        if (node.kind == Kind.DrawdownBelow) {
            (bool ok, bytes memory info) = vault.staticcall(abi.encodeWithSignature("takeInfo(bytes32)", takeId));
            if (!ok || info.length < 224) return (false, 0);
            (uint256 status,,, uint256 entry, uint256 entryComplete,,) = abi.decode(info, (uint256, uint256, uint256, uint256, uint256, uint256, uint256));
            if (status != 1 && DEFECT & DRAWDOWN_IGNORES_STATUS == 0) return (false, 0);
            bytes memory nav;
            (ok, nav) = vault.staticcall(abi.encodeWithSignature("navValue()"));
            if (!ok || nav.length < 64) return (false, 0);
            (uint256 current, uint256 complete) = abi.decode(nav, (uint256, uint256));
            if (entryComplete != 1 || complete != 1 || entry == 0 || entry > 2 ** 192 || current >= entry) return (false, 0);
            uint256 loss = (entry - current) * 10_000;
            bool t = DEFECT & DRAWDOWN_STRICT != 0 ? loss > level * entry : loss >= level * entry;
            return t ? (true, RuleReasons.DRAWDOWN) : (false, 0);
        }
        return (false, 0);
    }
}
