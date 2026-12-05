// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {TakeVault} from "../../src/TakeVault.sol";
import {DeleverageRoute, ExitRoute} from "../../src/interfaces/ITakeVault.sol";
import {ILendingPool} from "../../src/interfaces/ILendingPool.sol";
import {ExitMath} from "../../src/libraries/ExitMath.sol";
import {FlashMath} from "../../src/libraries/FlashMath.sol";
import {DeleverageRuleModule, IVaultDeleverage} from "../../src/rules/DeleverageRuleModule.sol";
import {RuleModule} from "../../src/rules/RuleModule.sol";
import {Kind, Node, RuleReasons} from "../../src/rules/RuleTypes.sol";
import {SymFeed} from "./TakeVaultHalmosMocks.sol";
import {VaultHalmosBase} from "./TakeVault.halmos.t.sol";
import {RuleHalmosBase} from "./RuleModule.halmos.t.sol";
import {SymMarket} from "./RuleHalmosMocks.sol";
import {SymAToken, SymDebtBalance, SymDeleveragePool, SymFlashExecutor, SymHealthRule} from "./DeleverageHalmosMocks.sol";

/// @notice S7 (PROPOSAL 6.8, 6.18, 6.20): symbolic proofs of the flash deleverage on the real TakeVault and the real DeleverageRuleModule.
///         Run from contracts/: `halmos --contract DeleverageVaultHalmos` and `halmos --contract DeleverageModuleHalmos`.
///
/// Vault model: the Aave pool, the debt token and the FlashExecutor are symbolic mocks (DeleverageHalmosMocks.sol); the executor records
/// exactly what the vault asked for, pulls the aTokens it was approved for and tries one unit more, and may fail afterwards. Feeds are SymFeed
/// with prover-chosen answers. So every guarantee below has to come from the vault's own code:
///   - access: only the owner, the operator, or the take's own registered module of an owner-approved deleverage template whose rule
///     reported HealthFactorBelow can reach `deleverage`; a module of another take, an unregistered copy, or a price/time/drawdown trigger
///     cannot;
///   - committed numbers: when the executor is called, the repaid amount is min(committed cap, the vault's debt), the assets, hop and target
///     health factor are the committed ones, `minOut` covers repayment plus the flash premium, the executor can pull exactly the amount it was
///     told to sell and not one unit more, the aToken approval is back to zero, and nothing else was approved;
///   - failure: if the executor is not called (sizing or the flash failed), the take is exited through its committed routes instead.
/// Bounds (documented like the other suites): debt and cap < 2**32, prices < 2**24 (the sizing divisions are 256-bit products over symbolic
/// prices; the full range is fuzzed in TakeVaultDeleverage.t.sol), slippage fixed at 100 bps.
abstract contract DeleverageVaultBase is VaultHalmosBase {
    address internal constant VIA = address(0x7117);
    uint8 internal constant HEALTH = 17;

    SymAToken internal aT;

    function _setupExecutor(uint256 debt, uint256 healthFactor, bool failAfter) internal returns (SymFlashExecutor ex) {
        aT = new SymAToken();
        SymDebtBalance d = new SymDebtBalance(debt);
        SymDeleveragePool p = new SymDeleveragePool(address(aT), address(d), healthFactor);
        ex = new SymFlashExecutor(address(vault), address(p), aT, failAfter);
        aT.watch(address(vault), address(ex));
        vm.prank(OWNER);
        vault.setFlashExecutor(address(ex));
    }

    function _priced(uint256 priceA, uint256 priceB) internal {
        SymFeed fa = new SymFeed(8, 1, int256(priceA), block.timestamp, 1);
        SymFeed fb = new SymFeed(8, 1, int256(priceB), block.timestamp, 1);
        vm.prank(OWNER);
        vault.setFeed(address(tA), address(fa), 3600);
        vm.prank(OWNER);
        vault.setFeed(address(tB), address(fb), 3600);
    }

    function _route(uint256 maxRepay) internal view returns (DeleverageRoute memory) {
        return DeleverageRoute({
            debtAsset: address(tB),
            collateralAsset: address(tA),
            maxRepay: maxRepay,
            targetHealthFactor: 1.4e18,
            maxSlippageBps: 100,
            via: VIA
        });
    }

    function _commit(bytes32 id, DeleverageRoute memory r) internal {
        vm.prank(OP);
        vault.setDeleverageRoute(id, r);
    }

    /// The numbers the executor receives are the committed ones, whoever triggers the deleverage.
    function _propSizing(uint256 debt, uint256 maxRepay, uint256 priceA, uint256 priceB, uint256 healthFactor, bool failAfter) internal {
        vm.assume(debt < 2 ** 32 && maxRepay > 0 && maxRepay < 2 ** 32);
        vm.assume(priceA > 0 && priceA < 2 ** 24 && priceB > 0 && priceB < 2 ** 24);
        vm.assume(healthFactor < 2 ** 64);
        SymFlashExecutor ex = _setupExecutor(debt, healthFactor, failAfter);
        _priced(priceA, priceB);
        _open(TAKE, _noRoutes());
        _commit(TAKE, _route(maxRepay));
        // The caller is the take's registered rule module (an approved deleverage template whose health rule fired): the unattended path.
        SymHealthRule rule = new SymHealthRule(TAKE, true, HEALTH);
        vm.prank(OWNER);
        vault.approveRuleTemplate(address(rule).codehash, true);
        vm.prank(OWNER);
        vault.approveDeleverageTemplate(address(rule).codehash, true);
        vm.prank(OP);
        vault.registerRule(TAKE, address(rule));
        aT.mint(address(vault), 2 ** 100);

        vm.prank(address(rule));
        try vault.deleverage(TAKE, 7) {
            _onSuccess();
            uint256 repay = ex.lastAmount();
            if (ex.calls() == 1) {
                // The amount is what the position needs, never above the committed cap or the real debt, nobody else's number.
                assert(repay > 0 && repay <= maxRepay && repay <= debt);
                assert(healthFactor < 1.4e18); // a position already at the target is not deleveraged
                assert(ex.lastDebt() == address(tB) && ex.lastCollateral() == address(tA));
                assert(ex.lastVia() == VIA && ex.lastMinHealthFactor() == 1.4e18);
                assert(ex.lastMinOut() >= repay + FlashMath.premiumCeil(repay, 9)); // the sale covers repayment + premium
                assert(ex.pulled() == ex.lastCollateralAmount() && !ex.pulledMore()); // exactly the amount sold, not one unit more
                assert(_status(TAKE) == TakeVault.TakeStatus.Open);
            } else {
                assert(_status(TAKE) == TakeVault.TakeStatus.Exited); // the flash did not happen: the committed full exit did
            }
        } catch {}
        assert(aT.allowance(address(vault), address(ex)) == 0);
        assert(!aT.approvedOther());
        assert(!tA.bad() && !tB.bad());
    }

    /// The operator (a manual caller) never gets the fallback exit: it either runs the committed flash, or the call reverts with nothing changed.
    function _propManual(uint256 debt, uint256 maxRepay, uint256 healthFactor, bool failAfter) internal {
        vm.assume(debt < 2 ** 32 && maxRepay > 0 && maxRepay < 2 ** 32 && healthFactor < 2 ** 64);
        SymFlashExecutor ex = _setupExecutor(debt, healthFactor, failAfter);
        _priced(1_000, 1_000);
        _open(TAKE, _noRoutes());
        _commit(TAKE, _route(maxRepay));
        aT.mint(address(vault), 2 ** 100);

        vm.prank(OP);
        try vault.deleverage(TAKE, 7) {
            assert(ex.calls() == 1 && !failAfter);
            assert(_status(TAKE) == TakeVault.TakeStatus.Open);
        } catch {
            assert(_status(TAKE) == TakeVault.TakeStatus.Open); // no exit happened
            assert(ex.calls() == 0 && aT.allowance(address(vault), address(ex)) == 0);
        }
    }

    /// Who can reach `deleverage`.
    function _propAccess(bool triggeredA, uint8 reasonA, bool approved) internal {
        _priced(1, 1);
        SymFlashExecutor ex = _setupExecutor(1_000, 1.1e18, true);
        SymHealthRule ruleA = new SymHealthRule(TAKE, triggeredA, reasonA);
        SymHealthRule ruleB = new SymHealthRule(TAKE2, true, HEALTH);
        vm.prank(OWNER);
        vault.approveRuleTemplate(address(ruleA).codehash, true);
        if (approved) {
            vm.prank(OWNER);
            vault.approveDeleverageTemplate(address(ruleA).codehash, true);
        }
        _open(TAKE, _noRoutes());
        _open(TAKE2, _noRoutes());
        _commit(TAKE, _route(500));
        _commit(TAKE2, _route(500));
        vm.prank(OP);
        vault.registerRule(TAKE, address(ruleA));
        vm.prank(OP);
        vault.registerRule(TAKE2, address(ruleB));
        aT.mint(address(vault), 2 ** 100);

        vm.prank(address(ruleA)); // take A's module, take B's deleverage
        try vault.deleverage(TAKE2, 7) {
            assert(false);
        } catch {}
        vm.prank(address(ruleB));
        try vault.deleverage(TAKE, 7) {
            assert(false);
        } catch {}
        SymHealthRule rogue = new SymHealthRule(TAKE, true, HEALTH); // approved code, triggered, health, but never registered
        vm.prank(address(rogue));
        try vault.deleverage(TAKE, 7) {
            assert(false);
        } catch {}
        vm.prank(THIEF);
        try vault.deleverage(TAKE, 7) {
            assert(false);
        } catch {}
        assert(ex.calls() == 0 && _status(TAKE) == TakeVault.TakeStatus.Open && _status(TAKE2) == TakeVault.TakeStatus.Open);

        vm.prank(address(ruleA));
        try vault.deleverage(TAKE, 7) {
            _onSuccess();
            assert(approved && triggeredA && reasonA == HEALTH); // template approved, the rule fired, and it was the health rule
            assert(_status(TAKE2) == TakeVault.TakeStatus.Open); // only its own take
        } catch {}
    }
}

