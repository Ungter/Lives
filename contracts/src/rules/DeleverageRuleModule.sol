// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {RuleModule, IVaultExit} from "./RuleModule.sol";
import {RuleReasons} from "./RuleTypes.sol";

/// @dev The second (and last) state-changing call a deleverage-capable module makes on its vault.
interface IVaultDeleverage {
    function deleverage(bytes32 takeId, uint8 reason) external;
}

/// @title DeleverageRuleModule
/// @notice S7 variant of `RuleModule` (PROPOSAL 6.8, 6.18): the same composition, checks and HSS self-schedule, but when the rule that fired
///         is `HealthFactorBelow` the module's `poke()` calls `vault.deleverage(takeId, DELEVERAGE)` instead of `vault.exit`: the vault runs
///         the flash deleverage committed for the take (`setDeleverageRoute`) and only falls back to the full exit if that fails. Any other
///         rule that fires (price, time, drawdown) still exits the take in full.
///
/// It is a separate contract with its own code hash, so the owner opts in explicitly: `approveRuleTemplate(hash)` (registration) and
/// `approveDeleverageTemplate(hash)` (permission to call `deleverage`) for `DeleverageRuleModuleFactory.moduleCodehash()`. The plain
/// RuleModule hash can never deleverage. The module still moves no funds and chooses no amount: the vault ignores everything but the
/// take id and a reason code, re-runs `check()` itself and requires the HEALTH reason.
///
/// After a deleverage the take is still open, so the module re-arms its schedule (the rule normally no longer fires; if the position is
/// still below the level, the next poke deleverages again, each time bounded by the committed route).
contract DeleverageRuleModule is RuleModule {
    constructor(address factory_) RuleModule(factory_) {}

    function poke() external virtual override {
        (bool triggered, uint8 reason) = check();
        if (triggered) {
            if (reason == RuleReasons.HEALTH) IVaultDeleverage(vault).deleverage(takeId, RuleReasons.DELEVERAGE);
            else IVaultExit(vault).exit(takeId, reason);
        }
        emit Poked(takeId, triggered, reason, msg.sender);
        _afterPoke(triggered, reason);
    }

    /// @dev Re-arm after every poke: `_arm` itself requires the take to be open, so an exited take stops the schedule, while a take
    ///      that survived a deleverage (or a partly failed exit) keeps being watched.
    function _afterPoke(bool, uint8) internal virtual override {
        _arm();
    }
}
