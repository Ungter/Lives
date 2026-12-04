// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {SymTest} from "halmos-cheatcodes/SymTest.sol";
import {FlashExecutor} from "../../src/FlashExecutor.sol";
import {FlashMath} from "../../src/libraries/FlashMath.sol";
import {ILendingPoolAddressesProvider} from "../../src/interfaces/ILendingPoolAddressesProvider.sol";
import {IUniswapV2Router02} from "../../src/interfaces/IUniswapV2Router02.sol";
import {
    SymToken,
    SymProvider,
    SymPool,
    SymRouter,
    ExecutorHarness,
    BrokenNoHealthCheck,
    BrokenNoLeverageCheck,
    BrokenNoMinOutCheck,
    BrokenNoProfitCheck,
    BrokenNoSweep
} from "./HalmosMocks.sol";

/// @notice Symbolic properties of FlashExecutor (PROPOSAL 6.18 / 6.20). Run from contracts/: `halmos` (default pattern ^check_).
///
/// Model: tokens, pool and router are symbolic mocks (HalmosMocks.sol). The pool reports prover-chosen collateral, debt and
/// health factor; the router ignores amountOutMin and pays a prover-chosen amount, so every guarantee below must come from
/// the executor's own checks. Each strategy property reads "if the call succeeds, then the check holds", i.e. the
/// strategy reverts unless the check passes. Amounts are bounded to < 2**64 (HBAR total supply is < 2**63 tinybars).
///
/// Vacuity guard: `reach_*` (HalmosReach below) asserts false on each success path; `halmos --function ^reach_` must FAIL
/// for every one, proving the success branches are reachable and the properties are not vacuously true.
interface IHevm {
    function assume(bool condition) external pure;
    function prank(address caller) external;
}