contract DeleverageVaultHalmos is DeleverageVaultBase {
    function check_deleverage_numbersAreCommitted(uint256 debt, uint256 maxRepay, uint256 priceA, uint256 priceB, uint256 healthFactor, bool failAfter) public {
        _propSizing(debt, maxRepay, priceA, priceB, healthFactor, failAfter);
    }

    function check_deleverage_manualCallerNeverFallsBack(uint256 debt, uint256 maxRepay, uint256 healthFactor, bool failAfter) public {
        _propManual(debt, maxRepay, healthFactor, failAfter);
    }

    function check_deleverage_access(bool triggeredA, uint8 reasonA, bool approved) public {
        _propAccess(triggeredA, reasonA, approved);
    }

    /// The vault may call it through the committed module only once per trigger-check: a healthy position cannot be deleveraged by a module.
    function check_deleverage_moduleNeedsATriggeredRule(uint8 reasonA) public {
        _propAccess(false, reasonA, true);
    }

    // NOT proved symbolically: minOut(grossUp(x, s), s) >= x and fairOut(fairIn(x)) >= x (the sale covers repayment + premium at the oracle
    // prices). Nested 256-bit divisions time out the solver even for a fixed slippage and amounts below 2**24 (three attempts, 180 s each, see
    // handoff.md). The vault does not rely on them alone: `check_deleverage_numbersAreCommitted` proves `minOut >= repay + premium` of the
    // real vault for symbolic prices, and both laws are fuzzed in TakeVaultDeleverage.t.sol (DeleverageMathTest, 512 runs) and fast-checked
    // in src/flash/deleverage.test.ts.
}

