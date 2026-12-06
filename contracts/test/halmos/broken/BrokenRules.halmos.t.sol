// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {RuleModule} from "../../../src/rules/RuleModule.sol";
import {RuleBrokenChecks} from "../RuleModule.halmos.t.sol";
import {
    ControlReader,
    BrokenAlwaysTriggered,
    BrokenFlippedComparison,
    BrokenIgnoresStaleness,
    BrokenExitsImmediately,
    BrokenAcceptsFuture,
    BrokenIgnoresRound,
    BrokenAcceptsZeroAnswer,
    BrokenCallsOtherFunction,
    BrokenExitsOtherTake,
      BrokenRearmsWhenTriggered,
      BrokenRearmsWhenClosed,
      BrokenNeverRearms,
      BrokenSchedulesWrongTarget,
      BrokenIgnoresInterval
} from "./BrokenRules.sol";

/// @notice Template strength check (PROPOSAL 6.20): the rule properties run against modules with one defect each. `scripts/dev/strength-check.mjs`
///         (npm run contracts:strength) runs `halmos --contract HalmosBroken... --function ^checkBroken_` for each one and fails unless
///         Halmos finds a counterexample. `HalmosControlRule` is the real module under the same names: it must PASS, which shows a failure
///         comes from the defect and not from the harness.
contract HalmosControlRule is RuleBrokenChecks {
    function _newModule() internal override returns (RuleModule) {
        return new RuleModule(address(this));
    }
}

/// @dev The defect-free reader (`ControlReader`): proves `BrokenPrice` itself is a faithful copy, so the variants fail only for their defect.
contract HalmosControlReader is RuleBrokenChecks {
    function _newModule() internal override returns (RuleModule) {
        return new ControlReader(address(this));
    }
}

contract HalmosBrokenAlwaysTriggered is RuleBrokenChecks {
    function _newModule() internal override returns (RuleModule) {
        return new BrokenAlwaysTriggered(address(this));
    }
}

contract HalmosBrokenFlippedComparison is RuleBrokenChecks {
    function _newModule() internal override returns (RuleModule) {
        return new BrokenFlippedComparison(address(this));
    }
}

contract HalmosBrokenIgnoresStaleness is RuleBrokenChecks {
    function _newModule() internal override returns (RuleModule) {
        return new BrokenIgnoresStaleness(address(this));
    }
}

contract HalmosBrokenExitsImmediately is RuleBrokenChecks {
    function _newModule() internal override returns (RuleModule) {
        return new BrokenExitsImmediately(address(this));
    }
}

contract HalmosBrokenAcceptsFuture is RuleBrokenChecks {
    function _newModule() internal override returns (RuleModule) {
        return new BrokenAcceptsFuture(address(this));
    }
}

contract HalmosBrokenIgnoresRound is RuleBrokenChecks {
    function _newModule() internal override returns (RuleModule) {
        return new BrokenIgnoresRound(address(this));
    }
}

contract HalmosBrokenAcceptsZeroAnswer is RuleBrokenChecks {
    function _newModule() internal override returns (RuleModule) {
        return new BrokenAcceptsZeroAnswer(address(this));
    }
}

contract HalmosBrokenCallsOtherFunction is RuleBrokenChecks {
    function _newModule() internal override returns (RuleModule) {
        return new BrokenCallsOtherFunction(address(this));
    }
}

contract HalmosBrokenExitsOtherTake is RuleBrokenChecks {
    function _newModule() internal override returns (RuleModule) {
        return new BrokenExitsOtherTake(address(this));
    }
}

contract HalmosBrokenRearmsWhenTriggered is RuleBrokenChecks {
    function _newModule() internal override returns (RuleModule) {
        return new BrokenRearmsWhenTriggered(address(this));
    }
}

contract HalmosBrokenRearmsWhenClosed is RuleBrokenChecks {
    function _newModule() internal override returns (RuleModule) {
        return new BrokenRearmsWhenClosed(address(this));
    }
}

contract HalmosBrokenNeverRearms is RuleBrokenChecks {
    function _newModule() internal override returns (RuleModule) {
        return new BrokenNeverRearms(address(this));
    }
}

contract HalmosBrokenSchedulesWrongTarget is RuleBrokenChecks {
    function _newModule() internal override returns (RuleModule) {
        return new BrokenSchedulesWrongTarget(address(this));
    }
}

contract HalmosBrokenIgnoresInterval is RuleBrokenChecks {
    function _newModule() internal override returns (RuleModule) {
        return new BrokenIgnoresInterval(address(this));
    }
}