abstract contract HalmosBase is SymTest {
    /// @dev Foundry/Halmos cheatcode address; forge-std's Test base is not used (it pulls cheatcodes Halmos does not support).
    IHevm internal constant vm = IHevm(address(uint160(uint256(keccak256("hevm cheat code")))));

    address internal constant OPERATOR = address(0xA11CE);
    address internal constant BORROWER = address(0xB0B);

    SymToken internal tA; // flash-borrowed asset (debt asset)
    SymToken internal tB; // collateral asset
    SymToken internal aA;
    SymToken internal aB;
    SymPool internal pool;
    SymRouter internal router;
    FlashExecutor internal exec;

    /// @dev Deploys the executor under test (real or a deliberately broken variant).
    function _make(ILendingPoolAddressesProvider provider, IUniswapV2Router02 r, address op) internal virtual returns (FlashExecutor) {
        return new FlashExecutor(provider, r, op);
    }

    /// @dev Called on every success path of a strategy property (reach_* overrides it with `assert(false)`).
    function _onSuccess() internal virtual {}

    function _u64(string memory name) internal returns (uint256 v) {
        v = svm.createUint256(name);
        vm.assume(v < 2 ** 64);
    }

    function _world() internal {
        tA = new SymToken();
        tB = new SymToken();
        aA = new SymToken();
        aB = new SymToken();
        pool = new SymPool(
            tA, tB, aA, aB, _u64("coll"), _u64("debt"), svm.createUint256("hf"), _u64("repayCap"), _u64("liqCap"), _u64("liqSeized")
        );
        router = new SymRouter(_u64("routerOut"));
        exec = _make(ILendingPoolAddressesProvider(address(new SymProvider(address(pool)))), IUniswapV2Router02(address(router)), OPERATOR);
    }

    function _route() internal returns (FlashExecutor.SwapRoute memory) {
        return FlashExecutor.SwapRoute({via: svm.createAddress("via"), minOut: _u64("minOut")});
    }

    // ---- shared post-conditions ----

    function _assertNothingStranded() internal view {
        assert(tA.balanceOf(address(exec)) == 0);
        assert(tB.balanceOf(address(exec)) == 0);
        assert(aA.balanceOf(address(exec)) == 0);
        assert(aB.balanceOf(address(exec)) == 0);
    }

    /// @dev The pool was repaid at least loan + premium, and the executor had approved loan + premium rounded up.
    function _assertRepaid(uint256 amount) internal view {
        assert(pool.settled());
        assert(pool.lastAmount() == amount);
        assert(pool.lastPulled() == amount + pool.lastPremium());
        assert(pool.lastPremium() == (amount * 9) / 10_000);
        assert(pool.lastAllowance() >= amount + FlashMath.premiumCeil(amount, 9));
    }

    function _assertSwapChecked(uint256 minOut) internal view {
        assert(minOut > 0);
        assert(router.swapped());
        assert(router.lastOut() >= minOut);
    }

    // ---- strategy properties ----

    function _propLeverage() internal {
        _world();
        FlashExecutor.LeverageParams memory p = FlashExecutor.LeverageParams({
            collateral: address(tB),
            debt: address(tA),
            amount: _u64("amount"),
            seed: _u64("seed"),
            route: _route(),
            minHealthFactor: svm.createUint256("minHf"),
            maxLeverageBps: svm.createUint256("maxLeverageBps")
        });
        vm.assume(p.maxLeverageBps < 2 ** 32);
        tB.mint(OPERATOR, p.seed);
        vm.prank(OPERATOR);
        tB.approve(address(exec), type(uint256).max);

        vm.prank(OPERATOR);
        try exec.leverageLoop(p) {
            _onSuccess();
            assert(p.minHealthFactor >= 1e18);
            assert(pool.hf() >= p.minHealthFactor); // health factor after >= target
            assert(pool.debt() < pool.coll() && pool.coll() * 10_000 <= p.maxLeverageBps * (pool.coll() - pool.debt())); // leverage <= max
            _assertSwapChecked(p.route.minOut);
            _assertRepaid(p.amount);
            _assertNothingStranded();
        } catch {}
    }

    function _propDeleverage() internal {
        _world();
        FlashExecutor.DeleverageParams memory p = FlashExecutor.DeleverageParams({
            collateral: address(tB),
            debt: address(tA),
            amount: _u64("amount"),
            collateralAmount: svm.createUint256("collateralAmount"),
            route: _route(),
            minHealthFactor: svm.createUint256("minHf")
        });
        aB.mint(OPERATOR, _u64("aBalance"));
        vm.prank(OPERATOR);
        aB.approve(address(exec), type(uint256).max);

        vm.prank(OPERATOR);
        try exec.deleverage(p) {
            _onSuccess();
            assert(p.minHealthFactor >= 1e18);
            assert(pool.debt() == 0 || pool.hf() >= p.minHealthFactor); // debt closed, or health factor after >= target
            _assertSwapChecked(p.route.minOut);
            _assertRepaid(p.amount);
            _assertNothingStranded();
        } catch {}
    }

    function _propCollateralSwap() internal {
        _world();
        FlashExecutor.CollateralSwapParams memory p = FlashExecutor.CollateralSwapParams({
            oldCollateral: address(tB),
            newCollateral: address(tA),
            amount: _u64("amount"),
            oldAmount: svm.createUint256("oldAmount"),
            route: _route(),
            minHealthFactor: svm.createUint256("minHf")
        });
        aB.mint(OPERATOR, _u64("aBalance"));
        vm.prank(OPERATOR);
        aB.approve(address(exec), type(uint256).max);

        vm.prank(OPERATOR);
        try exec.collateralSwap(p) {
            _onSuccess();
            assert(p.minHealthFactor >= 1e18);
            assert(pool.hf() >= p.minHealthFactor); // health factor after >= target
            _assertSwapChecked(p.route.minOut);
            _assertRepaid(p.amount);
            _assertNothingStranded();
        } catch {}
    }

    function _propLiquidation() internal {
        _world();
        FlashExecutor.LiquidationParams memory p = FlashExecutor.LiquidationParams({
            collateral: address(tB),
            debt: address(tA),
            user: BORROWER,
            debtToCover: _u64("debtToCover"),
            route: _route(),
            minProfit: _u64("minProfit")
        });

        vm.prank(OPERATOR);
        try exec.liquidate(p) {
            _onSuccess();
            _assertSwapChecked(p.route.minOut);
            assert(tA.balanceOf(OPERATOR) >= p.minProfit); // profit after premium and price impact >= minProfit
            _assertRepaid(p.debtToCover);
            _assertNothingStranded();
        } catch {}
    }
}

