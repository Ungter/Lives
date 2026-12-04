// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {FlashExecutor} from "../src/FlashExecutor.sol";
import {FlashMath} from "../src/libraries/FlashMath.sol";
import {SafeToken} from "../src/libraries/SafeToken.sol";
import {ILendingPool} from "../src/interfaces/ILendingPool.sol";
import {ILendingPoolAddressesProvider} from "../src/interfaces/ILendingPoolAddressesProvider.sol";
import {IUniswapV2Router02} from "../src/interfaces/IUniswapV2Router02.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockHts} from "./mocks/MockHts.sol";
import {MockLendingPool} from "./mocks/MockLendingPool.sol";
import {MockOracle} from "./mocks/MockOracle.sol";
import {MockRouter} from "./mocks/MockRouter.sol";

contract MockProvider {
    address public pool;

    constructor(address pool_) {
        pool = pool_;
    }

    function getLendingPool() external view returns (address) {
        return pool;
    }
}

/// @notice Shared fixture: USDC (6 dp, $1), WHBAR (8 dp, $0.10), SAUCE (6 dp, $0.05); 9 bps flash premium; 30 bps router impact.
abstract contract FlashFixture is Test {
    address internal constant HTS = address(0x167);

    address internal operator = makeAddr("operator");
    address internal borrower = makeAddr("borrower");
    address internal lp = makeAddr("lp");
    address internal stranger = makeAddr("stranger");

    MockERC20 internal usdc;
    MockERC20 internal whbar;
    MockERC20 internal sauce;
    MockOracle internal oracle;
    MockLendingPool internal pool;
    MockRouter internal router;
    FlashExecutor internal exec;
    address internal aUsdc;
    address internal aWhbar;
    address internal aSauce;

    function setUp() public virtual {
        vm.etch(HTS, address(new MockHts()).code);

        usdc = new MockERC20("USD Coin", "USDC", 6);
        whbar = new MockERC20("Wrapped HBAR", "WHBAR", 8);
        sauce = new MockERC20("SAUCE", "SAUCE", 6);

        oracle = new MockOracle();
        oracle.setPrice(address(usdc), 1e18);
        oracle.setPrice(address(whbar), 0.1e18);
        oracle.setPrice(address(sauce), 0.05e18);

        pool = new MockLendingPool(oracle);
        aUsdc = pool.addReserve(address(usdc), 7500, 7800, 10450);
        aWhbar = pool.addReserve(address(whbar), 6500, 7500, 10500);
        aSauce = pool.addReserve(address(sauce), 5000, 7000, 11000);

        router = new MockRouter();
        router.setImpactBps(30);
        router.setRate(address(usdc), address(whbar), 1000, 1); // 1 USDC = 10 WHBAR
        router.setRate(address(whbar), address(usdc), 1, 1000);
        router.setRate(address(whbar), address(sauce), 1, 50); // 1 WHBAR = 2 SAUCE
        router.setRate(address(sauce), address(whbar), 50, 1);

        exec = _deploy();

        // Pool liquidity from an LP.
        _deposit(lp, usdc, 10_000e6);
        _deposit(lp, whbar, 10_000e8);
        _deposit(lp, sauce, 100_000e6);
    }

    function _deploy() internal virtual returns (FlashExecutor) {
        return new FlashExecutor(
            ILendingPoolAddressesProvider(address(new MockProvider(address(pool)))), IUniswapV2Router02(address(router)), operator
        );
    }

    function _deposit(address who, MockERC20 token, uint256 amount) internal {
        token.mint(who, amount);
        vm.startPrank(who);
        token.approve(address(pool), amount);
        pool.deposit(address(token), amount, who, 0);
        vm.stopPrank();
    }

    function _route(uint256 minOut) internal pure returns (FlashExecutor.SwapRoute memory) {
        return FlashExecutor.SwapRoute({via: address(0), minOut: minOut});
    }

    function _leverageParams() internal view returns (FlashExecutor.LeverageParams memory p) {
        p = FlashExecutor.LeverageParams({
            collateral: address(whbar),
            debt: address(usdc),
            amount: 18e6,
            seed: 100e8,
            route: _route(17.9e9),
            minHealthFactor: 1.1e18,
            maxLeverageBps: 30_000
        });
    }

    /// @dev Operator funds the seed and delegates borrowing to the executor.
    function _prepareLeverage() internal {
        whbar.mint(operator, 100e8);
        vm.startPrank(operator);
        whbar.approve(address(exec), type(uint256).max);
        pool.approveDelegation(address(usdc), address(exec), type(uint256).max);
        vm.stopPrank();
    }

    function _openLeveragedPosition() internal {
        _prepareLeverage();
        FlashExecutor.LeverageParams memory p = _leverageParams();
        vm.prank(operator);
        exec.leverageLoop(p);
    }

    function _assertExecutorEmpty() internal view {
        assertEq(usdc.balanceOf(address(exec)), 0, "usdc stranded");
        assertEq(whbar.balanceOf(address(exec)), 0, "whbar stranded");
        assertEq(sauce.balanceOf(address(exec)), 0, "sauce stranded");
        assertEq(MockERC20(aUsdc).balanceOf(address(exec)), 0, "aUsdc stranded");
        assertEq(MockERC20(aWhbar).balanceOf(address(exec)), 0, "aWhbar stranded");
        assertEq(MockERC20(aSauce).balanceOf(address(exec)), 0, "aSauce stranded");
    }

    function _hf(address user) internal view returns (uint256 hf) {
        (,,,,, hf) = pool.getUserAccountData(user);
    }
}

