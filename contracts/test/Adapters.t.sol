// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {TakeVault} from "../src/TakeVault.sol";
import {ExitRoute} from "../src/interfaces/ITakeVault.sol";
import {IUniswapV2Router02} from "../src/interfaces/IUniswapV2Router02.sol";
import {ISwapRouterV2} from "../src/interfaces/ISwapRouterV2.sol";
import {IStaderStaking, IStaderUndelegation} from "../src/interfaces/IStader.sol";
import {ILendingPool} from "../src/interfaces/ILendingPool.sol";
import {AdapterBase} from "../src/adapters/AdapterBase.sol";
import {SaucerSwapV1Adapter} from "../src/adapters/SaucerSwapV1Adapter.sol";
import {SaucerSwapV2Adapter} from "../src/adapters/SaucerSwapV2Adapter.sol";
import {StaderAdapter} from "../src/adapters/StaderAdapter.sol";
import {BonzoAdapter} from "../src/adapters/BonzoAdapter.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockFeed} from "./mocks/MockFeed.sol";
import {MockHts} from "./mocks/MockHts.sol";
import {MockOracle} from "./mocks/MockOracle.sol";
import {MockRouter} from "./mocks/MockRouter.sol";
import {MockStader} from "./mocks/MockStader.sol";
import {MockSwapRouterV2} from "./mocks/MockSwapRouterV2.sol";
import {MockVaultPool, MockDebtToken} from "./mocks/VaultMocks.sol";

/// @notice The four adapters, called directly by a stand-in "vault" account (revert paths) and through a real TakeVault (happy paths).
abstract contract AdapterFixture is Test {
    address internal constant HTS = address(0x167);
    uint256 internal constant T0 = 1_800_000_000;
    bytes32 internal constant TAKE = keccak256("adapter-take");

    address internal owner = makeAddr("owner");
    address internal operator = makeAddr("operator");
    address internal caller = makeAddr("caller"); // stands in for a vault when an adapter is called directly

    MockERC20 internal whbar;
    MockERC20 internal usdc;
    MockERC20 internal hbarx;
    MockFeed internal hbarFeed;
    MockFeed internal usdcFeed;
    TakeVault internal vault;

    function setUp() public virtual {
        vm.warp(T0);
        vm.etch(HTS, address(new MockHts()).code);
        whbar = new MockERC20("Wrapped HBAR", "WHBAR", 8);
        usdc = new MockERC20("USD Coin", "USDC", 6);
        hbarx = new MockERC20("HBARX", "HBARX", 8);
        hbarFeed = new MockFeed(8, 10_000_000);
        usdcFeed = new MockFeed(8, 100_000_000);
        vault = new TakeVault(owner, operator);
        vm.startPrank(owner);
        vault.setFeed(address(whbar), address(hbarFeed), 3600);
        vault.setFeed(address(usdc), address(usdcFeed), 3600);
        vm.stopPrank();
        whbar.mint(address(vault), 10_000e8);
        usdc.mint(address(vault), 10_000e6);
        vm.deal(address(vault), 1_000e8);
    }

    function _allow(address adapter) internal {
        vm.prank(owner);
        vault.setAdapter(adapter, true);
    }

    function _limit(address token, uint256 perTx, uint256 perDay) internal {
        vm.prank(owner);
        vault.setLimits(token, perTx, perDay);
    }

    function _open(ExitRoute[] memory exits) internal {
        vm.prank(operator);
        vault.openTake(TAKE, exits);
    }

    function _exec(address adapter, bytes memory data) internal returns (bytes memory) {
        vm.prank(operator);
        return vault.execute(TAKE, adapter, data);
    }
}