contract FlashExecutorHalmos is HalmosBase {
    // ---- repayment >= loan + premium (rounded up), for every strategy ----
    // (asserted inside each strategy property through _assertRepaid, plus the pure arithmetic below)

    /// @dev ceilDiv is a true ceiling for every x < 2**24 (the product amount * bps is abstracted as x). A 256-bit symbolic
    ///      division is slow for the SMT backend (2**78 timed out at 300 s, 2**40 took 120 s), so the bound is kept small here and the
    ///      full range is covered by the fuzz test testFuzz_premiumCeil_isCeil in FlashExecutor.t.sol.
    function check_ceilDiv_isCeiling(uint256 x) public pure {
        vm.assume(x < 2 ** 24);
        uint256 c = FlashMath.ceilDiv(x, 10_000);
        assert(c * 10_000 >= x); // never rounds down
        assert(x == 0 ? c == 0 : (c - 1) * 10_000 < x); // and is the smallest such value
    }

    /// @dev For every amount, pool premium and premium rate: the executor holds at least loan + the pool's premium AND
    ///      loan + the rounded-up premium before it approves the pool.
    function check_repayAmount_coversPoolAndRoundedUpPremium(uint256 amount, uint256 poolPremium, uint256 bps) public {
        vm.assume(amount < 2 ** 64 && poolPremium < 2 ** 64 && bps <= 10_000);
        uint256 repay = FlashMath.repayAmount(amount, poolPremium, bps);
        assert(repay >= amount + poolPremium);
        assert(repay >= amount + FlashMath.premiumCeil(amount, bps));
        assert(repay == amount + poolPremium || repay == amount + FlashMath.premiumCeil(amount, bps));
    }

    // ---- strategies revert unless their checks pass ----

    function check_leverageLoop_checks() public {
        _propLeverage();
    }

    function check_deleverage_checks() public {
        _propDeleverage();
    }

    function check_collateralSwap_checks() public {
        _propCollateralSwap();
    }

    function check_liquidation_checks() public {
        _propLiquidation();
    }

    // ---- access control ----

    function check_executeOperation_onlyPoolAndSelf(address caller, address initiator, address asset, uint256 amount, uint256 premium) public {
        _world();
        ExecutorHarness h = new ExecutorHarness(
            ILendingPoolAddressesProvider(address(new SymProvider(address(pool)))), IUniswapV2Router02(address(router)), OPERATOR
        );
        // The harness's pool is `pool`; the callback is open (a flash loan is "running").
        h.forceActive();

        address[] memory assets = new address[](1);
        uint256[] memory amounts = new uint256[](1);
        uint256[] memory premiums = new uint256[](1);
        assets[0] = asset;
        amounts[0] = amount;
        premiums[0] = premium;

        vm.prank(caller);
        (bool ok, bytes memory ret) = address(h).call(abi.encodeCall(h.executeOperation, (assets, amounts, premiums, initiator, "")));
        bytes4 sel = ret.length >= 4 ? bytes4(ret) : bytes4(0);

        if (caller != address(pool)) {
            assert(!ok);
            assert(sel == FlashExecutor.NotPool.selector);
        } else if (initiator != address(h)) {
            assert(!ok);
            assert(sel == FlashExecutor.BadInitiator.selector);
        } else {
            // Both guards pass; the empty params then fail to decode (a bare revert), never a guard error.
            assert(!ok);
            assert(sel != FlashExecutor.NotPool.selector && sel != FlashExecutor.BadInitiator.selector);
        }
    }

    function check_executeOperation_rejectsWhenIdle(address caller, address initiator) public {
        _world();
        address[] memory assets = new address[](1);
        uint256[] memory amounts = new uint256[](1);
        uint256[] memory premiums = new uint256[](1);
        vm.prank(caller);
        try exec.executeOperation(assets, amounts, premiums, initiator, "") returns (bool) {
            assert(false);
        } catch {}
    }

    function check_entryPoints_onlyOperator(address caller) public {
        _world();
        vm.assume(caller != OPERATOR);
        FlashExecutor.LeverageParams memory lp;
        FlashExecutor.DeleverageParams memory dp;
        FlashExecutor.CollateralSwapParams memory cp;
        FlashExecutor.LiquidationParams memory xp;

        vm.prank(caller);
        try exec.leverageLoop(lp) {
            assert(false);
        } catch {}
        vm.prank(caller);
        try exec.deleverage(dp) {
            assert(false);
        } catch {}
        vm.prank(caller);
        try exec.collateralSwap(cp) {
            assert(false);
        } catch {}
        vm.prank(caller);
        try exec.liquidate(xp) {
            assert(false);
        } catch {}
    }

    /// @dev A flash loan cannot be started from inside a running one.
    function check_noNestedStrategy() public {
        _world();
        ExecutorHarness h = new ExecutorHarness(
            ILendingPoolAddressesProvider(address(new SymProvider(address(pool)))), IUniswapV2Router02(address(router)), OPERATOR
        );
        h.forceActive();
        FlashExecutor.LiquidationParams memory p = FlashExecutor.LiquidationParams({
            collateral: address(tB),
            debt: address(tA),
            user: BORROWER,
            debtToCover: _u64("debtToCover"),
            route: _route(),
            minProfit: 0
        });
        vm.prank(OPERATOR);
        try h.liquidate(p) {
            assert(false);
        } catch {}
    }
}

