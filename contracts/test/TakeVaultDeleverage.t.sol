// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {FlashExecutor} from "../src/FlashExecutor.sol";
import {TakeVault} from "../src/TakeVault.sol";
import {BonzoAdapter} from "../src/adapters/BonzoAdapter.sol";
import {ExitRoute, DeleverageRoute} from "../src/interfaces/ITakeVault.sol";
import {IVaultDeleverage} from "../src/rules/DeleverageRuleModule.sol";
import {ILendingPool} from "../src/interfaces/ILendingPool.sol";
import {ILendingPoolAddressesProvider} from "../src/interfaces/ILendingPoolAddressesProvider.sol";
import {IUniswapV2Router02} from "../src/interfaces/IUniswapV2Router02.sol";
import {ExitMath} from "../src/libraries/ExitMath.sol";
import {DeleverageRuleModule} from "../src/rules/DeleverageRuleModule.sol";
import {DeleverageRuleModuleFactory} from "../src/rules/DeleverageRuleModuleFactory.sol";
import {RuleModule} from "../src/rules/RuleModule.sol";
import {RuleModuleFactory} from "../src/rules/RuleModuleFactory.sol";
import {Kind, Node, Op, RuleReasons} from "../src/rules/RuleTypes.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockFeed} from "./mocks/MockFeed.sol";
import {MockHts} from "./mocks/MockHts.sol";
import {MockLendingPool} from "./mocks/MockLendingPool.sol";
import {MockOracle} from "./mocks/MockOracle.sol";
import {MockRouter} from "./mocks/MockRouter.sol";
import {MockMarket, SpyVault} from "./mocks/RuleMocks.sol";
import {FlashFixture, MockProvider} from "./FlashExecutor.t.sol";
import {RuleNodes} from "./RuleModule.t.sol";
import {HssEtch} from "./RuleSchedule.t.sol";
import {MockScheduleService} from "./mocks/MockScheduleService.sol";

/// @notice S7 world: a real TakeVault that owns a Bonzo (mock Aave v2) position through the real BonzoAdapter, the real FlashExecutor
///         wired as its executor, and rule modules from the real factories. WHBAR (8 dp, $0.10 -> crashes to $0.08), USDC (6 dp, $1).
///         Position: 10_000 WHBAR ($1000) supplied, 560 USDC borrowed -> health factor 1.339 (threshold 75%); at $0.08 it is 1.071.
/// @dev Exposes the vault's sale math (`_saleFor`) to a test.
contract SaleHarness is TakeVault {
    constructor(address o, address op) TakeVault(o, op) {}

    function sale(DeleverageRoute memory r, uint256 owed) external view returns (uint256, uint256) {
        return _saleFor(r, owed);
    }
}