contract SaucerSwapV1AdapterTest is AdapterFixture {
    MockRouter internal router;
    SaucerSwapV1Adapter internal v1;

    function setUp() public override {
        super.setUp();
        router = new MockRouter();
        router.setRate(address(whbar), address(usdc), 1, 1000);
        router.setRate(address(usdc), address(whbar), 1000, 1);
        v1 = new SaucerSwapV1Adapter(IUniswapV2Router02(address(router)), address(whbar));
        vm.deal(address(router), 1_000_000e8);
        whbar.mint(caller, 1_000e8);
        usdc.mint(caller, 1_000e6);
        vm.deal(caller, 100e8);
    }

    function _path(address a, address b) internal pure returns (bytes memory) {
        return abi.encodePacked(a, b);
    }

    function test_immutables() public view {
        assertEq(address(v1.ROUTER()), address(router));
        assertEq(v1.WHBAR(), address(whbar));
    }

    function test_swap_tokens_returnsOutputToCaller_andEmits() public {
        vm.startPrank(caller);
        whbar.approve(address(v1), 100e8);
        vm.expectEmit(true, false, false, true, address(v1));
        emit SaucerSwapV1Adapter.Swapped(caller, address(whbar), 100e8, address(usdc), 10e6);
        (address token, uint256 out) = v1.swapExactIn(address(whbar), 100e8, address(usdc), 1, _path(address(whbar), address(usdc)), block.timestamp);
        vm.stopPrank();
        assertEq(token, address(usdc));
        assertEq(out, 10e6);
        assertEq(usdc.balanceOf(caller), 1_000e6 + 10e6);
        assertEq(whbar.balanceOf(address(v1)), 0);
        assertEq(usdc.balanceOf(address(v1)), 0);
        assertEq(whbar.allowance(address(v1), address(router)), 0);
    }

    function test_swap_nativeIn_and_nativeOut() public {
        vm.startPrank(caller);
        uint256 nativeBefore = caller.balance;
        (, uint256 out) = v1.swapExactIn{value: 10e8}(address(0), 10e8, address(usdc), 1, _path(address(whbar), address(usdc)), block.timestamp);
        assertEq(out, 1e6);
        assertEq(nativeBefore - caller.balance, 10e8);

        usdc.approve(address(v1), 50e6);
        uint256 beforeOut = caller.balance;
        (, uint256 hbar) = v1.swapExactIn(address(usdc), 50e6, address(0), 1, _path(address(usdc), address(whbar)), block.timestamp);
        vm.stopPrank();
        assertEq(hbar, 50e6 * 1000);
        assertEq(caller.balance - beforeOut, hbar);
        assertEq(address(v1).balance, 0);
    }

    function test_swap_multiHop() public {
        MockERC20 sauce = new MockERC20("SAUCE", "SAUCE", 6);
        router.setRate(address(whbar), address(sauce), 1, 20);
        bytes memory path = abi.encodePacked(address(usdc), address(whbar), address(sauce));
        vm.startPrank(caller);
        usdc.approve(address(v1), 10e6);
        (address token, uint256 out) = v1.swapExactIn(address(usdc), 10e6, address(sauce), 1, path, block.timestamp);
        vm.stopPrank();
        assertEq(token, address(sauce));
        assertEq(out, (10e6 * 1000) / 20, "two hops, delivered to the caller");
        assertEq(sauce.balanceOf(caller), out);
    }

    function test_swap_rejects_zeroMinOut_badPath_mismatch_value() public {
        vm.startPrank(caller);
        whbar.approve(address(v1), 100e8);
        bytes memory ok = _path(address(whbar), address(usdc));
        vm.expectRevert(AdapterBase.ZeroMinOut.selector);
        v1.swapExactIn(address(whbar), 100e8, address(usdc), 0, ok, block.timestamp);
        vm.expectRevert(AdapterBase.BadPath.selector);
        v1.swapExactIn(address(whbar), 100e8, address(usdc), 1, hex"1234", block.timestamp);
        vm.expectRevert(AdapterBase.BadPath.selector);
        v1.swapExactIn(address(whbar), 100e8, address(usdc), 1, abi.encodePacked(address(whbar), address(usdc), bytes1(0x01)), block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(AdapterBase.TokenMismatch.selector, address(whbar), address(usdc)));
        v1.swapExactIn(address(whbar), 100e8, address(usdc), 1, _path(address(usdc), address(usdc)), block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(AdapterBase.TokenMismatch.selector, address(usdc), address(whbar)));
        v1.swapExactIn(address(whbar), 100e8, address(usdc), 1, _path(address(whbar), address(whbar)), block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(AdapterBase.TokenMismatch.selector, address(whbar), address(whbar)));
        v1.swapExactIn(address(whbar), 100e8, address(whbar), 1, _path(address(whbar), address(whbar)), block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(AdapterBase.NativeMismatch.selector, 1, 0));
        v1.swapExactIn{value: 1}(address(whbar), 100e8, address(usdc), 1, ok, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(AdapterBase.NativeMismatch.selector, 5, 10e8));
        v1.swapExactIn{value: 5}(address(0), 10e8, address(usdc), 1, ok, block.timestamp);
        vm.expectRevert(AdapterBase.ZeroAmount.selector);
        v1.swapExactIn(address(whbar), 0, address(usdc), 1, ok, block.timestamp);
        vm.stopPrank();
    }

    function test_swap_rejects_whenOutputBelowMinOut_evenIfRouterIgnoresIt() public {
        router.setEnforceMin(false);
        vm.startPrank(caller);
        whbar.approve(address(v1), 100e8);
        vm.expectRevert(abi.encodeWithSelector(AdapterBase.MinOutNotMet.selector, 10e6, 11e6));
        v1.swapExactIn(address(whbar), 100e8, address(usdc), 11e6, _path(address(whbar), address(usdc)), block.timestamp);
        vm.stopPrank();
    }

    function test_swap_requiresAllowance() public {
        vm.prank(caller);
        vm.expectRevert();
        v1.swapExactIn(address(whbar), 100e8, address(usdc), 1, _path(address(whbar), address(usdc)), block.timestamp);
    }

    function test_exit_isTheSameSwap_atBlockTime() public {
        vm.startPrank(caller);
        whbar.approve(address(v1), 100e8);
        (address token, uint256 out) = v1.exit(address(whbar), 100e8, address(usdc), 1, _path(address(whbar), address(usdc)));
        vm.stopPrank();
        assertEq(token, address(usdc));
        assertEq(out, 10e6);
    }

    function test_viaVault_swap_and_committedExit() public {
        _allow(address(v1));
        _limit(address(whbar), 1_000e8, 1_000e8);
        ExitRoute[] memory exits = new ExitRoute[](1);
        exits[0] = ExitRoute({adapter: address(v1), path: _path(address(whbar), address(usdc)), maxSlippageBps: 100});
        _open(exits);
        _exec(address(v1), abi.encodeCall(SaucerSwapV1Adapter.swapExactIn, (address(whbar), 500e8, address(usdc), 1, _path(address(whbar), address(usdc)), block.timestamp)));
        assertEq(vault.held(TAKE, address(usdc)), 50e6);
        // Hold some WHBAR for the take again (an inbound swap), then exit through the committed route.
        _limit(address(usdc), 100e6, 100e6);
        _exec(address(v1), abi.encodeCall(SaucerSwapV1Adapter.swapExactIn, (address(usdc), 50e6, address(whbar), 1, _path(address(usdc), address(whbar)), block.timestamp)));
        uint256 whbarHeld = vault.held(TAKE, address(whbar));
        assertEq(whbarHeld, 50e6 * 1000);
        vm.prank(operator);
        vault.exit(TAKE, 1);
        (TakeVault.TakeStatus status,,,,,,) = vault.takeInfo(TAKE);
        assertEq(uint8(status), uint8(TakeVault.TakeStatus.Exited));
    }
}