/// @notice Reachability of the success paths (expected to FAIL under `halmos --function ^reach_`).
contract DeleverageVaultHalmosReach is DeleverageVaultBase {
    function _onSuccess() internal pure override {
        assert(false);
    }

    function reach_deleverage_flashRuns(uint256 debt, uint256 maxRepay, uint256 priceA, uint256 priceB, uint256 healthFactor) public {
        _propSizing(debt, maxRepay, priceA, priceB, healthFactor, false);
    }

    function reach_deleverage_moduleSucceeds(bool triggeredA, uint8 reasonA, bool approved) public {
        _propAccess(triggeredA, reasonA, approved);
    }
}

// ---------------------------------------------------------------------------------------------
// Broken variants: `halmos --function ^checkBroken_` must report a counterexample for every function.
// ---------------------------------------------------------------------------------------------

/// @dev Any triggered rule may deleverage, whatever fired.
contract BrokenAnyReasonVault is TakeVault {
    constructor(address o, address op) TakeVault(o, op) {}

    function _requireHealthTrigger(uint8) internal pure override {}
}

/// @dev Ignores the committed cap on the amount repaid.
contract BrokenIgnoresCapVault is TakeVault {
    constructor(address o, address op) TakeVault(o, op) {}

    function _sizeDeleverage(DeleverageRoute memory r, ILendingPool pool) internal view override returns (uint256, uint256, uint256) {
        r.maxRepay = type(uint256).max;
        return super._sizeDeleverage(r, pool);
    }
}

/// @dev A sale floor that does not cover the repayment.
contract BrokenLowMinOutVault is TakeVault {
    constructor(address o, address op) TakeVault(o, op) {}

    function _saleFor(DeleverageRoute memory r, uint256 owed) internal view override returns (uint256 sold, uint256) {
        (sold,) = super._saleFor(r, owed);
        return (sold, 1);
    }
}