abstract contract DeleverageFixture is Test, RuleNodes {
    address internal constant HTS = address(0x167);
    uint256 internal constant T0 = 1_800_000_000;
    bytes32 internal constant TAKE = keccak256("lev-take-1");
    bytes32 internal constant TAKE2 = keccak256("lev-take-2");
    uint256 internal constant LEVEL = 1.2e18;
    uint256 internal constant TARGET = 1.4e18;
    uint256 internal constant HBAR_PRICE = 10_000_000; // $0.10, 8 decimals
    uint256 internal constant HBAR_CRASH = 8_000_000; // $0.08

    address internal owner = makeAddr("owner");
    address internal operator = makeAddr("operator");
    address internal execOperator = makeAddr("execOperator");
    address internal attacker = makeAddr("attacker");
    address internal lp = makeAddr("lp");

    MockERC20 internal usdc;
    MockERC20 internal whbar;
    MockFeed internal hbarFeed;
    MockFeed internal usdcFeed;
    MockOracle internal oracle;
    MockLendingPool internal pool;
    MockRouter internal router;
    FlashExecutor internal exec;
    BonzoAdapter internal bonzo;
    TakeVault internal vault;
    DeleverageRuleModuleFactory internal factory;
    address internal aWhbar;
    address internal aUsdc;

    function setUp() public virtual {
        vm.warp(T0);
        vm.etch(HTS, address(new MockHts()).code);
        usdc = new MockERC20("USD Coin", "USDC", 6);
        whbar = new MockERC20("Wrapped HBAR", "WHBAR", 8);
        hbarFeed = new MockFeed(8, int256(HBAR_PRICE));
        usdcFeed = new MockFeed(8, 100_000_000);
        oracle = new MockOracle();
        oracle.setPrice(address(usdc), 1e18);
        pool = new MockLendingPool(oracle);
        aUsdc = pool.addReserve(address(usdc), 7500, 7800, 10450);
        aWhbar = pool.addReserve(address(whbar), 6500, 7500, 10500);
        router = new MockRouter();
        router.setImpactBps(30);
        _setHbarPrice(HBAR_PRICE);

        usdc.mint(lp, 10_000e6);
        vm.startPrank(lp);
        usdc.approve(address(pool), type(uint256).max);
        pool.deposit(address(usdc), 10_000e6, lp, 0);
        vm.stopPrank();

        exec = new FlashExecutor(
            ILendingPoolAddressesProvider(address(new MockProvider(address(pool)))), IUniswapV2Router02(address(router)), execOperator
        );
        bonzo = new BonzoAdapter(ILendingPool(address(pool)));
        vault = new TakeVault(owner, operator);
        vm.prank(execOperator);
        exec.setVault(address(vault));

        vm.startPrank(owner);
        vault.setAdapter(address(bonzo), true);
        vault.setLimits(address(whbar), 20_000e8, 40_000e8);
        vault.setFeed(address(whbar), address(hbarFeed), 3600);
        vault.setFeed(address(usdc), address(usdcFeed), 3600);
        vault.setFeed(aWhbar, address(hbarFeed), 3600); // the aToken is valued like its underlying (exit minOut)
        vault.setFlashExecutor(address(exec));
        vm.stopPrank();
        whbar.mint(address(vault), 10_000e8);
        factory = new DeleverageRuleModuleFactory();
    }

    // ---- price moves: the Chainlink feed (vault), the Aave oracle (pool) and the router move together ----

    function _setHbarPrice(uint256 usd8) internal {
        hbarFeed.push(int256(usd8));
        oracle.setPrice(address(whbar), usd8 * 1e10);
        router.setRate(address(whbar), address(usdc), usd8, 1e10);
        router.setRate(address(usdc), address(whbar), 1e10, usd8);
    }

    // ---- builders ----

    function _route(uint256 maxRepay, uint256 target, uint16 slippageBps) internal view returns (DeleverageRoute memory) {
        return DeleverageRoute({
            debtAsset: address(usdc),
            collateralAsset: address(whbar),
            maxRepay: maxRepay,
            targetHealthFactor: target,
            maxSlippageBps: slippageBps,
            via: address(0)
        });
    }

    function _exitRoutes() internal view returns (ExitRoute[] memory exits) {
        exits = new ExitRoute[](1);
        exits[0] = ExitRoute({adapter: address(bonzo), path: abi.encodePacked(aWhbar, address(whbar)), maxSlippageBps: 100});
    }

    function _exec(bytes32 takeId, bytes memory data) internal {
        vm.prank(operator);
        vault.execute(takeId, address(bonzo), data);
    }

    /// @dev Opens `takeId`, supplies all the vault's WHBAR to Bonzo and borrows 560 USDC against it (all through the vault's adapter).
    function _openPosition(bytes32 takeId) internal {
        vm.prank(operator);
        vault.openTake(takeId, _exitRoutes());
        _exec(takeId, abi.encodeCall(BonzoAdapter.deposit, (address(whbar), 10_000e8, aWhbar)));
        vm.prank(address(vault));
        pool.approveDelegation(address(usdc), address(bonzo), type(uint256).max);
        _exec(takeId, abi.encodeCall(BonzoAdapter.borrow, (address(0), 0, address(usdc), 560e6)));
    }

    function _commit(bytes32 takeId, DeleverageRoute memory route) internal {
        vm.prank(operator);
        vault.setDeleverageRoute(takeId, route);
    }

    function _healthNodes() internal view returns (Node[] memory) {
        return _one(_hf(address(pool), LEVEL));
    }

    /// @dev Approves the variant's code hash for registration and for `deleverage`.
    function _approveVariant() internal {
        bytes32 codehash = factory.moduleCodehash();
        vm.startPrank(owner);
        vault.approveRuleTemplate(codehash, true);
        vault.approveDeleverageTemplate(codehash, true);
        vm.stopPrank();
    }

    function _register(bytes32 takeId, Node[] memory nodes) internal returns (DeleverageRuleModule m) {
        m = DeleverageRuleModule(payable(factory.create(address(vault), takeId, nodes, INTERVAL)));
        vm.prank(operator);
        vault.registerRule(takeId, address(m));
    }

    /// @dev The default take: position built, route committed (cap 320 USDC, target 1.4, 1% slippage), HF module registered.
    function _world() internal returns (DeleverageRuleModule m) {
        return _world(_route(320e6, TARGET, 100));
    }

    function _world(DeleverageRoute memory route) internal returns (DeleverageRuleModule m) {
        _openPosition(TAKE);
        _commit(TAKE, route);
        _approveVariant();
        m = _register(TAKE, _healthNodes());
    }

    // ---- reads ----

    function _hfOf(address user) internal view returns (uint256 hf) {
        (,,,,, hf) = pool.getUserAccountData(user);
    }

    function _debtOf(address user) internal view returns (uint256) {
        return pool.debtOf(address(usdc), user);
    }

    function _status(bytes32 takeId) internal view returns (TakeVault.TakeStatus status) {
        (status,,,,,,) = vault.takeInfo(takeId);
    }

    function _assertExecutorEmpty() internal view {
        assertEq(usdc.balanceOf(address(exec)), 0, "usdc stranded");
        assertEq(whbar.balanceOf(address(exec)), 0, "whbar stranded");
        assertEq(MockERC20(aUsdc).balanceOf(address(exec)), 0, "aUsdc stranded");
        assertEq(MockERC20(aWhbar).balanceOf(address(exec)), 0, "aWhbar stranded");
    }
}