contract SaucerSwapV2AdapterTest is AdapterFixture {
    MockSwapRouterV2 internal router;
    SaucerSwapV2Adapter internal v2;

    function setUp() public override {
        super.setUp();
        router = new MockSwapRouterV2();
        router.setRate(address(whbar), address(usdc), 1, 1000);
        router.setRate(address(usdc), address(whbar), 1000, 1);
        v2 = new SaucerSwapV2Adapter(ISwapRouterV2(address(router)));
        whbar.mint(caller, 1_000e8);
    }

    function _path(address a, address b) internal pure returns (bytes memory) {
        return abi.encodePacked(a, uint24(1500), b);
    }

    function test_swap_returnsOutputToCaller() public {
        vm.startPrank(caller);
        whbar.approve(address(v2), 100e8);
        (address token, uint256 out) = v2.swapExactIn(address(whbar), 100e8, address(usdc), 1, _path(address(whbar), address(usdc)), block.timestamp);
        vm.stopPrank();
        assertEq(token, address(usdc));
        assertEq(out, 10e6);
        assertEq(usdc.balanceOf(caller), 10e6);
        assertEq(whbar.allowance(address(v2), address(router)), 0);
        assertEq(router.lastPath(), _path(address(whbar), address(usdc)));
    }

    function test_swap_rejects() public {
        vm.startPrank(caller);
        whbar.approve(address(v2), 100e8);
        bytes memory ok = _path(address(whbar), address(usdc));
        vm.expectRevert(SaucerSwapV2Adapter.NativeNotSupported.selector);
        v2.swapExactIn(address(0), 100e8, address(usdc), 1, ok, block.timestamp);
        vm.expectRevert(SaucerSwapV2Adapter.NativeNotSupported.selector);
        v2.swapExactIn(address(whbar), 100e8, address(0), 1, ok, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(AdapterBase.TokenMismatch.selector, address(whbar), address(whbar)));
        v2.swapExactIn(address(whbar), 100e8, address(whbar), 1, ok, block.timestamp);
        vm.expectRevert(AdapterBase.ZeroMinOut.selector);
        v2.swapExactIn(address(whbar), 100e8, address(usdc), 0, ok, block.timestamp);
        vm.expectRevert(AdapterBase.BadPath.selector);
        v2.swapExactIn(address(whbar), 100e8, address(usdc), 1, abi.encodePacked(address(whbar), address(usdc)), block.timestamp); // V1 style path
        vm.expectRevert(abi.encodeWithSelector(AdapterBase.TokenMismatch.selector, address(whbar), address(usdc)));
        v2.swapExactIn(address(whbar), 100e8, address(usdc), 1, _path(address(usdc), address(usdc)), block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(AdapterBase.TokenMismatch.selector, address(usdc), address(whbar)));
        v2.swapExactIn(address(whbar), 100e8, address(usdc), 1, _path(address(whbar), address(whbar)), block.timestamp);
        vm.stopPrank();
    }

    function test_swap_rejects_belowMinOut() public {
        vm.startPrank(caller);
        whbar.approve(address(v2), 100e8);
        vm.expectRevert("Too little received");
        v2.swapExactIn(address(whbar), 100e8, address(usdc), 11e6, _path(address(whbar), address(usdc)), block.timestamp);
        vm.stopPrank();
    }

    function test_viaVault_swap_and_exit() public {
        _allow(address(v2));
        _limit(address(whbar), 1_000e8, 1_000e8);
        ExitRoute[] memory exits = new ExitRoute[](1);
        exits[0] = ExitRoute({adapter: address(v2), path: _path(address(usdc), address(whbar)), maxSlippageBps: 100});
        _open(exits);
        _exec(address(v2), abi.encodeCall(SaucerSwapV2Adapter.swapExactIn, (address(whbar), 500e8, address(usdc), 1, _path(address(whbar), address(usdc)), block.timestamp)));
        assertEq(vault.held(TAKE, address(usdc)), 50e6);
        uint256 whbarBefore = whbar.balanceOf(address(vault));
        vm.prank(owner);
        vault.exit(TAKE, 1);
        assertEq(whbar.balanceOf(address(vault)) - whbarBefore, 50e6 * 1000);
        (TakeVault.TakeStatus status,,,,,,) = vault.takeInfo(TAKE);
        assertEq(uint8(status), uint8(TakeVault.TakeStatus.Exited));
    }
}