contract FlashExecutorTest is FlashFixture {
    // ---------------------------------------------------------------------------------------------
    // Access control and callback guards
    // ---------------------------------------------------------------------------------------------

    function test_constructor_state() public view {
        assertEq(address(exec.LENDING_POOL()), address(pool));
        assertEq(address(exec.ROUTER()), address(router));
        assertEq(exec.operator(), operator);
        assertEq(exec.vault(), address(0));
    }

    function test_constructor_rejects_zero() public {
        MockProvider provider = new MockProvider(address(pool));
        vm.expectRevert(FlashExecutor.ZeroAddress.selector);
        new FlashExecutor(ILendingPoolAddressesProvider(address(provider)), IUniswapV2Router02(address(router)), address(0));
        vm.expectRevert(FlashExecutor.ZeroAddress.selector);
        new FlashExecutor(ILendingPoolAddressesProvider(address(provider)), IUniswapV2Router02(address(0)), operator);
    }

    function test_entryPoints_operatorOnly() public {
        FlashExecutor.LeverageParams memory lp_ = _leverageParams();
        FlashExecutor.DeleverageParams memory dp;
        FlashExecutor.CollateralSwapParams memory cp;
        FlashExecutor.LiquidationParams memory xp;
        vm.startPrank(stranger);
        vm.expectRevert(FlashExecutor.NotOperator.selector);
        exec.leverageLoop(lp_);
        vm.expectRevert(FlashExecutor.NotOperator.selector);
        exec.deleverage(dp);
        vm.expectRevert(FlashExecutor.NotOperator.selector);
        exec.collateralSwap(cp);
        vm.expectRevert(FlashExecutor.NotOperator.selector);
        exec.liquidate(xp);
        vm.expectRevert(FlashExecutor.NotOperator.selector);
        exec.setup();
        vm.expectRevert(FlashExecutor.NotOperator.selector);
        exec.associate(address(usdc));
        vm.expectRevert(FlashExecutor.NotOperator.selector);
        exec.sweep(address(usdc));
        vm.expectRevert(FlashExecutor.NotOperator.selector);
        exec.setVault(stranger);
        vm.expectRevert(FlashExecutor.NotOperator.selector);
        exec.setOperator(stranger);
        vm.stopPrank();
    }

    function test_executeOperation_rejects_nonPool() public {
        (address[] memory a, uint256[] memory m, uint256[] memory p) = _single(address(usdc), 1e6, 900);
        vm.prank(stranger);
        vm.expectRevert(FlashExecutor.NotPool.selector);
        exec.executeOperation(a, m, p, address(exec), "");
        vm.prank(operator);
        vm.expectRevert(FlashExecutor.NotPool.selector);
        exec.executeOperation(a, m, p, address(exec), "");
    }

    function test_executeOperation_rejects_wrongInitiator() public {
        (address[] memory a, uint256[] memory m, uint256[] memory p) = _single(address(usdc), 1e6, 900);
        vm.startPrank(address(pool));
        vm.expectRevert(FlashExecutor.BadInitiator.selector);
        exec.executeOperation(a, m, p, stranger, "");
        vm.expectRevert(FlashExecutor.BadInitiator.selector);
        exec.executeOperation(a, m, p, operator, "");
        vm.stopPrank();
    }

    function test_executeOperation_rejects_whenIdle() public {
        (address[] memory a, uint256[] memory m, uint256[] memory p) = _single(address(usdc), 1e6, 900);
        vm.prank(address(pool));
        vm.expectRevert(FlashExecutor.NotActive.selector);
        exec.executeOperation(a, m, p, address(exec), "");
    }

    function test_foreignFlashLoan_rejected() public {
        // Anyone can ask the pool to flash-loan to the executor, but the pool reports the caller as initiator.
        (address[] memory a, uint256[] memory m,) = _single(address(usdc), 1e6, 0);
        uint256[] memory modes = new uint256[](1);
        vm.prank(stranger);
        vm.expectRevert(FlashExecutor.BadInitiator.selector);
        pool.flashLoan(address(exec), a, m, modes, stranger, "", 0);
    }

    function test_setOperator_and_vault() public {
        vm.startPrank(operator);
        exec.setVault(address(0xBEEF));
        assertEq(exec.vault(), address(0xBEEF));
        vm.expectRevert(FlashExecutor.ZeroAddress.selector);
        exec.setOperator(address(0));
        exec.setOperator(stranger);
        vm.stopPrank();
        assertEq(exec.operator(), stranger);
        vm.prank(operator);
        vm.expectRevert(FlashExecutor.NotOperator.selector);
        exec.setVault(operator);
    }

    function test_sweep_recoversStrandedTokens() public {
        usdc.mint(address(exec), 5e6);
        vm.prank(operator);
        exec.sweep(address(usdc));
        assertEq(usdc.balanceOf(operator), 5e6);
        assertEq(usdc.balanceOf(address(exec)), 0);
    }

    // ---------------------------------------------------------------------------------------------
    // HTS association
    // ---------------------------------------------------------------------------------------------

    function test_setup_associatesEveryReserve() public {
        vm.prank(operator);
        exec.setup();
        MockHts hts = MockHts(HTS);
        assertTrue(hts.associated(address(exec), address(usdc)));
        assertTrue(hts.associated(address(exec), address(whbar)));
        assertTrue(hts.associated(address(exec), address(sauce)));
        assertEq(hts.calls(), 3);
        // Second run: TOKEN_ALREADY_ASSOCIATED is accepted.
        vm.prank(operator);
        exec.setup();
        assertEq(hts.calls(), 6);
    }

    function test_setup_revertsOnFailureCode() public {
        address[] memory list = new address[](2);
        list[0] = address(usdc);
        list[1] = address(0xBAD);
        vm.mockCall(address(pool), abi.encodeCall(ILendingPool.getReservesList, ()), abi.encode(list));
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(FlashExecutor.AssociationFailed.selector, address(0xBAD), int64(167)));
        exec.setup();
    }

    function test_setup_boundsReserveCount() public {
        address[] memory list = new address[](33);
        for (uint256 i = 0; i < 33; i++) {
            list[i] = address(uint160(0x1000 + i));
        }
        vm.mockCall(address(pool), abi.encodeCall(ILendingPool.getReservesList, ()), abi.encode(list));
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(FlashExecutor.TooManyReserves.selector, 33));
        exec.setup();
    }

    function test_associate_single() public {
        vm.prank(operator);
        exec.associate(address(sauce));
        assertTrue(MockHts(HTS).associated(address(exec), address(sauce)));
        vm.prank(operator);
        vm.expectRevert(FlashExecutor.ZeroAddress.selector);
        exec.associate(address(0));
    }

    // ---------------------------------------------------------------------------------------------
    // Leverage loop
    // ---------------------------------------------------------------------------------------------

    function test_leverageLoop_success() public {
        uint256 poolUsdcBefore = usdc.balanceOf(address(pool));
        _openLeveragedPosition();

        (uint256 collateral, uint256 debt,,,, uint256 hf) = pool.getUserAccountData(operator);
        assertGe(hf, 1.1e18, "hf");
        assertLe(FlashMath.leverageBps(collateral, debt), 30_000, "leverage");
        assertGt(MockERC20(aWhbar).balanceOf(operator), 100e8, "collateral grew");
        // Debt = flash amount + premium (9 bps of 18 USDC = 16,200).
        assertEq(pool.debtOf(address(usdc), operator), 18e6 + 16_200);
        // The flash loan came back with premium; net the pool lent out the 18 USDC that was swapped, now booked as the operator's debt.
        assertEq(usdc.balanceOf(address(pool)), poolUsdcBefore - 18e6, "pool usdc");
        assertGe(pool.debtOf(address(usdc), operator), 18e6 + FlashMath.premiumCeil(18e6, 9) - 1, "debt covers the premium");
        _assertExecutorEmpty();
    }

    function test_leverageLoop_emitsEvent() public {
        _prepareLeverage();
        FlashExecutor.LeverageParams memory p = _leverageParams();
        vm.expectEmit(true, true, true, true, address(exec));
        emit FlashExecutor.FlashExecuted(FlashExecutor.Strategy.LeverageLoop, operator, address(usdc), 18e6, 16_200);
        vm.prank(operator);
        exec.leverageLoop(p);
    }

    function test_leverageLoop_noSeed() public {
        vm.prank(operator);
        pool.approveDelegation(address(usdc), address(exec), type(uint256).max);
        // Without seed collateral the position has nothing to borrow against: borrow reverts at the pool.
        FlashExecutor.LeverageParams memory p = _leverageParams();
        p.seed = 0;
        vm.prank(operator);
        // 17.946 WHBAR-USD ($1.79 * 65%) cannot cover an $18 debt.
        vm.expectRevert(bytes("COLLATERAL_CANNOT_COVER"));
        exec.leverageLoop(p);
    }

    function test_leverageLoop_reverts_hfBelowTarget() public {
        _prepareLeverage();
        FlashExecutor.LeverageParams memory p = _leverageParams();
        p.minHealthFactor = 1.3e18;
        vm.prank(operator);
        vm.expectPartialRevert(FlashExecutor.HealthFactorTooLow.selector);
        exec.leverageLoop(p);
        // The whole transaction rolled back.
        assertEq(MockERC20(aWhbar).balanceOf(operator), 0);
        assertEq(whbar.balanceOf(operator), 100e8);
    }

    function test_leverageLoop_reverts_leverageAboveMax() public {
        _prepareLeverage();
        FlashExecutor.LeverageParams memory p = _leverageParams();
        p.maxLeverageBps = 25_000;
        vm.prank(operator);
        vm.expectPartialRevert(FlashExecutor.LeverageTooHigh.selector);
        exec.leverageLoop(p);
    }

    function test_leverageLoop_reverts_minOutNotMet_whenRouterIgnoresIt() public {
        _prepareLeverage();
        router.setEnforceMin(false);
        FlashExecutor.LeverageParams memory p = _leverageParams();
        p.route.minOut = 18e9; // out is 17.946e9
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(FlashExecutor.MinOutNotMet.selector, uint256(17_946_000_000), uint256(18e9)));
        exec.leverageLoop(p);
    }

    function test_leverageLoop_reverts_routerEnforcesMinOut() public {
        _prepareLeverage();
        FlashExecutor.LeverageParams memory p = _leverageParams();
        p.route.minOut = 18e9;
        vm.prank(operator);
        vm.expectRevert(bytes("INSUFFICIENT_OUTPUT_AMOUNT"));
        exec.leverageLoop(p);
    }

    function test_leverageLoop_reverts_zeroMinOut() public {
        _prepareLeverage();
        FlashExecutor.LeverageParams memory p = _leverageParams();
        p.route.minOut = 0;
        vm.prank(operator);
        vm.expectRevert(FlashExecutor.ZeroMinOut.selector);
        exec.leverageLoop(p);
    }

    function test_leverageLoop_reverts_badParams() public {
        _prepareLeverage();
        FlashExecutor.LeverageParams memory p = _leverageParams();
        p.minHealthFactor = 0.99e18;
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(FlashExecutor.HealthFactorParam.selector, 0.99e18));
        exec.leverageLoop(p);

        p = _leverageParams();
        p.collateral = p.debt;
        vm.prank(operator);
        vm.expectRevert(FlashExecutor.SameToken.selector);
        exec.leverageLoop(p);

        p = _leverageParams();
        p.amount = 0;
        vm.prank(operator);
        vm.expectRevert(FlashExecutor.ZeroAmount.selector);
        exec.leverageLoop(p);
    }

    function test_leverageLoop_reverts_withoutDelegation() public {
        whbar.mint(operator, 100e8);
        vm.prank(operator);
        whbar.approve(address(exec), type(uint256).max);
        FlashExecutor.LeverageParams memory p = _leverageParams();
        vm.prank(operator);
        vm.expectRevert(bytes("DELEGATION"));
        exec.leverageLoop(p);
    }

    function test_leverageLoop_reverts_poolHasNoLiquidity() public {
        _prepareLeverage();
        FlashExecutor.LeverageParams memory p = _leverageParams();
        p.amount = 1_000_000e6; // pool only has 10,000 USDC
        vm.prank(operator);
        vm.expectRevert();
        exec.leverageLoop(p);
    }

    function test_leverageLoop_viaHop() public {
        // Route USDC -> SAUCE -> WHBAR instead of direct.
        router.setRate(address(usdc), address(sauce), 20, 1); // 1 USDC = 20 SAUCE
        router.setRate(address(sauce), address(whbar), 50, 1); // 1 SAUCE = 0.5 WHBAR
        _prepareLeverage();
        FlashExecutor.LeverageParams memory p = _leverageParams();
        p.route = FlashExecutor.SwapRoute({via: address(sauce), minOut: 17.8e9});
        vm.prank(operator);
        exec.leverageLoop(p);
        _assertExecutorEmpty();
        assertGe(_hf(operator), 1.1e18);
    }

    // ---------------------------------------------------------------------------------------------
    // Deleverage
    // ---------------------------------------------------------------------------------------------

    function _deleverageParams() internal view returns (FlashExecutor.DeleverageParams memory) {
        return FlashExecutor.DeleverageParams({
            collateral: address(whbar),
            debt: address(usdc),
            amount: 18.2e6,
            collateralAmount: type(uint256).max,
            route: _route(27e6),
            minHealthFactor: 1.1e18
        });
    }

    function _approveATokens() internal {
        vm.prank(operator);
        MockERC20(aWhbar).approve(address(exec), type(uint256).max);
    }

    function test_deleverage_closesDebt() public {
        _openLeveragedPosition();
        _approveATokens();
        uint256 operatorUsdcBefore = usdc.balanceOf(operator);

        FlashExecutor.DeleverageParams memory p = _deleverageParams();
        p.minHealthFactor = 100e18; // irrelevant once the debt is closed
        vm.prank(operator);
        exec.deleverage(p);

        assertEq(pool.debtOf(address(usdc), operator), 0, "debt closed");
        assertEq(MockERC20(aWhbar).balanceOf(operator), 0, "collateral withdrawn");
        assertGt(usdc.balanceOf(operator), operatorUsdcBefore + 9e6, "operator keeps the surplus");
        _assertExecutorEmpty();
    }

    function test_deleverage_partial_hfAboveTarget() public {
        _openLeveragedPosition();
        _approveATokens();
        FlashExecutor.DeleverageParams memory p = _deleverageParams();
        p.amount = 9e6; // repay about half the debt
        p.collateralAmount = 100e8; // withdraw 100 WHBAR ($10)
        p.route = _route(9e6);
        p.minHealthFactor = 1.1e18;
        vm.prank(operator);
        exec.deleverage(p);
        assertGt(pool.debtOf(address(usdc), operator), 0);
        assertGe(_hf(operator), 1.1e18);
        _assertExecutorEmpty();
    }

    function test_deleverage_reverts_hfBelowTargetWhenDebtRemains() public {
        _openLeveragedPosition();
        _approveATokens();
        FlashExecutor.DeleverageParams memory p = _deleverageParams();
        p.amount = 9e6;
        p.collateralAmount = 100e8;
        p.route = _route(9e6);
        p.minHealthFactor = 5e18;
        vm.prank(operator);
        vm.expectPartialRevert(FlashExecutor.HealthFactorTooLow.selector);
        exec.deleverage(p);
    }

    function test_deleverage_reverts_minOut() public {
        _openLeveragedPosition();
        _approveATokens();
        router.setEnforceMin(false);
        FlashExecutor.DeleverageParams memory p = _deleverageParams();
        p.route = _route(40e6); // output is about 27.8e6
        vm.prank(operator);
        vm.expectPartialRevert(FlashExecutor.MinOutNotMet.selector);
        exec.deleverage(p);
    }

    function test_deleverage_reverts_repayShortfall() public {
        _openLeveragedPosition();
        _approveATokens();
        FlashExecutor.DeleverageParams memory p = _deleverageParams();
        p.collateralAmount = 1e8; // withdraws 1 WHBAR ($0.10): nowhere near enough to repay 18.2 USDC
        p.route = _route(1);
        p.minHealthFactor = 1e18;
        vm.prank(operator);
        // Withdrawing 1 WHBAR is fine for HF, but the leftover flash balance (18.2 - 18.0162 + 0.1) cannot cover owed.
        vm.expectPartialRevert(FlashExecutor.RepayShortfall.selector);
        exec.deleverage(p);
    }

    function test_deleverage_reverts_withoutATokenApproval() public {
        _openLeveragedPosition();
        FlashExecutor.DeleverageParams memory p = _deleverageParams();
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(SafeToken.TokenCallFailed.selector, aWhbar));
        exec.deleverage(p);
    }

    // ---------------------------------------------------------------------------------------------
    // Collateral swap
    // ---------------------------------------------------------------------------------------------

    function _openWhbarPositionWithDebt() internal {
        _deposit(operator, whbar, 100e8); // $10 of WHBAR
        vm.startPrank(operator);
        pool.borrow(address(usdc), 5e6, 2, 0, operator);
        MockERC20(aWhbar).approve(address(exec), type(uint256).max);
        vm.stopPrank();
    }

    function _swapParams() internal view returns (FlashExecutor.CollateralSwapParams memory) {
        return FlashExecutor.CollateralSwapParams({
            oldCollateral: address(whbar),
            newCollateral: address(sauce),
            amount: 180e6,
            oldAmount: 100e8,
            route: _route(190e6),
            minHealthFactor: 1.2e18
        });
    }

    function test_collateralSwap_success() public {
        _openWhbarPositionWithDebt();
        FlashExecutor.CollateralSwapParams memory p = _swapParams();
        vm.prank(operator);
        exec.collateralSwap(p);

        assertEq(MockERC20(aWhbar).balanceOf(operator), 0, "old collateral gone");
        assertEq(MockERC20(aSauce).balanceOf(operator), 180e6, "new collateral supplied");
        assertGe(_hf(operator), 1.2e18);
        // Swap surplus (about 19 SAUCE) goes to the operator.
        assertGt(sauce.balanceOf(operator), 15e6);
        _assertExecutorEmpty();
    }

    function test_collateralSwap_reverts_hfBelowTarget() public {
        _openWhbarPositionWithDebt();
        FlashExecutor.CollateralSwapParams memory p = _swapParams();
        p.minHealthFactor = 2e18;
        vm.prank(operator);
        vm.expectPartialRevert(FlashExecutor.HealthFactorTooLow.selector);
        exec.collateralSwap(p);
    }

    function test_collateralSwap_reverts_minOut() public {
        _openWhbarPositionWithDebt();
        router.setEnforceMin(false);
        FlashExecutor.CollateralSwapParams memory p = _swapParams();
        p.route = _route(250e6); // output is about 199e6
        vm.prank(operator);
        vm.expectPartialRevert(FlashExecutor.MinOutNotMet.selector);
        exec.collateralSwap(p);
    }

    function test_collateralSwap_reverts_repayShortfall() public {
        _openWhbarPositionWithDebt();
        FlashExecutor.CollateralSwapParams memory p = _swapParams();
        p.amount = 250e6; // flash 250 SAUCE but the old collateral only swaps to about 199
        p.route = _route(1);
        vm.prank(operator);
        vm.expectPartialRevert(FlashExecutor.RepayShortfall.selector);
        exec.collateralSwap(p);
    }

    function test_collateralSwap_reverts_sameToken() public {
        FlashExecutor.CollateralSwapParams memory p = _swapParams();
        p.newCollateral = p.oldCollateral;
        vm.prank(operator);
        vm.expectRevert(FlashExecutor.SameToken.selector);
        exec.collateralSwap(p);
    }

    // ---------------------------------------------------------------------------------------------
    // Liquidation
    // ---------------------------------------------------------------------------------------------

    function _openUnderwaterPosition() internal {
        // 200 WHBAR ($20) collateral with LTV 65% allows $13; borrow $12.
        _deposit(borrower, whbar, 200e8);
        vm.prank(borrower);
        pool.borrow(address(usdc), 12e6, 2, 0, borrower);
        assertGt(_hf(borrower), 1e18);
        // Price falls 40%: collateral $12 * 0.75 = $9 < $12 debt.
        oracle.setPrice(address(whbar), 0.06e18);
        router.setRate(address(whbar), address(usdc), 6, 10_000);
        router.setRate(address(usdc), address(whbar), 10_000, 6);
        assertLt(_hf(borrower), 1e18);
    }

    function _underwaterParams() internal view returns (FlashExecutor.LiquidationParams memory) {
        return FlashExecutor.LiquidationParams({
            collateral: address(whbar),
            debt: address(usdc),
            user: borrower,
            debtToCover: 6e6, // 50% close factor
            route: _route(6e6),
            minProfit: 0.1e6
        });
    }

    function test_liquidation_success() public {
        _openUnderwaterPosition();
        FlashExecutor.LiquidationParams memory p = _underwaterParams();
        vm.prank(operator);
        exec.liquidate(p);

        // Seized: 6 USDC * 1.05 / $0.06 = 105 WHBAR; swapped at $0.06 less 30 bps impact = 6.2811 USDC; owed 6.0054.
        uint256 profit = usdc.balanceOf(operator);
        assertGe(profit, 0.1e6, "profit swept to the operator");
        assertEq(pool.debtOf(address(usdc), borrower), 6e6, "half the debt closed");
        _assertExecutorEmpty();
    }

    function test_liquidation_reverts_healthyBorrower() public {
        _deposit(borrower, whbar, 200e8);
        vm.prank(borrower);
        pool.borrow(address(usdc), 12e6, 2, 0, borrower);
        FlashExecutor.LiquidationParams memory p = _underwaterParams();
        vm.prank(operator);
        vm.expectRevert(bytes("HEALTH_FACTOR_NOT_BELOW_THRESHOLD"));
        exec.liquidate(p);
    }

    function test_liquidation_reverts_profitTooLow() public {
        _openUnderwaterPosition();
        FlashExecutor.LiquidationParams memory p = _underwaterParams();
        p.minProfit = 1e6; // actual profit is about 0.276 USDC
        vm.prank(operator);
        vm.expectPartialRevert(FlashExecutor.ProfitTooLow.selector);
        exec.liquidate(p);
    }

    function test_liquidation_reverts_whenPriceImpactEatsProfit() public {
        _openUnderwaterPosition();
        router.setImpactBps(900); // 9% impact: 105 WHBAR now swaps to 5.73 USDC < 6.0054 owed
        FlashExecutor.LiquidationParams memory p = _underwaterParams();
        p.route = _route(1);
        p.minProfit = 0;
        vm.prank(operator);
        vm.expectPartialRevert(FlashExecutor.RepayShortfall.selector);
        exec.liquidate(p);
    }

    function test_liquidation_reverts_minOut() public {
        _openUnderwaterPosition();
        router.setEnforceMin(false);
        FlashExecutor.LiquidationParams memory p = _underwaterParams();
        p.route = _route(6.5e6); // output is about 6.28e6
        vm.prank(operator);
        vm.expectPartialRevert(FlashExecutor.MinOutNotMet.selector);
        exec.liquidate(p);
    }

    function test_liquidation_closeFactorSurplusIsSwept() public {
        _openUnderwaterPosition();
        FlashExecutor.LiquidationParams memory p = _underwaterParams();
        p.debtToCover = 10e6; // pool caps the liquidation at 6 USDC; the unused 4 USDC repays the flash loan
        p.route = _route(6e6);
        vm.prank(operator);
        exec.liquidate(p);
        assertEq(pool.debtOf(address(usdc), borrower), 6e6);
        assertGt(usdc.balanceOf(operator), 0.1e6); // profit measured against the full flash amount plus premium
        _assertExecutorEmpty();
    }

    function test_liquidation_reverts_sameToken() public {
        FlashExecutor.LiquidationParams memory p = _underwaterParams();
        p.collateral = p.debt;
        vm.prank(operator);
        vm.expectRevert(FlashExecutor.SameToken.selector);
        exec.liquidate(p);
    }

    // ---------------------------------------------------------------------------------------------
    // Math
    // ---------------------------------------------------------------------------------------------

    function testFuzz_repayAmount_coversCeilPremium(uint128 amount, uint16 bps) public pure {
        uint256 premium = (uint256(amount) * bps) / 10_000; // what the pool charges (rounded down)
        uint256 repay = FlashMath.repayAmount(amount, premium, bps);
        assertGe(repay, uint256(amount) + premium);
        assertGe(repay * 10_000, uint256(amount) * (10_000 + uint256(bps)));
        assertLe(repay, uint256(amount) + premium + 1);
    }

    function testFuzz_premiumCeil_isCeil(uint128 amount, uint16 bps) public pure {
        uint256 c = FlashMath.premiumCeil(amount, bps);
        assertGe(c * 10_000, uint256(amount) * bps);
        if (c > 0) assertLt((c - 1) * 10_000, uint256(amount) * bps);
    }

    // ---------------------------------------------------------------------------------------------
    // helpers
    // ---------------------------------------------------------------------------------------------

    function _single(address asset, uint256 amount, uint256 premium)
        internal
        pure
        returns (address[] memory a, uint256[] memory m, uint256[] memory p)
    {
        a = new address[](1);
        m = new uint256[](1);
        p = new uint256[](1);
        a[0] = asset;
        m[0] = amount;
        p[0] = premium;
    }
}