contract TakeVaultDeleverageTest is DeleverageFixture {
    // ---------------------------------------------------------------------------------------------
    // The happy path: module poke -> flash deleverage
    // ---------------------------------------------------------------------------------------------

    function test_position_isTheVaults() public {
        _world();
        assertEq(MockERC20(aWhbar).balanceOf(address(vault)), 10_000e8);
        assertEq(_debtOf(address(vault)), 560e6);
        assertApproxEqAbs(_hfOf(address(vault)), 1.339e18, 0.001e18);
        assertEq(_hfOf(operator), type(uint256).max, "nothing on the operator account");
    }

    function test_poke_whenHealthy_doesNothing() public {
        DeleverageRuleModule m = _world();
        (bool triggered,) = m.check();
        assertFalse(triggered);
        m.poke();
        assertEq(_debtOf(address(vault)), 560e6);
        assertEq(uint8(_status(TAKE)), uint8(TakeVault.TakeStatus.Open));
    }

    function test_poke_hfBelowLevel_deleverages_andHfRecoversAboveTarget() public {
        DeleverageRuleModule m = _world();
        _setHbarPrice(HBAR_CRASH);
        (bool triggered, uint8 reason) = m.check();
        assertTrue(triggered);
        assertEq(reason, RuleReasons.HEALTH);
        assertLt(_hfOf(address(vault)), LEVEL);
        uint256 aBefore = MockERC20(aWhbar).balanceOf(address(vault));

        (uint256 repay, uint256 sold, uint256 minOut) = vault.previewDeleverage(TAKE);
        // The vault sized the repayment from the pool's own numbers: (T - HF) / (T - c*LT) of the 560 USDC debt, plus 5%.
        assertGt(repay, 280e6, "more than the exact need");
        assertLt(repay, 320e6, "below the committed cap, so the cap did not decide");
        assertEq(repay, 301_055_366, "the same number src/flash/deleverage.ts repayNeeded computes");
        assertGe(minOut, repay + (repay * 9) / 10_000, "the sale covers repayment + premium");

        vm.expectEmit(true, true, true, true, address(exec));
        emit FlashExecutor.FlashExecuted(FlashExecutor.Strategy.Deleverage, address(vault), address(usdc), repay, (repay * 9) / 10_000);
        vm.expectEmit(true, true, false, true, address(vault));
        emit TakeVault.Deleveraged(TAKE, RuleReasons.DELEVERAGE, address(m), repay, sold, minOut);
        vm.prank(attacker); // permissionless
        m.poke();

        assertGe(_hfOf(address(vault)), TARGET, "health factor back above the committed target");
        assertLt(_hfOf(address(vault)), TARGET + 0.15e18, "and not by more than the 5% margin buys");
        assertGt(_hfOf(address(vault)), LEVEL);
        assertEq(_debtOf(address(vault)), 560e6 - repay);
        assertEq(MockERC20(aWhbar).balanceOf(address(vault)), aBefore - sold);
        assertEq(uint8(_status(TAKE)), uint8(TakeVault.TakeStatus.Open), "a deleverage is not an exit");
        assertEq(MockERC20(aWhbar).allowance(address(vault), address(exec)), 0, "aToken approval reset");
        assertEq(usdc.allowance(address(vault), address(exec)), 0);
        _assertExecutorEmpty();
        // The leftover of the sale (router out above minOut) went back to the vault and is the take's.
        uint256 left = usdc.balanceOf(address(vault)) - 560e6;
        assertGt(left, 0);
        assertEq(vault.held(TAKE, address(usdc)), usdc.balanceOf(address(vault)), "leftover credited to the take");
        assertEq(vault.held(TAKE, aWhbar), 10_000e8 - sold, "aToken accounting follows the sale");
    }

    function test_poke_afterDeleverage_noLongerTriggers_andCanBePokedAgain() public {
        DeleverageRuleModule m = _world();
        _setHbarPrice(HBAR_CRASH);
        m.poke();
        (bool triggered,) = m.check();
        assertFalse(triggered);
        uint256 debtAfterFirst = _debtOf(address(vault));
        m.poke(); // harmless: nothing triggers
        assertEq(_debtOf(address(vault)), debtAfterFirst);
    }

    function test_cap_aboveNeed_doesNotChangeWhatIsRepaid() public {
        DeleverageRuleModule m = _world(_route(1_000e6, TARGET, 100));
        _setHbarPrice(HBAR_CRASH);
        (uint256 repay,,) = vault.previewDeleverage(TAKE);
        assertLt(repay, 320e6, "the need, not the generous cap");
        m.poke();
        assertEq(_debtOf(address(vault)), 560e6 - repay);
        assertGe(_hfOf(address(vault)), TARGET);
        assertEq(uint8(_status(TAKE)), uint8(TakeVault.TakeStatus.Open));
        _assertExecutorEmpty();
    }

    function test_deeperDrop_repaysMore_uptoTheCap() public {
        DeleverageRuleModule m = _world(_route(560e6, TARGET, 100));
        _setHbarPrice(HBAR_CRASH);
        (uint256 repayAtCrash,,) = vault.previewDeleverage(TAKE);
        _setHbarPrice(7_500_000); // $0.075: health factor ~1.0
        (uint256 repayDeeper,,) = vault.previewDeleverage(TAKE);
        assertGt(repayDeeper, repayAtCrash, "the amount follows the position, not a number fixed in advance");
        m.poke();
        assertGe(_hfOf(address(vault)), TARGET);
    }

    function test_operatorAndOwner_canDeleverage_andStrangerCannot() public {
        _world();
        vm.prank(attacker);
        vm.expectRevert(TakeVault.NotAuthorized.selector);
        vault.deleverage(TAKE, 3);

        vm.prank(operator);
        vault.deleverage(TAKE, 1); // not triggered: the agent may still choose to cut risk
        assertGe(_hfOf(address(vault)), TARGET);

        // Already at the target: the owner's call reverts cleanly (no fallback exit for a manual caller) and nothing changes.
        uint256 debt = _debtOf(address(vault));
        uint256 hf = _hfOf(address(vault));
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.AlreadyAboveTarget.selector, hf, TARGET));
        vault.deleverage(TAKE, 2);
        assertEq(_debtOf(address(vault)), debt);
        assertEq(uint8(_status(TAKE)), uint8(TakeVault.TakeStatus.Open));
    }

    function test_manualCaller_getsTheFailureBack_noFallbackExit() public {
        _world();
        _setHbarPrice(HBAR_CRASH);
        router.setImpactBps(2_500); // the sale cannot reach its minOut
        vm.prank(operator);
        vm.expectRevert(bytes("INSUFFICIENT_OUTPUT_AMOUNT"));
        vault.deleverage(TAKE, 1);
        vm.prank(owner);
        vm.expectRevert(bytes("INSUFFICIENT_OUTPUT_AMOUNT"));
        vault.deleverage(TAKE, 2);
        assertEq(uint8(_status(TAKE)), uint8(TakeVault.TakeStatus.Open), "no exit happened");
        assertEq(_debtOf(address(vault)), 560e6);
        assertEq(MockERC20(aWhbar).balanceOf(address(vault)), 10_000e8);
    }

    function test_targetOutOfReach_moduleFallsBack_manualCallerReverts() public {
        // 50% slippage allowance: selling collateral at that bound costs more than the debt it frees (c * LT = 1.5 > 1.4).
        DeleverageRuleModule m = _world(_route(560e6, TARGET, 5_000));
        _setHbarPrice(HBAR_CRASH);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.TargetUnreachable.selector, TARGET, uint256(1.50135e18)));
        vault.deleverage(TAKE, 1);
        vm.expectEmit(true, false, false, true, address(vault));
        emit TakeVault.DeleverageFailed(TAKE, TakeVault.TargetUnreachable.selector);
        m.poke();
        assertEq(uint8(_status(TAKE)), uint8(TakeVault.TakeStatus.Exited));
    }

    function test_deleverage_worksWhilePaused() public {
        DeleverageRuleModule m = _world();
        _setHbarPrice(HBAR_CRASH);
        vm.prank(owner);
        vault.setPaused(true);
        m.poke();
        assertGe(_hfOf(address(vault)), TARGET);
    }

    /// The sale math against the vector src/flash/deleverage.test.ts computes with the TypeScript mirror of ExitMath (the two must agree).
    function test_saleMath_goldenVector_matchesTheTypeScriptMirror() public {
        _setHbarPrice(HBAR_CRASH);
        SaleHarness h = new SaleHarness(owner, operator);
        vm.startPrank(owner);
        h.setFeed(address(whbar), address(hbarFeed), 3600);
        h.setFeed(address(usdc), address(usdcFeed), 3600);
        vm.stopPrank();
        (uint256 sold, uint256 minOut) = h.sale(_route(320e6, TARGET, 100), 320_288_000);
        assertEq(sold, 404_404_041_250);
        assertEq(minOut, 320_288_001);
    }

    // ---------------------------------------------------------------------------------------------
    // Who may deleverage
    // ---------------------------------------------------------------------------------------------

    function test_moduleOfTakeA_cannotDeleverageTakeB() public {
        DeleverageRuleModule a = _world();
        // Take B: its own committed route and its own module (a different composition, so a different address).
        vm.prank(operator);
        vault.openTake(TAKE2, _exitRoutes());
        _commit(TAKE2, _route(320e6, TARGET, 100));
        DeleverageRuleModule b = _register(TAKE2, _one(_hf(address(pool), 1.1e18)));
        _setHbarPrice(HBAR_CRASH);
        (bool triggered,) = a.check();
        assertTrue(triggered);

        vm.prank(address(a));
        vm.expectRevert(TakeVault.NotAuthorized.selector);
        vault.deleverage(TAKE2, RuleReasons.DELEVERAGE);
        vm.prank(address(b));
        vm.expectRevert(TakeVault.NotAuthorized.selector);
        vault.deleverage(TAKE, RuleReasons.DELEVERAGE);
        assertEq(_debtOf(address(vault)), 560e6, "nothing happened");
    }

    function test_moduleCannotDeleverage_whileItsRuleHolds() public {
        DeleverageRuleModule m = _world();
        vm.prank(address(m));
        vm.expectRevert(TakeVault.RuleNotTriggered.selector);
        vault.deleverage(TAKE, RuleReasons.DELEVERAGE);
    }

    function test_nonHealthModule_cannotDeleverage_butItsTriggerExitsInFull() public {
        _openPosition(TAKE);
        _commit(TAKE, _route(320e6, TARGET, 100));
        _approveVariant();
        // A price rule inside the deleverage-capable variant: it can fire, but its reason is PRICE, not HEALTH.
        DeleverageRuleModule m = _register(TAKE, _one(_price(address(hbarFeed), Op.Lt, 9_000_000, 3600)));
        _setHbarPrice(HBAR_CRASH);
        (bool triggered, uint8 reason) = m.check();
        assertTrue(triggered);
        assertEq(reason, RuleReasons.PRICE);

        vm.prank(address(m));
        vm.expectRevert(abi.encodeWithSelector(TakeVault.NotHealthTrigger.selector, RuleReasons.PRICE));
        vault.deleverage(TAKE, RuleReasons.DELEVERAGE);

        // Its poke takes the other branch: the committed full exit.
        m.poke();
        assertEq(uint8(_status(TAKE)), uint8(TakeVault.TakeStatus.Exited));
        assertEq(_debtOf(address(vault)), 560e6, "no flash deleverage ran");
    }

    function test_plainRuleModule_cannotDeleverage_evenWhenItsHealthRuleFires() public {
        _openPosition(TAKE);
        _commit(TAKE, _route(320e6, TARGET, 100));
        RuleModuleFactory plain = new RuleModuleFactory();
        bytes32 codehash = plain.moduleCodehash();
        vm.prank(owner);
        vault.approveRuleTemplate(codehash, true); // registration approved, deleverage NOT
        RuleModule m = RuleModule(payable(plain.create(address(vault), TAKE, _healthNodes(), INTERVAL)));
        vm.prank(operator);
        vault.registerRule(TAKE, address(m));
        _setHbarPrice(HBAR_CRASH);

        vm.prank(address(m));
        vm.expectRevert(abi.encodeWithSelector(TakeVault.DeleverageTemplateNotApproved.selector, codehash));
        vault.deleverage(TAKE, RuleReasons.DELEVERAGE);
    }

    function test_revokedDeleverageTemplate_stopsTheModule() public {
        DeleverageRuleModule m = _world();
        _setHbarPrice(HBAR_CRASH);
        bytes32 codehash = factory.moduleCodehash();
        vm.prank(owner);
        vault.approveDeleverageTemplate(codehash, false);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.DeleverageTemplateNotApproved.selector, codehash));
        m.poke();
    }

    function test_register_requiresACommittedRoute_forADeleverageTemplate() public {
        _openPosition(TAKE);
        _approveVariant();
        DeleverageRuleModule m = DeleverageRuleModule(payable(factory.create(address(vault), TAKE, _healthNodes(), INTERVAL)));
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.NoDeleverageRoute.selector, TAKE));
        vault.registerRule(TAKE, address(m));
        _commit(TAKE, _route(320e6, TARGET, 100));
        vm.prank(operator);
        vault.registerRule(TAKE, address(m));
    }

    function test_deleverage_withoutARoute_reverts() public {
        _openPosition(TAKE);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.NoDeleverageRoute.selector, TAKE));
        vault.deleverage(TAKE, 2);
    }

    function test_deleverage_closedTake_reverts() public {
        _world();
        vm.prank(owner);
        vault.exit(TAKE, 2);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.TakeNotOpen.selector, TAKE));
        vault.deleverage(TAKE, 2);
    }

    function test_runDeleverage_isSelfOnly() public {
        _world();
        vm.prank(owner);
        vm.expectRevert(TakeVault.NotSelf.selector);
        vault.runDeleverage(TAKE);
    }

    // ---------------------------------------------------------------------------------------------
    // Failure: the committed full exit takes over
    // ---------------------------------------------------------------------------------------------

    function test_swapBelowMinOut_fallsBackToTheFullExit() public {
        DeleverageRuleModule m = _world();
        _setHbarPrice(HBAR_CRASH);
        router.setImpactBps(2_500); // thin liquidity: the sale cannot reach the oracle-derived minOut

        vm.expectEmit(true, false, false, false, address(vault));
        emit TakeVault.DeleverageFailed(TAKE, bytes4(0));
        vm.expectEmit(true, true, false, true, address(vault));
        emit TakeVault.TakeExited(TAKE, RuleReasons.DELEVERAGE, address(m), true);
        m.poke();

        assertEq(uint8(_status(TAKE)), uint8(TakeVault.TakeStatus.Exited));
        assertEq(MockERC20(aWhbar).balanceOf(address(vault)), 0, "collateral withdrawn by the committed exit route");
        assertEq(whbar.balanceOf(address(vault)), 10_000e8);
        assertEq(MockERC20(aWhbar).allowance(address(vault), address(exec)), 0, "the failed attempt left no approval");
        _assertExecutorEmpty();
    }

    function test_capTooSmallForTheTarget_fallsBackToTheFullExit() public {
        DeleverageRuleModule m = _world(_route(100e6, TARGET, 100));
        _setHbarPrice(HBAR_CRASH);
        vm.expectEmit(true, false, false, false, address(vault));
        emit TakeVault.DeleverageFailed(TAKE, FlashExecutor.HealthFactorTooLow.selector);
        m.poke();
        assertEq(uint8(_status(TAKE)), uint8(TakeVault.TakeStatus.Exited));
        assertEq(_debtOf(address(vault)), 560e6, "the failed flash changed nothing");
    }

    function test_stalePrice_fallsBackToTheFullExit_whichAlsoFailsCleanly() public {
        DeleverageRuleModule m = _world();
        _setHbarPrice(HBAR_CRASH);
        vm.warp(T0 + 2 hours); // both vault feeds are older than their 1h staleness bound now
        vm.expectEmit(true, false, false, true, address(vault));
        emit TakeVault.DeleverageFailed(TAKE, TakeVault.PriceUnavailable.selector);
        m.poke();
        // The exit route cannot price its minOut either: it reports ExitRouteFailed and the take stays open, retryable.
        assertEq(uint8(_status(TAKE)), uint8(TakeVault.TakeStatus.Open));
        assertEq(_debtOf(address(vault)), 560e6);
    }

    function test_notEnoughGasForTheFallback_revertsTheWholeCall() public {
        DeleverageRuleModule m = _world();
        _setHbarPrice(HBAR_CRASH);
        // With far too little gas the flash call cannot finish and no gas remains for the fallback: the call reverts, nothing is exited.
        (bool ok,) = address(m).call{gas: 300_000}(abi.encodeCall(DeleverageRuleModule.poke, ()));
        assertFalse(ok);
        assertEq(uint8(_status(TAKE)), uint8(TakeVault.TakeStatus.Open));
        assertEq(_debtOf(address(vault)), 560e6);
        // And with enough gas the same poke works.
        m.poke();
        assertGe(_hfOf(address(vault)), TARGET);
    }

    // ---------------------------------------------------------------------------------------------
    // Configuration
    // ---------------------------------------------------------------------------------------------

    function test_setDeleverageRoute_isOperatorOnly_once_andValidated() public {
        _openPosition(TAKE);
        DeleverageRoute memory ok = _route(320e6, TARGET, 100);

        vm.prank(attacker);
        vm.expectRevert(TakeVault.NotOperator.selector);
        vault.setDeleverageRoute(TAKE, ok);
        vm.prank(owner);
        vm.expectRevert(TakeVault.NotOperator.selector);
        vault.setDeleverageRoute(TAKE, ok);

        DeleverageRoute memory bad = _route(320e6, TARGET, 100);
        bad.maxRepay = 0;
        _expectBad(bad);
        bad = _route(320e6, 0.99e18, 100);
        _expectBad(bad);
        bad = _route(320e6, TARGET, 10_000);
        _expectBad(bad);
        bad = _route(320e6, TARGET, 100);
        bad.collateralAsset = bad.debtAsset;
        _expectBad(bad);
        bad = _route(320e6, TARGET, 100);
        bad.debtAsset = address(0);
        _expectBad(bad);

        bad = _route(320e6, TARGET, 100);
        bad.collateralAsset = address(new MockERC20("X", "X", 8)); // no feed
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.BadFeed.selector, bad.collateralAsset));
        vault.setDeleverageRoute(TAKE, bad);

        vm.expectEmit(true, false, false, true, address(vault));
        emit TakeVault.DeleverageRouteSet(TAKE, address(usdc), address(whbar), 320e6, TARGET, 100, address(0));
        _commit(TAKE, ok);
        (bool set, DeleverageRoute memory stored) = vault.deleverageOf(TAKE);
        assertTrue(set);
        assertEq(stored.maxRepay, 320e6);
        assertEq(stored.targetHealthFactor, TARGET);

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.DeleverageRouteExists.selector, TAKE));
        vault.setDeleverageRoute(TAKE, ok);
    }

    function _expectBad(DeleverageRoute memory r) internal {
        vm.prank(operator);
        vm.expectRevert(TakeVault.BadDeleverageRoute.selector);
        vault.setDeleverageRoute(TAKE, r);
    }

    function test_setDeleverageRoute_needsAnOpenTake_anExecutor_andNoPause() public {
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.TakeNotOpen.selector, TAKE));
        vault.setDeleverageRoute(TAKE, _route(320e6, TARGET, 100));

        _openPosition(TAKE);
        vm.prank(owner);
        vault.setPaused(true);
        vm.prank(operator);
        vm.expectRevert(TakeVault.PausedError.selector);
        vault.setDeleverageRoute(TAKE, _route(320e6, TARGET, 100));
        vm.prank(owner);
        vault.setPaused(false);

        vm.prank(owner);
        vault.setFlashExecutor(address(0));
        vm.prank(operator);
        vm.expectRevert(TakeVault.NoFlashExecutor.selector);
        vault.setDeleverageRoute(TAKE, _route(320e6, TARGET, 100));
    }

    function test_setFlashExecutor_checksTheExecutorsVault_andIsOwnerOnly() public {
        FlashExecutor other = new FlashExecutor(
            ILendingPoolAddressesProvider(address(new MockProvider(address(pool)))), IUniswapV2Router02(address(router)), execOperator
        );
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.FlashExecutorMismatch.selector, address(other), address(0)));
        vault.setFlashExecutor(address(other));

        vm.prank(operator);
        vm.expectRevert(TakeVault.NotOwner.selector);
        vault.setFlashExecutor(address(exec));
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.NotAContract.selector, attacker));
        vault.setFlashExecutor(attacker);

        vm.prank(execOperator);
        other.setVault(address(vault));
        vm.prank(owner);
        vault.setFlashExecutor(address(other));
        assertEq(vault.flashExecutor(), address(other));
    }

    function test_approveDeleverageTemplate_isOwnerOnly() public {
        vm.prank(operator);
        vm.expectRevert(TakeVault.NotOwner.selector);
        vault.approveDeleverageTemplate(bytes32(uint256(1)), true);
        vm.prank(owner);
        vm.expectRevert(TakeVault.ZeroHash.selector);
        vault.approveDeleverageTemplate(bytes32(0), true);
    }

    function test_executorOnlyAnswersTheVaultItIsWiredTo() public {
        // Another vault the owner of the executor did not register cannot use it.
        TakeVault stranger = new TakeVault(owner, operator);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.FlashExecutorMismatch.selector, address(exec), address(vault)));
        stranger.setFlashExecutor(address(exec));
    }
}