contract StaderAdapterTest is AdapterFixture {
    MockStader internal stader;
    StaderAdapter internal adapter;

    function setUp() public override {
        super.setUp();
        stader = new MockStader(hbarx);
        adapter = new StaderAdapter(IStaderStaking(address(stader)), IStaderUndelegation(address(stader)), address(hbarx), address(vault));
        vm.deal(address(stader), 1_000_000e8);
        _allow(address(adapter));
        _limit(address(0), 100e8, 100e8);
        _limit(address(hbarx), 100e8, 100e8);
        _open(new ExitRoute[](0));
    }

    function test_stake_viaVault() public {
        uint256 nativeBefore = address(vault).balance;
        _exec(address(adapter), abi.encodeCall(StaderAdapter.stake, (address(0), 50e8, address(hbarx), 1)));
        assertEq(nativeBefore - address(vault).balance, 50e8);
        assertEq(hbarx.balanceOf(address(vault)), 40e8, "0.8 HBARX per HBAR");
        assertEq(vault.held(TAKE, address(hbarx)), 40e8);
        assertEq(vault.spentToday(address(0)), 50e8);
        assertEq(hbarx.balanceOf(address(adapter)), 0);
        assertEq(address(adapter).balance, 0);
    }

    function test_unstake_then_claim_viaVault() public {
        _exec(address(adapter), abi.encodeCall(StaderAdapter.stake, (address(0), 50e8, address(hbarx), 1)));
        _exec(address(adapter), abi.encodeCall(StaderAdapter.unstake, (address(hbarx), 40e8, address(hbarx))));
        assertEq(hbarx.balanceOf(address(vault)), 0);
        assertEq(vault.held(TAKE, address(hbarx)), 0);
        uint256 nativeBefore = address(vault).balance;
        _exec(address(adapter), abi.encodeCall(StaderAdapter.claim, (address(0), 0, address(0), 0)));
        assertEq(address(vault).balance - nativeBefore, 50e8, "40 HBARX / 0.8 = 50 HBAR");
    }

    function test_stake_rejects() public {
        vm.startPrank(address(vault));
        vm.expectRevert(abi.encodeWithSelector(AdapterBase.TokenMismatch.selector, address(0), address(hbarx)));
        adapter.stake(address(hbarx), 1, address(hbarx), 1);
        vm.expectRevert(abi.encodeWithSelector(AdapterBase.TokenMismatch.selector, address(hbarx), address(usdc)));
        adapter.stake(address(0), 1, address(usdc), 1);
        vm.expectRevert(AdapterBase.ZeroMinOut.selector);
        adapter.stake(address(0), 1, address(hbarx), 0);
        vm.expectRevert(abi.encodeWithSelector(AdapterBase.NativeMismatch.selector, 0, 5));
        adapter.stake(address(0), 5, address(hbarx), 1);
        vm.stopPrank();
    }

    function test_stake_rejects_belowMinOut() public {
        bytes memory data = abi.encodeCall(StaderAdapter.stake, (address(0), 10e8, address(hbarx), 9e8));
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(AdapterBase.MinOutNotMet.selector, 8e8, 9e8));
        vault.execute(TAKE, address(adapter), data);
    }

    function test_unstake_and_claim_reject_wrongTokens() public {
        vm.startPrank(address(vault));
        vm.expectRevert(abi.encodeWithSelector(AdapterBase.TokenMismatch.selector, address(hbarx), address(usdc)));
        adapter.unstake(address(usdc), 1, address(hbarx));
        vm.expectRevert(abi.encodeWithSelector(AdapterBase.TokenMismatch.selector, address(hbarx), address(usdc)));
        adapter.unstake(address(hbarx), 1, address(usdc));
        vm.expectRevert(abi.encodeWithSelector(AdapterBase.TokenMismatch.selector, address(0), address(usdc)));
        adapter.claim(address(usdc), 0, address(0), 0);
        vm.stopPrank();
    }

    function test_onlyTheVaultItWasDeployedFor() public {
        vm.startPrank(attackerAddr());
        vm.expectRevert(StaderAdapter.NotVault.selector);
        adapter.stake(address(0), 1, address(hbarx), 1);
        vm.expectRevert(StaderAdapter.NotVault.selector);
        adapter.unstake(address(hbarx), 1, address(hbarx));
        vm.expectRevert(StaderAdapter.NotVault.selector);
        adapter.claim(address(0), 0, address(0), 0);
        vm.stopPrank();
    }

    function attackerAddr() internal returns (address) {
        return makeAddr("stranger");
    }

    function test_exit_isNotInstant() public {
        vm.expectRevert(StaderAdapter.NoInstantExit.selector);
        adapter.exit(address(hbarx), 1, address(0), 1, abi.encodePacked(address(hbarx), address(whbar)));
    }

    function test_immutables() public view {
        assertEq(adapter.HBARX(), address(hbarx));
        assertEq(adapter.VAULT(), address(vault));
        assertEq(address(adapter.STAKING()), address(stader));
        assertEq(address(adapter.UNDELEGATION()), address(stader));
    }
}