/// @notice Reachability of every success path (expected to FAIL under `halmos --function ^reach_`).
contract HalmosReach is HalmosBase {
    function _onSuccess() internal pure override {
        assert(false);
    }

    function reach_leverageLoop() public {
        _propLeverage();
    }

    function reach_deleverage() public {
        _propDeleverage();
    }

    function reach_collateralSwap() public {
        _propCollateralSwap();
    }

    function reach_liquidation() public {
        _propLiquidation();
    }
}

// ---------------------------------------------------------------------------------------------
// Broken variants: `halmos --function ^checkBroken_` must report a counterexample for every function.
// They are named checkBroken_* so the default pattern (^check_) never selects them.
// ---------------------------------------------------------------------------------------------

contract HalmosBrokenHealth is HalmosBase {
    function _make(ILendingPoolAddressesProvider p, IUniswapV2Router02 r, address op) internal override returns (FlashExecutor) {
        return new BrokenNoHealthCheck(p, r, op);
    }

    function checkBroken_leverageLoop_healthFactor() public {
        _propLeverage();
    }

    function checkBroken_collateralSwap_healthFactor() public {
        _propCollateralSwap();
    }

    function checkBroken_deleverage_healthFactor() public {
        _propDeleverage();
    }
}

contract HalmosBrokenLeverage is HalmosBase {
    function _make(ILendingPoolAddressesProvider p, IUniswapV2Router02 r, address op) internal override returns (FlashExecutor) {
        return new BrokenNoLeverageCheck(p, r, op);
    }

    function checkBroken_leverageLoop_cap() public {
        _propLeverage();
    }
}

contract HalmosBrokenMinOut is HalmosBase {
    function _make(ILendingPoolAddressesProvider p, IUniswapV2Router02 r, address op) internal override returns (FlashExecutor) {
        return new BrokenNoMinOutCheck(p, r, op);
    }

    function checkBroken_leverageLoop_minOut() public {
        _propLeverage();
    }

    function checkBroken_liquidation_minOut() public {
        _propLiquidation();
    }
}

contract HalmosBrokenProfit is HalmosBase {
    function _make(ILendingPoolAddressesProvider p, IUniswapV2Router02 r, address op) internal override returns (FlashExecutor) {
        return new BrokenNoProfitCheck(p, r, op);
    }

    function checkBroken_liquidation_minProfit() public {
        _propLiquidation();
    }
}

contract HalmosBrokenSweep is HalmosBase {
    function _make(ILendingPoolAddressesProvider p, IUniswapV2Router02 r, address op) internal override returns (FlashExecutor) {
        return new BrokenNoSweep(p, r, op);
    }

    function checkBroken_leverageLoop_strandedTokens() public {
        _propLeverage();
    }
}