/// @notice The variant module itself, on a spy vault: which vault function it calls for which rule, and that it keeps watching.
contract DeleverageRuleModuleTest is HssEtch, RuleNodes {
    uint256 internal constant T0 = 1_800_000_000;
    bytes32 internal constant TAKE = keccak256("take-1");

    DeleverageRuleModuleFactory internal factory;
    SpyVault internal spy;
    MockMarket internal market;
    MockFeed internal feed;

    function setUp() public {
        vm.warp(T0);
        factory = new DeleverageRuleModuleFactory();
        spy = new SpyVault();
        spy.setNav(1, 0, true, 0, true);
        market = new MockMarket();
        feed = new MockFeed(8, 10_000_000);
    }

    function _make(Node[] memory nodes) internal returns (DeleverageRuleModule m) {
        m = DeleverageRuleModule(payable(factory.create(address(spy), TAKE, nodes, INTERVAL)));
    }

    function test_healthRule_callsDeleverage_notExit() public {
        DeleverageRuleModule m = _make(_one(_hf(address(market), 1.2e18)));
        market.set(1000e18, 800e18, 1.0e18);
        m.poke();
        assertEq(spy.otherCalls(), 1);
        assertEq(spy.lastOtherSelector(), IVaultDeleverage.deleverage.selector);
        assertEq(spy.exitCalls(), 0, "never exit() for a health trigger");
    }

    function test_healthyRule_callsNothing() public {
        DeleverageRuleModule m = _make(_one(_hf(address(market), 1.2e18)));
        market.set(1000e18, 400e18, 2e18);
        m.poke();
        assertEq(spy.otherCalls(), 0);
        assertEq(spy.exitCalls(), 0);
    }

    function test_otherRules_stillExit() public {
        DeleverageRuleModule p = _make(_one(_price(address(feed), Op.Lt, 20_000_000, 3600)));
        p.poke();
        assertEq(spy.exitCalls(), 1);
        assertEq(spy.lastReason(), RuleReasons.PRICE);
        assertEq(spy.otherCalls(), 0, "a price trigger cannot reach deleverage");

        DeleverageRuleModule t = _make(_one(_time(T0)));
        t.poke();
        assertEq(spy.exitCalls(), 2);
        assertEq(spy.lastReason(), RuleReasons.TIME);
        assertEq(spy.otherCalls(), 0);
    }

    function test_anyOf_healthAndPrice_usesTheFirstChildsReason() public {
        Node[] memory nodes = new Node[](3);
        nodes[0] = _comb(Kind.AnyOf, 6); // children 1 and 2
        nodes[1] = _price(address(feed), Op.Lt, 20_000_000, 3600);
        nodes[2] = _hf(address(market), 1.2e18);
        DeleverageRuleModule m = _make(nodes);
        market.set(1000e18, 800e18, 1.0e18);
        m.poke();
        assertEq(spy.exitCalls(), 1, "price is the first child that fires: full exit");
        assertEq(spy.otherCalls(), 0);
    }

    function test_afterADeleverage_theModuleReArms_aPlainRuleModuleDoesNot() public {
        _etchHss();
        DeleverageRuleModule m = _make(_one(_hf(address(market), 1.2e18)));
        vm.deal(address(m), 10 ether);
        market.set(1000e18, 800e18, 1.0e18);
        m.poke();
        assertEq(m.scheduleCount(), 1, "the take is still open after a deleverage: keep watching");

        RuleModuleFactory plainFactory = new RuleModuleFactory();
        RuleModule plain = RuleModule(payable(plainFactory.create(address(spy), TAKE, _one(_hf(address(market), 1.2e18)), INTERVAL)));
        vm.deal(address(plain), 10 ether);
        plain.poke();
        assertEq(plain.scheduleCount(), 0, "a triggered plain module exits and stops");
    }

    function test_exitedTake_isNotReArmed() public {
        _etchHss();
        DeleverageRuleModule m = _make(_one(_hf(address(market), 1.2e18)));
        vm.deal(address(m), 10 ether);
        market.set(1000e18, 800e18, 1.0e18);
        spy.setNav(2, 0, true, 0, true);
        m.poke();
        assertEq(m.scheduleCount(), 0);
    }

    function test_differentCodeHashThanThePlainModule() public {
        RuleModuleFactory plainFactory = new RuleModuleFactory();
        assertTrue(plainFactory.moduleCodehash() != factory.moduleCodehash());
    }

    function test_factory_intervalIsPartOfTheIdentity_notTheCode() public {
        Node[] memory nodes = _one(_hf(address(market), 1.2e18));
        bytes32 h = factory.paramsHashOf(address(spy), TAKE, nodes, 3600);
        assertEq(h, keccak256(abi.encode(address(spy), TAKE, nodes, uint32(3600))));
        assertTrue(h != factory.paramsHashOf(address(spy), TAKE, nodes, 900));
        address predicted = factory.predict(address(spy), TAKE, nodes, 3600);
        vm.expectEmit(true, true, true, true);
        emit DeleverageRuleModuleFactory.ModuleCreated(TAKE, address(spy), predicted, h, 3600);
        DeleverageRuleModule a = DeleverageRuleModule(payable(factory.create(address(spy), TAKE, nodes, 3600)));
        DeleverageRuleModule b = _make(nodes);
        assertEq(address(a), predicted);
        assertTrue(address(a) != address(b));
        assertEq(address(a).codehash, factory.moduleCodehash());
        assertEq(address(b).codehash, factory.moduleCodehash());
        assertEq(a.pokeInterval(), 3600);
        assertEq(a.paramsHash(), h);
    }

    function test_factory_rejectsIntervalOutOfBounds() public {
        Node[] memory nodes = _one(_hf(address(market), 1.2e18));
        vm.expectRevert(abi.encodeWithSelector(RuleModule.BadPokeInterval.selector, uint256(299)));
        factory.create(address(spy), TAKE, nodes, 299);
        vm.expectRevert(abi.encodeWithSelector(RuleModule.BadPokeInterval.selector, uint256(2_592_001)));
        factory.create(address(spy), TAKE, nodes, 2_592_001);
    }

    function test_rearm_usesTheModulesInterval() public {
        _etchHss();
        DeleverageRuleModule m = DeleverageRuleModule(payable(factory.create(address(spy), TAKE, _one(_hf(address(market), 1.2e18)), 6 hours)));
        vm.deal(address(m), 10 ether);
        market.set(1000e18, 400e18, 2e18); // healthy
        m.poke();
        assertEq(m.scheduleCount(), 1);
        assertEq(m.nextPokeAt(), T0 + 6 hours);
    }
}