contract DeleverageHalmosBrokenReason is DeleverageVaultBase {
    function _deploy() internal override returns (TakeVault) {
        return new BrokenAnyReasonVault(OWNER, OP);
    }

    function checkBroken_deleverage_access(bool triggeredA, uint8 reasonA, bool approved) public {
        _propAccess(triggeredA, reasonA, approved);
    }
}

contract DeleverageHalmosBrokenCap is DeleverageVaultBase {
    function _deploy() internal override returns (TakeVault) {
        return new BrokenIgnoresCapVault(OWNER, OP);
    }

    function checkBroken_deleverage_cap(uint256 debt, uint256 maxRepay, uint256 priceA, uint256 priceB, uint256 healthFactor, bool failAfter) public {
        _propSizing(debt, maxRepay, priceA, priceB, healthFactor, failAfter);
    }
}

contract DeleverageHalmosBrokenMinOut is DeleverageVaultBase {
    function _deploy() internal override returns (TakeVault) {
        return new BrokenLowMinOutVault(OWNER, OP);
    }

    function checkBroken_deleverage_minOut(uint256 debt, uint256 maxRepay, uint256 priceA, uint256 priceB, uint256 healthFactor, bool failAfter) public {
        _propSizing(debt, maxRepay, priceA, priceB, healthFactor, failAfter);
    }
}

/// @notice The variant module: HealthFactorBelow -> `vault.deleverage` (never `exit`), every other rule -> `vault.exit`, own take only,
///         nothing when not triggered, and it keeps its schedule while the take is open. Run: `halmos --contract DeleverageModuleHalmos`.
contract DeleverageModuleHalmos is RuleHalmosBase {
    function _newModule() internal virtual override returns (RuleModule) {
        return new DeleverageRuleModule(address(this));
    }

    function _healthNode(address market, uint256 level) internal pure returns (Node memory n) {
        n.kind = Kind.HealthFactorBelow;
        n.source = market;
        n.level = level;
    }

    function check_deleverageModule_poke_healthDeleverages_othersExit(
        uint256 collateral,
        uint256 debt,
        uint256 healthFactor,
        uint256 level,
        uint256 a,
        uint256 nowTs
    ) public {
        vm.assume(level > 0 && level <= type(uint128).max && a > 0 && a <= type(uint64).max);
        spy.setNav(1, 0, true, 0, true);
        Node[] memory nodes = new Node[](3);
        nodes[0] = _comb(Kind.AnyOf, 6);
        nodes[1] = _healthNode(address(new SymMarket(collateral, debt, healthFactor)), level);
        nodes[2] = _time(a);
        RuleModule m = _init(nodes);
        vm.warp(nowTs);
        (bool t, uint8 r) = m.check();
        m.poke();
        if (!t) {
            assert(spy.exitCalls() == 0 && spy.otherCalls() == 0);
        } else if (r == RuleReasons.HEALTH) {
            assert(spy.exitCalls() == 0 && spy.otherCalls() == 1); // deleverage, not exit
            assert(spy.lastOtherSelector() == IVaultDeleverage.deleverage.selector);
            assert(keccak256(spy.lastOtherData()) == keccak256(abi.encodeCall(IVaultDeleverage.deleverage, (TAKE, RuleReasons.DELEVERAGE))));
        } else {
            assert(r == RuleReasons.TIME);
            assert(spy.exitCalls() == 1 && spy.otherCalls() == 0); // another rule: the full exit
            assert(spy.lastTakeId() == TAKE && spy.lastReason() == r && spy.lastCaller() == address(m));
        }
        assert(address(m).balance == 0);
    }

    /// After a poke the module has booked its own next poke iff the take is open (a deleverage leaves it open); HBAR never leaves it.
    function check_deleverageModule_rearms_iffTheTakeIsOpen(uint256 healthFactor, uint256 level, uint8 status, uint256 nowTs) public {
        vm.assume(level > 0 && level <= type(uint128).max && status <= 2 && nowTs > 0 && nowTs < 2 ** 62);
        spy.setNav(status, 0, true, 0, true);
        RuleModule m = _init(_one(_healthNode(address(new SymMarket(1, 1, healthFactor)), level)));
        vm.deal(address(m), 10 ether);
        vm.warp(nowTs);
        m.poke();
        assert((hss.count() == 1) == (status == 1));
        if (hss.count() == 1) {
            (address caller, address to,,, uint64 value,,,) = hss.bookingAt(0);
            assert(caller == address(m) && to == address(m) && value == 0);
        }
    }
}