contract BonzoAdapterTest is AdapterFixture {
    MockOracle internal oracle;
    MockVaultPool internal pool;
    BonzoAdapter internal bonzo;
    address internal aWhbar;
    address internal aUsdc;
    MockDebtToken internal debtUsdc;

    function setUp() public override {
        super.setUp();
        oracle = new MockOracle();
        oracle.setPrice(address(usdc), 1e18);
        oracle.setPrice(address(whbar), 0.1e18);
        pool = new MockVaultPool(oracle);
        aUsdc = pool.addReserve(address(usdc), 7500, 7800, 10450);
        aWhbar = pool.addReserve(address(whbar), 6500, 7500, 10500);
        debtUsdc = new MockDebtToken(pool, address(usdc));
        bonzo = new BonzoAdapter(ILendingPool(address(pool)));

        // Pool liquidity.
        address lp = makeAddr("lp");
        usdc.mint(lp, 50_000e6);
        vm.startPrank(lp);
        usdc.approve(address(pool), 50_000e6);
        pool.deposit(address(usdc), 50_000e6, lp, 0);
        vm.stopPrank();

        _allow(address(bonzo));
        _limit(address(whbar), 5_000e8, 5_000e8);
        _limit(address(usdc), 5_000e6, 5_000e6);
        _limit(aWhbar, 5_000e8, 5_000e8);
        vm.prank(owner);
        vault.setFeed(aWhbar, address(hbarFeed), 3600);
        ExitRoute[] memory exits = new ExitRoute[](1);
        exits[0] = ExitRoute({adapter: address(bonzo), path: abi.encodePacked(aWhbar, address(whbar)), maxSlippageBps: 50});
        _open(exits);
    }

    function _deposit(uint256 amount) internal {
        _exec(address(bonzo), abi.encodeCall(BonzoAdapter.deposit, (address(whbar), amount, aWhbar)));
    }

    function test_deposit_and_withdraw_viaVault() public {
        _deposit(1_000e8);
        assertEq(MockERC20(aWhbar).balanceOf(address(vault)), 1_000e8, "aTokens go to the vault");
        assertEq(vault.held(TAKE, aWhbar), 1_000e8);
        assertEq(whbar.balanceOf(address(bonzo)), 0);
        assertEq(MockERC20(aWhbar).balanceOf(address(bonzo)), 0);

        uint256 before = whbar.balanceOf(address(vault));
        _exec(address(bonzo), abi.encodeCall(BonzoAdapter.withdraw, (aWhbar, 400e8, address(whbar), 400e8)));
        assertEq(whbar.balanceOf(address(vault)) - before, 400e8);
        assertEq(vault.held(TAKE, aWhbar), 600e8);
    }

    function test_borrow_needsOwnerDelegation_thenRepays_withRefund() public {
        _deposit(5_000e8); // $500 collateral, 65% LTV
        bytes memory borrowData = abi.encodeCall(BonzoAdapter.borrow, (address(0), 0, address(usdc), 100e6));
        vm.prank(operator);
        vm.expectRevert("DELEGATION");
        vault.execute(TAKE, address(bonzo), borrowData);

        vm.prank(owner);
        vault.approveBorrowDelegation(address(debtUsdc), address(bonzo), 100e6);
        uint256 before = usdc.balanceOf(address(vault));
        _exec(address(bonzo), borrowData);
        assertEq(usdc.balanceOf(address(vault)) - before, 100e6);
        assertEq(pool.debtOf(address(usdc), address(vault)), 100e6, "debt is the vault's");
        assertEq(vault.held(TAKE, address(usdc)), 100e6);
        assertEq(usdc.balanceOf(address(bonzo)), 0);

        // Repay with more than owed: only the debt is taken, the rest comes back.
        before = usdc.balanceOf(address(vault));
        _exec(address(bonzo), abi.encodeCall(BonzoAdapter.repay, (address(usdc), 150e6, address(usdc))));
        assertEq(before - usdc.balanceOf(address(vault)), 100e6);
        assertEq(pool.debtOf(address(usdc), address(vault)), 0);
        assertEq(usdc.balanceOf(address(bonzo)), 0);
    }

    function test_borrow_notAllowedWithoutOwnerDelegation_orForSpendingArgs() public {
        _deposit(5_000e8);
        vm.startPrank(address(vault));
        vm.expectRevert(abi.encodeWithSelector(AdapterBase.TokenMismatch.selector, address(0), address(usdc)));
        bonzo.borrow(address(usdc), 0, address(usdc), 1);
        vm.expectRevert(AdapterBase.ZeroAmount.selector);
        bonzo.borrow(address(0), 0, address(usdc), 0);
        vm.stopPrank();
    }

    function test_deposit_rejects_wrongAToken() public {
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(BonzoAdapter.WrongAToken.selector, aWhbar, aUsdc));
        vault.execute(TAKE, address(bonzo), abi.encodeCall(BonzoAdapter.deposit, (address(whbar), 10e8, aUsdc)));
    }

    function test_withdraw_rejects_wrongAToken_zeroMinOut_belowMin() public {
        _deposit(1_000e8);
        vm.startPrank(address(vault));
        vm.expectRevert(AdapterBase.ZeroMinOut.selector);
        bonzo.withdraw(aWhbar, 10e8, address(whbar), 0);
        vm.expectRevert(abi.encodeWithSelector(BonzoAdapter.WrongAToken.selector, aWhbar, aUsdc));
        bonzo.withdraw(aUsdc, 10e8, address(whbar), 1);
        vm.stopPrank();
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(AdapterBase.MinOutNotMet.selector, 10e8, 11e8));
        vault.execute(TAKE, address(bonzo), abi.encodeCall(BonzoAdapter.withdraw, (aWhbar, 10e8, address(whbar), 11e8)));
    }

    function test_repay_rejects_differentTokenOut() public {
        vm.prank(address(vault));
        vm.expectRevert(abi.encodeWithSelector(AdapterBase.TokenMismatch.selector, address(usdc), address(whbar)));
        bonzo.repay(address(usdc), 1, address(whbar));
    }

    function test_committedExit_withdrawsCollateral_atTheOraclePrice() public {
        _deposit(1_000e8);
        uint256 before = whbar.balanceOf(address(vault));
        vm.prank(owner);
        vault.exit(TAKE, 1);
        assertEq(whbar.balanceOf(address(vault)) - before, 1_000e8);
        assertEq(MockERC20(aWhbar).balanceOf(address(vault)), 0);
        (TakeVault.TakeStatus status,,,,,,) = vault.takeInfo(TAKE);
        assertEq(uint8(status), uint8(TakeVault.TakeStatus.Exited));
    }

    function test_exit_rejects_badPath_directly() public {
        vm.prank(address(vault));
        vm.expectRevert(AdapterBase.BadPath.selector);
        bonzo.exit(aWhbar, 1, address(whbar), 1, abi.encodePacked(aUsdc, address(whbar)));
    }

    function test_immutables() public view {
        assertEq(address(bonzo.POOL()), address(pool));
    }
}