/// @notice The sizing arithmetic the vault relies on, for every input in range.
contract DeleverageMathTest is Test {
    function testFuzz_fairIn_isAnUpperInverseOfFairOut(
        uint64 amountOut,
        uint40 priceOut,
        uint40 priceIn,
        uint8 feedOut,
        uint8 tokOut,
        uint8 feedIn,
        uint8 tokIn
    ) public pure {
        priceOut = uint40(bound(priceOut, 1, type(uint40).max));
        priceIn = uint40(bound(priceIn, 1, type(uint40).max));
        feedOut = uint8(bound(feedOut, 0, 18));
        feedIn = uint8(bound(feedIn, 0, 18));
        tokOut = uint8(bound(tokOut, 0, 18));
        tokIn = uint8(bound(tokIn, 0, 18));
        uint256 x = ExitMath.fairIn(amountOut, priceOut, feedOut, tokOut, priceIn, feedIn, tokIn);
        // selling x of token-in is worth at least amountOut of token-out
        assertGe(ExitMath.fairOut(x, priceIn, feedIn, tokIn, priceOut, feedOut, tokOut), amountOut);
    }

    function testFuzz_grossUp_survivesTheSlippageFloor(uint128 amount, uint16 slippageBps) public pure {
        slippageBps = uint16(bound(slippageBps, 0, 9_999));
        uint256 g = ExitMath.grossUp(amount, slippageBps);
        assertGe(g, amount);
        assertGe(ExitMath.minOut(g, slippageBps), amount);
    }

    function test_grossUp_rejectsFullSlippage() public {
        vm.expectRevert(abi.encodeWithSelector(ExitMath.SlippageTooHigh.selector, 10_000));
        this.callGrossUp(1, 10_000);
    }

    function callGrossUp(uint256 a, uint256 s) external pure returns (uint256) {
        return ExitMath.grossUp(a, s);
    }
}

