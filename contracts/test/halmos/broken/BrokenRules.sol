// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IAggregatorV3} from "../../../src/interfaces/IAggregatorV3.sol";
import {RuleModule, IVaultExit} from "../../../src/rules/RuleModule.sol";
import {PriceCross} from "../../../src/rules/PriceCross.sol";
import {Node, Op, RuleReasons} from "../../../src/rules/RuleTypes.sol";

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

/// @notice 9. The module exits the wrong take (a fixed id instead of its own).
contract BrokenExitsOtherTake is RuleModule {
    constructor(address factory_) RuleModule(factory_) {}

    function poke() external override {
        (bool triggered, uint8 reason) = check();
        if (triggered) IVaultExit(vault).exit(bytes32(uint256(takeId) ^ 1), reason);
    }
}