/// @notice FlashExecutor, vault caller (S7): the vault is the position owner, outputs return to it, the operator's checks are unchanged.
contract FlashExecutorVaultCallerTest is FlashFixture {
    address internal vaultAcct = makeAddr("vaultAcct");

    function setUp() public override {
        super.setUp();
        vm.prank(operator);
        exec.setVault(vaultAcct);
    }

    function _openForVault() internal {
        whbar.mint(vaultAcct, 100e8);
        vm.startPrank(vaultAcct);
        whbar.approve(address(exec), type(uint256).max);
        pool.approveDelegation(address(usdc), address(exec), type(uint256).max);
        exec.leverageLoop(_leverageParams());
        vm.stopPrank();
    }

    function _deleverageParams() internal view returns (FlashExecutor.DeleverageParams memory) {
        return FlashExecutor.DeleverageParams({
            collateral: address(whbar),
            debt: address(usdc),
            amount: 9e6,
            collateralAmount: 91e8,
            route: _route(8.9e6),
            minHealthFactor: 1.2e18
        });
    }

    function test_vault_canRunTheStrategies_onItsOwnPosition() public {
        _openForVault();
        assertGt(_hf(vaultAcct), 1e18);
        assertEq(_hf(operator), type(uint256).max, "the operator account holds nothing");
        (, uint256 debtBefore,,,,) = pool.getUserAccountData(vaultAcct);
        uint256 hfBefore = _hf(vaultAcct);

        vm.prank(vaultAcct);
        MockERC20(aWhbar).approve(address(exec), 91e8);
        vm.expectEmit(true, true, true, true, address(exec));
        emit FlashExecutor.FlashExecuted(FlashExecutor.Strategy.Deleverage, vaultAcct, address(usdc), 9e6, 8100);
        vm.prank(vaultAcct);
        exec.deleverage(_deleverageParams());

        (, uint256 debtAfter,,,,) = pool.getUserAccountData(vaultAcct);
        assertLt(debtAfter, debtBefore);
        assertGt(_hf(vaultAcct), hfBefore);
        _assertExecutorEmpty();
        assertEq(usdc.balanceOf(operator), 0, "nothing swept to the operator");
        assertEq(whbar.balanceOf(operator), 0);
    }

    function test_vault_keepsEveryCheck() public {
        _openForVault();
        vm.prank(vaultAcct);
        MockERC20(aWhbar).approve(address(exec), 91e8);
        FlashExecutor.DeleverageParams memory p = _deleverageParams();
        p.route = _route(0);
        vm.prank(vaultAcct);
        vm.expectRevert(FlashExecutor.ZeroMinOut.selector);
        exec.deleverage(p);

        p = _deleverageParams();
        p.minHealthFactor = 0.9e18;
        vm.prank(vaultAcct);
        vm.expectRevert(abi.encodeWithSelector(FlashExecutor.HealthFactorParam.selector, 0.9e18));
        exec.deleverage(p);

        p = _deleverageParams();
        p.route = _route(1000e6); // far above what the swap pays
        vm.prank(vaultAcct);
        vm.expectRevert(bytes("INSUFFICIENT_OUTPUT_AMOUNT"));
        exec.deleverage(p);
    }

    function test_onlyOperatorAndTheRegisteredVault_canCall() public {
        FlashExecutor.DeleverageParams memory p = _deleverageParams();
        vm.prank(stranger);
        vm.expectRevert(FlashExecutor.NotOperator.selector);
        exec.deleverage(p);
        vm.prank(address(0));
        vm.expectRevert(FlashExecutor.NotOperator.selector);
        exec.deleverage(p);

        // Unset the vault: its old address loses access, address(0) never gains it.
        vm.prank(operator);
        exec.setVault(address(0));
        vm.prank(vaultAcct);
        vm.expectRevert(FlashExecutor.NotOperator.selector);
        exec.deleverage(p);
        vm.prank(address(0));
        vm.expectRevert(FlashExecutor.NotOperator.selector);
        exec.deleverage(p);
    }

    function test_vault_hasNoAdministrativePower() public {
        vm.startPrank(vaultAcct);
        vm.expectRevert(FlashExecutor.NotOperator.selector);
        exec.setVault(vaultAcct);
        vm.expectRevert(FlashExecutor.NotOperator.selector);
        exec.setOperator(vaultAcct);
        vm.expectRevert(FlashExecutor.NotOperator.selector);
        exec.sweep(address(usdc));
        vm.expectRevert(FlashExecutor.NotOperator.selector);
        exec.setup();
        vm.expectRevert(FlashExecutor.NotOperator.selector);
        exec.associate(address(usdc));
        vm.stopPrank();
    }

    function test_operator_stillWorks_andOwnsItsOwnPosition() public {
        _openLeveragedPosition();
        assertGt(_hf(operator), 1e18);
        assertEq(_hf(vaultAcct), type(uint256).max);
    }
}
