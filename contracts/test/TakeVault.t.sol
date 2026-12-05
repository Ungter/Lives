// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {TakeVault} from "../src/TakeVault.sol";
import {ExitRoute} from "../src/interfaces/ITakeVault.sol";
import {ExitMath} from "../src/libraries/ExitMath.sol";
import {SaucerSwapV1Adapter} from "../src/adapters/SaucerSwapV1Adapter.sol";
import {IUniswapV2Router02} from "../src/interfaces/IUniswapV2Router02.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockFeed} from "./mocks/MockFeed.sol";
import {MockHts} from "./mocks/MockHts.sol";
import {MockRouter} from "./mocks/MockRouter.sol";
import {MockRule, ScriptedAdapter, RogueToken} from "./mocks/VaultMocks.sol";

/// @notice Shared fixture: WHBAR (8 dp, $0.10), USDC (6 dp, $1), a V1 adapter over a mock router, a scripted adapter, one vault.
abstract contract VaultFixture is Test {
    address internal constant HTS = address(0x167);
    uint256 internal constant T0 = 1_800_000_000;
    bytes32 internal constant TAKE = keccak256("take-1");
    bytes32 internal constant TAKE2 = keccak256("take-2");

    address internal owner = makeAddr("owner");
    address internal operator = makeAddr("operator");
    address internal attacker = makeAddr("attacker");

    MockERC20 internal whbar;
    MockERC20 internal usdc;
    MockERC20 internal sauce;
    MockFeed internal hbarFeed;
    MockFeed internal usdcFeed;
    MockFeed internal sauceFeed;
    MockRouter internal router;
    SaucerSwapV1Adapter internal v1;
    ScriptedAdapter internal scripted;
    TakeVault internal vault;

    function setUp() public virtual {
        vm.warp(T0);
        vm.etch(HTS, address(new MockHts()).code);
        whbar = new MockERC20("Wrapped HBAR", "WHBAR", 8);
        usdc = new MockERC20("USD Coin", "USDC", 6);
        sauce = new MockERC20("SAUCE", "SAUCE", 6);
        hbarFeed = new MockFeed(8, 10_000_000); // $0.10
        usdcFeed = new MockFeed(8, 100_000_000); // $1.00
        sauceFeed = new MockFeed(8, 5_000_000); // $0.05

        router = new MockRouter();
        router.setImpactBps(30);
        router.setRate(address(whbar), address(usdc), 1, 1000); // 1 WHBAR = 0.001 USDC raw ratio: 1e8 -> 1e5 (WHBAR $0.10)
        router.setRate(address(usdc), address(whbar), 1000, 1);
        router.setRate(address(whbar), address(sauce), 1, 20);
        v1 = new SaucerSwapV1Adapter(IUniswapV2Router02(address(router)), address(whbar));
        scripted = new ScriptedAdapter();

        vault = new TakeVault(owner, operator);
        vm.startPrank(owner);
        vault.setAdapter(address(v1), true);
        vault.setAdapter(address(scripted), true);
        vault.setLimits(address(whbar), 1_000e8, 2_000e8);
        vault.setLimits(address(usdc), 500e6, 1_000e6);
        vault.setFeed(address(whbar), address(hbarFeed), 3600);
        vault.setFeed(address(usdc), address(usdcFeed), 3600);
        vm.stopPrank();

        whbar.mint(address(vault), 10_000e8);
        usdc.mint(address(vault), 5_000e6);
        vm.deal(address(vault), 100e8);
        vm.deal(address(router), 1_000_000e8);
    }

    function _routes(address adapter, uint16 slippage) internal view returns (ExitRoute[] memory exits) {
        exits = new ExitRoute[](1);
        exits[0] = ExitRoute({adapter: adapter, path: abi.encodePacked(address(whbar), address(usdc)), maxSlippageBps: slippage});
    }

    function _open(bytes32 takeId) internal {
        vm.prank(operator);
        vault.openTake(takeId, _routes(address(v1), 100));
    }

    function _swapData(address tokenIn, uint256 amountIn, address tokenOut, uint256 minOut) internal view returns (bytes memory) {
        return abi.encodeCall(SaucerSwapV1Adapter.swapExactIn, (tokenIn, amountIn, tokenOut, minOut, abi.encodePacked(tokenIn, tokenOut), block.timestamp + 600));
    }

    function _swap(bytes32 takeId, uint256 amountIn) internal returns (bytes memory) {
        vm.prank(operator);
        return vault.execute(takeId, address(v1), _swapData(address(whbar), amountIn, address(usdc), 1));
    }

    function _scripted(address tokenIn, uint256 amountIn, address tokenOut, uint256 out) internal pure returns (bytes memory) {
        return abi.encodeCall(ScriptedAdapter.act, (tokenIn, amountIn, tokenOut, out));
    }
}

contract TakeVaultTest is VaultFixture {
    // ---------------------------------------------------------------------------------------------
    // Construction, ownership, operator
    // ---------------------------------------------------------------------------------------------

    function test_constructor_state() public view {
        assertEq(vault.owner(), owner);
        assertEq(vault.operator(), operator);
        assertEq(vault.pendingOwner(), address(0));
        assertFalse(vault.paused());
    }

    function test_constructor_rejects_zeroOwner() public {
        vm.expectRevert(TakeVault.ZeroAddress.selector);
        new TakeVault(address(0), operator);
    }

    function test_constructor_allowsNoOperator() public {
        TakeVault v = new TakeVault(owner, address(0));
        assertEq(v.operator(), address(0));
    }

    function test_setOperator_and_revoke() public {
        address other = makeAddr("other");
        vm.prank(owner);
        vault.setOperator(other);
        assertEq(vault.operator(), other);
        vm.prank(owner);
        vault.revokeOperator();
        assertEq(vault.operator(), address(0));
    }

    function test_setOperator_rejects() public {
        vm.prank(attacker);
        vm.expectRevert(TakeVault.NotOwner.selector);
        vault.setOperator(attacker);
        vm.prank(owner);
        vm.expectRevert(TakeVault.ZeroAddress.selector);
        vault.setOperator(address(0));
    }

    function test_revokeOperator_onlyOwner_and_operatorLosesAccess() public {
        vm.prank(operator);
        vm.expectRevert(TakeVault.NotOwner.selector);
        vault.revokeOperator();
        vm.prank(owner);
        vault.revokeOperator();
        vm.prank(operator);
        vm.expectRevert(TakeVault.NotOperator.selector);
        vault.openTake(TAKE, _routes(address(v1), 100));
    }

    function test_noOperator_nobodyPassesOnlyOperator() public {
        vm.prank(owner);
        vault.revokeOperator();
        vm.prank(address(0));
        vm.expectRevert(TakeVault.NotOperator.selector);
        vault.openTake(TAKE, _routes(address(v1), 100));
    }

    function test_ownership_twoStep() public {
        address next = makeAddr("next");
        vm.prank(owner);
        vault.transferOwnership(next);
        assertEq(vault.owner(), owner, "unchanged until accepted");
        assertEq(vault.pendingOwner(), next);
        vm.prank(attacker);
        vm.expectRevert(TakeVault.NotAuthorized.selector);
        vault.acceptOwnership();
        vm.prank(next);
        vault.acceptOwnership();
        assertEq(vault.owner(), next);
        assertEq(vault.pendingOwner(), address(0));
        vm.prank(owner);
        vm.expectRevert(TakeVault.NotOwner.selector);
        vault.setPaused(true);
    }

    function test_ownership_cancelAndOnlyOwnerStarts() public {
        address next = makeAddr("next");
        vm.prank(attacker);
        vm.expectRevert(TakeVault.NotOwner.selector);
        vault.transferOwnership(attacker);
        vm.startPrank(owner);
        vault.transferOwnership(next);
        vault.transferOwnership(address(0));
        vm.stopPrank();
        vm.prank(address(0));
        vm.expectRevert(TakeVault.NotAuthorized.selector);
        vault.acceptOwnership();
        vm.prank(next);
        vm.expectRevert(TakeVault.NotAuthorized.selector);
        vault.acceptOwnership();
    }

    // ---------------------------------------------------------------------------------------------
    // Limits, adapters, templates, feeds, pause
    // ---------------------------------------------------------------------------------------------

    function test_setLimits() public {
        vm.prank(owner);
        vault.setLimits(address(sauce), 5, 10);
        (uint256 perTx, uint256 perDay) = vault.limitsOf(address(sauce));
        assertEq(perTx, 5);
        assertEq(perDay, 10);
    }

    function test_setLimits_rejects() public {
        vm.prank(attacker);
        vm.expectRevert(TakeVault.NotOwner.selector);
        vault.setLimits(address(sauce), 1, 2);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.LimitsInverted.selector, 3, 2));
        vault.setLimits(address(sauce), 3, 2);
        vm.prank(operator);
        vm.expectRevert(TakeVault.NotOwner.selector);
        vault.setLimits(address(sauce), 1, 2);
    }

    function test_setAdapter() public {
        address other = address(new ScriptedAdapter());
        assertFalse(vault.adapterAllowed(other));
        vm.prank(owner);
        vault.setAdapter(other, true);
        assertTrue(vault.adapterAllowed(other));
        vm.prank(owner);
        vault.setAdapter(other, false);
        assertFalse(vault.adapterAllowed(other));
    }

    function test_setAdapter_rejects() public {
        vm.prank(attacker);
        vm.expectRevert(TakeVault.NotOwner.selector);
        vault.setAdapter(address(scripted), false);
        vm.startPrank(owner);
        vm.expectRevert(TakeVault.ZeroAddress.selector);
        vault.setAdapter(address(0), true);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.NotAContract.selector, attacker));
        vault.setAdapter(attacker, true);
        vm.stopPrank();
    }

    function test_approveRuleTemplate() public {
        bytes32 h = keccak256("code");
        vm.prank(owner);
        vault.approveRuleTemplate(h, true);
        assertTrue(vault.ruleTemplateApproved(h));
        vm.prank(owner);
        vault.approveRuleTemplate(h, false);
        assertFalse(vault.ruleTemplateApproved(h));
        vm.prank(owner);
        vm.expectRevert(TakeVault.ZeroHash.selector);
        vault.approveRuleTemplate(bytes32(0), true);
        vm.prank(operator);
        vm.expectRevert(TakeVault.NotOwner.selector);
        vault.approveRuleTemplate(h, true);
    }

    function test_setFeed_readsDecimals_and_tracks() public view {
        (address source, uint32 maxStaleness, uint8 feedDecimals, uint8 tokenDecimals) = vault.feedOf(address(whbar));
        assertEq(source, address(hbarFeed));
        assertEq(maxStaleness, 3600);
        assertEq(feedDecimals, 8);
        assertEq(tokenDecimals, 8);
        assertEq(vault.trackedTokens().length, 2);
    }

    function test_setFeed_native_isEightDecimals() public {
        vm.prank(owner);
        vault.setFeed(address(0), address(hbarFeed), 100);
        (,,, uint8 tokenDecimals) = vault.feedOf(address(0));
        assertEq(tokenDecimals, 8);
    }

    function test_setFeed_update_doesNotDuplicate_and_remove() public {
        vm.startPrank(owner);
        vault.setFeed(address(whbar), address(usdcFeed), 10);
        assertEq(vault.trackedTokens().length, 2);
        vault.setFeed(address(whbar), address(0), 0);
        vm.stopPrank();
        assertEq(vault.trackedTokens().length, 1);
        assertEq(vault.trackedTokens()[0], address(usdc));
        (address source,,,) = vault.feedOf(address(whbar));
        assertEq(source, address(0));
        vm.prank(owner);
        vault.setFeed(address(sauce), address(0), 0); // removing an unknown feed is a no-op
    }

    function test_setFeed_rejects() public {
        vm.prank(attacker);
        vm.expectRevert(TakeVault.NotOwner.selector);
        vault.setFeed(address(sauce), address(sauceFeed), 60);
        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.BadFeed.selector, address(sauce)));
        vault.setFeed(address(sauce), address(sauceFeed), 0);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.BadFeed.selector, address(sauce)));
        vault.setFeed(address(sauce), attacker, 60);
        vm.stopPrank();
    }

    function test_setFeed_rejects_tooManyAndBigDecimals() public {
        vm.startPrank(owner);
        for (uint256 i = 0; i < 14; i++) {
            vault.setFeed(address(new MockERC20("T", "T", 6)), address(hbarFeed), 60);
        }
        assertEq(vault.trackedTokens().length, 16);
        vm.expectRevert(TakeVault.TooManyFeeds.selector);
        vault.setFeed(address(sauce), address(sauceFeed), 60);
        vm.stopPrank();

        MockFeed bigFeed = new MockFeed(19, 1);
        MockERC20 bigToken = new MockERC20("Big", "B", 19);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.BadFeed.selector, address(whbar)));
        vault.setFeed(address(whbar), address(bigFeed), 60);
        vm.prank(owner);
        vault.setFeed(address(usdc), address(0), 0); // free a slot
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.BadFeed.selector, address(bigToken)));
        vault.setFeed(address(bigToken), address(hbarFeed), 60);
    }

    function test_pause_blocksAgentButNotOwnerOrExit() public {
        _open(TAKE);
        vm.prank(owner);
        vault.setPaused(true);
        assertTrue(vault.paused());
        vm.startPrank(operator);
        vm.expectRevert(TakeVault.PausedError.selector);
        vault.openTake(TAKE2, _routes(address(v1), 100));
        bytes memory data = _swapData(address(whbar), 1e8, address(usdc), 1);
        vm.expectRevert(TakeVault.PausedError.selector);
        vault.execute(TAKE, address(v1), data);
        vm.expectRevert(TakeVault.PausedError.selector);
        vault.registerRule(TAKE, address(this));
        vm.stopPrank();
        vm.prank(attacker);
        vm.expectRevert(TakeVault.NotOwner.selector);
        vault.setPaused(false);
    }

    // ---------------------------------------------------------------------------------------------
    // Withdraw, association, credit delegation
    // ---------------------------------------------------------------------------------------------

    function test_withdraw_token_alwaysToOwner() public {
        vm.prank(owner);
        vault.withdraw(address(whbar), 123e8);
        assertEq(whbar.balanceOf(owner), 123e8);
        assertEq(whbar.balanceOf(address(vault)), 10_000e8 - 123e8);
    }

    function test_withdraw_native_tinybars() public {
        uint256 before = owner.balance;
        vm.prank(owner);
        vault.withdraw(address(0), 40e8);
        assertEq(owner.balance - before, 40e8);
        assertEq(address(vault).balance, 60e8);
    }

    function test_withdraw_rejects() public {
        vm.prank(operator);
        vm.expectRevert(TakeVault.NotOwner.selector);
        vault.withdraw(address(whbar), 1);
        vm.prank(attacker);
        vm.expectRevert(TakeVault.NotOwner.selector);
        vault.withdraw(address(whbar), 1);
        vm.prank(owner);
        vm.expectRevert(TakeVault.ZeroAmount.selector);
        vault.withdraw(address(whbar), 0);
        vm.prank(owner);
        vm.expectRevert(TakeVault.NativeTransferFailed.selector);
        vault.withdraw(address(0), 1_000e8); // more than the vault holds
    }

    function test_withdraw_nativeToOwnerThatRejects() public {
        NoReceive nr = new NoReceive();
        TakeVault v = new TakeVault(address(nr), operator);
        vm.deal(address(v), 5e8);
        vm.prank(address(nr));
        vm.expectRevert(TakeVault.NativeTransferFailed.selector);
        v.withdraw(address(0), 1e8);
    }

    function test_withdraw_and_revoke_work_whilePausedAndMidTake() public {
        _open(TAKE);
        vm.startPrank(owner);
        vault.setPaused(true);
        vault.withdraw(address(usdc), 100e6);
        vault.revokeOperator();
        vm.stopPrank();
        assertEq(usdc.balanceOf(owner), 100e6);
        assertEq(vault.operator(), address(0));
    }

    function test_receive_acceptsNative() public {
        vm.deal(attacker, 1e8);
        vm.prank(attacker);
        (bool ok,) = address(vault).call{value: 1e8}("");
        assertTrue(ok);
        assertEq(address(vault).balance, 101e8);
    }

    function test_associate() public {
        vm.prank(operator);
        vault.associate(address(sauce));
        assertTrue(MockHts(HTS).associated(address(vault), address(sauce)));
        vm.prank(owner);
        vault.associate(address(sauce)); // already associated is fine
    }

    function test_associate_rejects() public {
        vm.prank(attacker);
        vm.expectRevert(TakeVault.NotAuthorized.selector);
        vault.associate(address(sauce));
        vm.prank(owner);
        vm.expectRevert(TakeVault.ZeroAddress.selector);
        vault.associate(address(0));
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.AssociationFailed.selector, address(0xBAD), int64(167)));
        vault.associate(address(0xBAD));
    }

    function test_associate_withoutPrecompile_reverts_butOpenTakeStillWorks() public {
        vm.etch(HTS, ""); // an environment without HTS (plain EVM)
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.AssociationFailed.selector, address(sauce), int64(0)));
        vault.associate(address(sauce));
        _open(TAKE); // best-effort association: no revert
        (TakeVault.TakeStatus status,,,,,,) = vault.takeInfo(TAKE);
        assertEq(uint8(status), uint8(TakeVault.TakeStatus.Open));
    }

    function test_openTake_associatesRouteTokens() public {
        _open(TAKE);
        assertTrue(MockHts(HTS).associated(address(vault), address(whbar)));
        assertTrue(MockHts(HTS).associated(address(vault), address(usdc)));
    }

    function test_approveBorrowDelegation_onlyOwner_allowedAdapter() public {
        DelegationSink sink = new DelegationSink();
        vm.prank(attacker);
        vm.expectRevert(TakeVault.NotOwner.selector);
        vault.approveBorrowDelegation(address(sink), address(v1), 5);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.AdapterNotAllowed.selector, attacker));
        vault.approveBorrowDelegation(address(sink), attacker, 5);
        vm.prank(owner);
        vault.approveBorrowDelegation(address(sink), address(v1), 5);
        assertEq(sink.delegatee(), address(v1));
        assertEq(sink.amount(), 5);
        assertEq(sink.caller(), address(vault));
    }

    // ---------------------------------------------------------------------------------------------
    // openTake
    // ---------------------------------------------------------------------------------------------

    function test_openTake_recordsRoutesAndEntryValue() public {
        _open(TAKE);
        (TakeVault.TakeStatus status, address rule, uint64 openedAt, uint256 entryValue, bool complete, uint8 mask, uint256 routes) = vault.takeInfo(TAKE);
        assertEq(uint8(status), uint8(TakeVault.TakeStatus.Open));
        assertEq(rule, address(0));
        assertEq(openedAt, T0);
        // 10,000 WHBAR at $0.10 plus 5,000 USDC at $1.00, scaled 1e18.
        assertEq(entryValue, 6_000e18);
        assertTrue(complete);
        assertEq(mask, 0);
        assertEq(routes, 1);
        (address adapter, bytes memory path, uint16 slippage) = vault.routeOf(TAKE, 0);
        assertEq(adapter, address(v1));
        assertEq(path, abi.encodePacked(address(whbar), address(usdc)));
        assertEq(slippage, 100);
        (uint256 nav, bool navComplete) = vault.navValue();
        assertEq(nav, 6_000e18);
        assertTrue(navComplete);
    }

    function test_openTake_entryValue_isLowerBound_whenAFeedIsStale() public {
        vm.warp(T0 + 7200);
        usdcFeed.push(100_000_000); // usdc fresh, whbar stale
        _open(TAKE);
        (,,, uint256 entryValue, bool complete,,) = vault.takeInfo(TAKE);
        assertEq(entryValue, 5_000e18);
        assertFalse(complete);
    }

    function test_openTake_emptyRoutes() public {
        vm.prank(operator);
        vault.openTake(TAKE, new ExitRoute[](0));
        (TakeVault.TakeStatus status,,,,,, uint256 routes) = vault.takeInfo(TAKE);
        assertEq(uint8(status), uint8(TakeVault.TakeStatus.Open));
        assertEq(routes, 0);
    }

    function test_openTake_rejects() public {
        vm.prank(attacker);
        vm.expectRevert(TakeVault.NotOperator.selector);
        vault.openTake(TAKE, _routes(address(v1), 100));
        vm.prank(owner);
        vm.expectRevert(TakeVault.NotOperator.selector);
        vault.openTake(TAKE, _routes(address(v1), 100));
        vm.startPrank(operator);
        vm.expectRevert(TakeVault.ZeroTakeId.selector);
        vault.openTake(bytes32(0), _routes(address(v1), 100));
        vault.openTake(TAKE, _routes(address(v1), 100));
        vm.expectRevert(abi.encodeWithSelector(TakeVault.TakeExists.selector, TAKE));
        vault.openTake(TAKE, _routes(address(v1), 100));
        vm.stopPrank();
    }

    function test_openTake_rejects_badRoutes() public {
        ExitRoute[] memory exits = _routes(address(v1), 100);
        vm.startPrank(operator);

        exits[0].adapter = attacker; // not allowlisted
        vm.expectRevert(abi.encodeWithSelector(TakeVault.BadRoute.selector, 0));
        vault.openTake(TAKE, exits);

        exits[0].adapter = address(v1);
        exits[0].maxSlippageBps = 10_001;
        vm.expectRevert(abi.encodeWithSelector(TakeVault.BadRoute.selector, 0));
        vault.openTake(TAKE, exits);

        exits[0].maxSlippageBps = 100;
        exits[0].path = hex"1234";
        vm.expectRevert(abi.encodeWithSelector(TakeVault.BadRoute.selector, 0));
        vault.openTake(TAKE, exits);

        exits[0].path = abi.encodePacked(address(whbar), address(whbar)); // same token
        vm.expectRevert(abi.encodeWithSelector(TakeVault.BadRoute.selector, 0));
        vault.openTake(TAKE, exits);

        exits[0].path = abi.encodePacked(address(0), address(usdc)); // native is not a path token
        vm.expectRevert(abi.encodeWithSelector(TakeVault.BadRoute.selector, 0));
        vault.openTake(TAKE, exits);

        exits[0].path = abi.encodePacked(address(whbar), address(0));
        vm.expectRevert(abi.encodeWithSelector(TakeVault.BadRoute.selector, 0));
        vault.openTake(TAKE, exits);
        vm.stopPrank();
    }

    function test_openTake_rejects_tooManyRoutes() public {
        ExitRoute[] memory exits = new ExitRoute[](9);
        for (uint256 i = 0; i < 9; i++) exits[i] = _routes(address(v1), 100)[0];
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.TooManyRoutes.selector, 9));
        vault.openTake(TAKE, exits);
    }

    // ---------------------------------------------------------------------------------------------
    // execute
    // ---------------------------------------------------------------------------------------------

    function test_execute_swapThroughAdapter_accountsAndEmits() public {
        _open(TAKE);
        uint256 usdcBefore = usdc.balanceOf(address(vault));
        _swap(TAKE, 100e8);
        assertEq(whbar.balanceOf(address(vault)), 10_000e8 - 100e8);
        uint256 got = usdc.balanceOf(address(vault)) - usdcBefore;
        assertEq(got, 100e8 / 1000 * 9970 / 10_000); // 30 bps impact
        assertEq(vault.held(TAKE, address(usdc)), got);
        assertEq(vault.spentToday(address(whbar)), 100e8);
        assertEq(whbar.allowance(address(vault), address(v1)), 0, "allowance reset");
        assertEq(whbar.balanceOf(address(v1)), 0, "adapter keeps nothing");
        assertEq(usdc.balanceOf(address(v1)), 0);
    }

    function test_execute_heldIsDecrementedWhenSpent() public {
        _open(TAKE);
        _swap(TAKE, 100e8);
        uint256 got = vault.held(TAKE, address(usdc));
        vm.prank(operator);
        vault.execute(TAKE, address(v1), _swapData(address(usdc), got, address(whbar), 1));
        assertEq(vault.held(TAKE, address(usdc)), 0);
        assertGt(vault.held(TAKE, address(whbar)), 0);
    }

    function test_execute_nativeIn_sendsValueAndChecksOutput() public {
        vm.prank(owner);
        vault.setLimits(address(0), 50e8, 50e8);
        _open(TAKE);
        uint256 nativeBefore = address(vault).balance;
        vm.prank(operator);
        vault.execute(
            TAKE, address(v1), abi.encodeCall(SaucerSwapV1Adapter.swapExactIn, (address(0), 10e8, address(usdc), 1, abi.encodePacked(address(whbar), address(usdc)), block.timestamp + 600))
        );
        assertEq(nativeBefore - address(vault).balance, 10e8);
        assertEq(vault.spentToday(address(0)), 10e8);
        assertEq(vault.held(TAKE, address(usdc)), 10e8 / 1000 * 9970 / 10_000);
    }

    function test_execute_nativeOut_isRequiredToArrive() public {
        _open(TAKE);
        uint256 nativeBefore = address(vault).balance;
        vm.prank(operator);
        vault.execute(
            TAKE, address(v1), abi.encodeCall(SaucerSwapV1Adapter.swapExactIn, (address(usdc), 100e6, address(0), 1, abi.encodePacked(address(usdc), address(whbar)), block.timestamp + 600))
        );
        // 100 USDC at rate 1000 -> 1e8 raw * 0.997 tinybars
        assertGt(address(vault).balance, nativeBefore);
    }

    function test_execute_rejects_notOperator() public {
        _open(TAKE);
        bytes memory data = _swapData(address(whbar), 1e8, address(usdc), 1);
        vm.prank(attacker);
        vm.expectRevert(TakeVault.NotOperator.selector);
        vault.execute(TAKE, address(v1), data);
        vm.prank(owner);
        vm.expectRevert(TakeVault.NotOperator.selector);
        vault.execute(TAKE, address(v1), data);
    }

    function test_execute_rejects_takeNotOpen_and_adapterNotAllowed_and_badData() public {
        bytes memory data = _swapData(address(whbar), 1e8, address(usdc), 1);
        vm.startPrank(operator);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.TakeNotOpen.selector, TAKE));
        vault.execute(TAKE, address(v1), data);
        vault.openTake(TAKE, _routes(address(v1), 100));
        vm.expectRevert(abi.encodeWithSelector(TakeVault.AdapterNotAllowed.selector, attacker));
        vault.execute(TAKE, attacker, data);
        vm.expectRevert(TakeVault.BadAdapterData.selector);
        vault.execute(TAKE, address(v1), hex"deadbeef");
        vm.stopPrank();
    }

    function test_execute_rejects_zeroAmountForToken() public {
        _open(TAKE);
        vm.prank(operator);
        vm.expectRevert(TakeVault.ZeroAmount.selector);
        vault.execute(TAKE, address(scripted), _scripted(address(whbar), 0, address(usdc), 1));
    }

    function test_execute_noSpendCall_isAllowed() public {
        _open(TAKE);
        vm.prank(operator);
        vault.execute(TAKE, address(scripted), _scripted(address(0), 0, address(usdc), 7e6));
        assertEq(vault.held(TAKE, address(usdc)), 7e6);
        assertEq(vault.spentToday(address(0)), 0);
    }

    function test_execute_limits_perTx() public {
        _open(TAKE);
        bytes memory data = _swapData(address(whbar), 1_001e8, address(usdc), 1);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.PerTxLimit.selector, address(whbar), 1_001e8, 1_000e8));
        vault.execute(TAKE, address(v1), data);
        _swap(TAKE, 1_000e8); // exactly the cap passes
    }

    function test_execute_limits_perDay_and_resetsNextDay() public {
        _open(TAKE);
        _swap(TAKE, 1_000e8);
        _swap(TAKE, 1_000e8);
        bytes memory data = _swapData(address(whbar), 1e8, address(usdc), 1);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.PerDayLimit.selector, address(whbar), 2_001e8, 2_000e8));
        vault.execute(TAKE, address(v1), data);
        assertEq(vault.spentToday(address(whbar)), 2_000e8);
        vm.warp(((T0 / 1 days) + 1) * 1 days);
        assertEq(vault.spentToday(address(whbar)), 0, "new UTC day");
        feedsRefresh();
        _swap(TAKE, 1_000e8);
    }

    function feedsRefresh() internal {
        hbarFeed.push(10_000_000);
        usdcFeed.push(100_000_000);
    }

    function test_execute_limits_notSetMeansCannotSpend() public {
        _open(TAKE);
        sauce.mint(address(vault), 100e6);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.LimitNotSet.selector, address(sauce)));
        vault.execute(TAKE, address(scripted), _scripted(address(sauce), 1e6, address(usdc), 1));
        vm.prank(owner);
        vault.setLimits(address(whbar), 0, 0); // owner can switch a token off again
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.LimitNotSet.selector, address(whbar)));
        vault.execute(TAKE, address(scripted), _scripted(address(whbar), 1e8, address(usdc), 1));
    }

    function test_execute_bubblesAdapterRevert() public {
        _open(TAKE);
        scripted.setMode(ScriptedAdapter.Mode.Revert, address(0));
        vm.prank(operator);
        vm.expectRevert(bytes("scripted revert"));
        vault.execute(TAKE, address(scripted), _scripted(address(whbar), 1e8, address(usdc), 1));
        assertEq(whbar.allowance(address(vault), address(scripted)), 0);
        assertEq(vault.spentToday(address(whbar)), 0, "limit usage reverted with the call");
    }

    function test_execute_rejects_outputNotReturnedToVault() public {
        _open(TAKE);
        scripted.setMode(ScriptedAdapter.Mode.OutputElsewhere, attacker);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.NoOutput.selector, address(usdc)));
        vault.execute(TAKE, address(scripted), _scripted(address(whbar), 100e8, address(usdc), 5e6));
        assertEq(usdc.balanceOf(attacker), 0, "the revert undid the mint");
    }

    function test_execute_resetsLeftoverAllowance() public {
        _open(TAKE);
        scripted.setMode(ScriptedAdapter.Mode.PullHalf, address(0));
        vm.prank(operator);
        vault.execute(TAKE, address(scripted), _scripted(address(whbar), 100e8, address(usdc), 5e6));
        assertEq(whbar.allowance(address(vault), address(scripted)), 0);
        assertEq(whbar.balanceOf(address(vault)), 10_000e8 - 50e8, "only half was pulled");
    }

    function test_execute_rejects_reentrancy() public {
        _open(TAKE);
        scripted.setMode(ScriptedAdapter.Mode.Reenter, address(0));
        scripted.setVault(vault, TAKE);
        vm.prank(operator);
        vm.expectRevert(TakeVault.NotOperator.selector); // the adapter is not the operator, so the nested call dies even before the lock
        vault.execute(TAKE, address(scripted), _scripted(address(whbar), 1e8, address(usdc), 1));
    }

    function test_execute_rejects_reentrancy_fromOperatorContract() public {
        ReenteringOperator op = new ReenteringOperator(vault, scripted, TAKE);
        vm.prank(owner);
        vault.setOperator(address(op));
        op.open(_routes(address(v1), 100));
        vm.expectRevert(TakeVault.Reentrant.selector);
        op.run(_scripted(address(whbar), 1e8, address(usdc), 1e6));
    }

    function test_execute_overSpend_isDetected() public {
        RogueToken rogue = new RogueToken();
        rogue.mint(address(vault), 1_000e6);
        vm.prank(owner);
        vault.setLimits(address(rogue), 100e6, 100e6);
        _open(TAKE);
        rogue.setVictim(address(vault), 50e6); // takes 50 more than the approved amount on the pull
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.OverSpent.selector, 150e6, 100e6));
        vault.execute(TAKE, address(scripted), _scripted(address(rogue), 100e6, address(usdc), 1e6));
    }

    function test_execute_cannotUseAnotherTakesOrClosedTake() public {
        _open(TAKE);
        bytes memory data = _swapData(address(whbar), 1e8, address(usdc), 1);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.TakeNotOpen.selector, TAKE2));
        vault.execute(TAKE2, address(v1), data);
    }

    // ---------------------------------------------------------------------------------------------
    // Rule registration
    // ---------------------------------------------------------------------------------------------

    function _approvedRule(bytes32 takeId) internal returns (MockRule rule) {
        rule = new MockRule(takeId, vault);
        vm.prank(owner);
        vault.approveRuleTemplate(address(rule).codehash, true);
    }

    function test_registerRule() public {
        _open(TAKE);
        MockRule rule = _approvedRule(TAKE);
        vm.prank(operator);
        vault.registerRule(TAKE, address(rule));
        (, address registered,,,,,) = vault.takeInfo(TAKE);
        assertEq(registered, address(rule));
    }

    function test_registerRule_rejects() public {
        MockRule rule = _approvedRule(TAKE);
        vm.prank(attacker);
        vm.expectRevert(TakeVault.NotOperator.selector);
        vault.registerRule(TAKE, address(rule));
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.TakeNotOpen.selector, TAKE));
        vault.registerRule(TAKE, address(rule));

        _open(TAKE);
        vm.startPrank(operator);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.NotAContract.selector, attacker));
        vault.registerRule(TAKE, attacker);
        ReenteringOperator other = new ReenteringOperator(vault, scripted, TAKE); // code that was never approved
        vm.expectRevert(abi.encodeWithSelector(TakeVault.RuleTemplateNotApproved.selector, address(other).codehash));
        vault.registerRule(TAKE, address(other));

        rule.setTake(TAKE2); // approved code, wrong take
        vm.expectRevert(abi.encodeWithSelector(TakeVault.RuleTakeMismatch.selector, TAKE, TAKE2));
        vault.registerRule(TAKE, address(rule));
        rule.setTake(TAKE);
        vault.registerRule(TAKE, address(rule));
        vm.expectRevert(abi.encodeWithSelector(TakeVault.RuleAlreadyRegistered.selector, TAKE));
        vault.registerRule(TAKE, address(rule));
        vm.stopPrank();
    }

    function test_registerRule_revokedTemplate() public {
        _open(TAKE);
        MockRule rule = _approvedRule(TAKE);
        vm.prank(owner);
        vault.approveRuleTemplate(address(rule).codehash, false);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.RuleTemplateNotApproved.selector, address(rule).codehash));
        vault.registerRule(TAKE, address(rule));
    }

    // ---------------------------------------------------------------------------------------------
    // Exit
    // ---------------------------------------------------------------------------------------------

    function _scriptedRoute(uint16 slippage) internal view returns (ExitRoute[] memory exits) {
        exits = new ExitRoute[](1);
        exits[0] = ExitRoute({adapter: address(scripted), path: abi.encodePacked(address(whbar), address(usdc)), maxSlippageBps: slippage});
    }

    function test_exit_throughV1_usesCommittedRoute_and_onChainMinOut() public {
        _open(TAKE);
        vm.prank(operator);
        vault.execute(TAKE, address(scripted), _scripted(address(0), 0, address(whbar), 50e8));
        uint256 usdcBefore = usdc.balanceOf(address(vault));
        vm.prank(operator);
        vault.exit(TAKE, 3);
        (TakeVault.TakeStatus status,,,,, uint8 mask,) = vault.takeInfo(TAKE);
        assertEq(uint8(status), uint8(TakeVault.TakeStatus.Exited));
        assertEq(mask, 1);
        assertEq(whbar.balanceOf(address(vault)), 10_000e8 - 0, "sold the held 50 WHBAR");
        // 50 WHBAR = $5 -> 4.97 USDC after the 30 bps impact; floor was 99% of fair 5 USDC
        uint256 got = usdc.balanceOf(address(vault)) - usdcBefore;
        assertEq(got, 50e8 / 1000 * 9970 / 10_000);
        assertEq(vault.held(TAKE, address(whbar)), 0);
        assertEq(vault.held(TAKE, address(usdc)), got);
    }

    function test_exit_minOut_isComputedOnChain_from_theFeeds() public {
        _openScriptedTake();
        vm.prank(operator);
        vault.execute(TAKE, address(scripted), _scripted(address(0), 0, address(whbar), 1_000e8));
        scripted.setExit(1, 1000, false, false, false);
        vm.prank(owner);
        vault.exit(TAKE, 1);
        // fair = 1,000 WHBAR * $0.10 / $1 = 100 USDC = 100e6; 100 bps slippage -> 99e6
        assertEq(scripted.lastMinOut(), 99e6);
        assertEq(scripted.lastAmountIn(), 1_000e8);
        assertEq(scripted.lastTokenIn(), address(whbar));
        assertEq(scripted.lastTokenOut(), address(usdc));
        assertEq(scripted.lastPath(), abi.encodePacked(address(whbar), address(usdc)));
        assertEq(scripted.lastMinOut(), vault.previewMinOut(address(whbar), address(usdc), 1_000e8, 100));
    }

    function test_exit_minOut_followsThePriceAtExitTime() public {
        _openScriptedTake();
        vm.prank(operator);
        vault.execute(TAKE, address(scripted), _scripted(address(0), 0, address(whbar), 1_000e8));
        hbarFeed.push(5_000_000); // HBAR halves to $0.05
        scripted.setExit(1, 2000, false, false, false);
        vm.prank(owner);
        vault.exit(TAKE, 1);
        assertEq(scripted.lastMinOut(), 49_500_000);
    }

    function _openScriptedTake() internal {
        vm.prank(operator);
        vault.openTake(TAKE, _scriptedRoute(100));
    }

    function test_exit_authorization() public {
        _open(TAKE);
        vm.prank(attacker);
        vm.expectRevert(TakeVault.NotAuthorized.selector);
        vault.exit(TAKE, 1);
        vm.prank(owner);
        vault.exit(TAKE, 1);

        _open(TAKE2);
        vm.prank(operator);
        vault.exit(TAKE2, 1);
    }

    function test_exit_rejects_takeNotOpen_and_twice() public {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.TakeNotOpen.selector, TAKE));
        vault.exit(TAKE, 1);
        _open(TAKE);
        vm.prank(owner);
        vault.exit(TAKE, 1);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.TakeNotOpen.selector, TAKE));
        vault.exit(TAKE, 1);
    }

    function test_exit_noHoldings_marksRoutesDone() public {
        _open(TAKE);
        vm.prank(owner);
        vault.exit(TAKE, 1);
        (TakeVault.TakeStatus status,,,,, uint8 mask,) = vault.takeInfo(TAKE);
        assertEq(uint8(status), uint8(TakeVault.TakeStatus.Exited));
        assertEq(mask, 1);
    }

    function test_exit_byRegisteredRule_onlyWhenTriggered() public {
        _openScriptedTake();
        MockRule rule = _approvedRule(TAKE);
        vm.prank(operator);
        vault.registerRule(TAKE, address(rule));

        vm.expectRevert(TakeVault.RuleNotTriggered.selector);
        rule.poke();

        rule.set(true, 7);
        rule.poke();
        (TakeVault.TakeStatus status,,,,,,) = vault.takeInfo(TAKE);
        assertEq(uint8(status), uint8(TakeVault.TakeStatus.Exited));
    }

    function test_exit_rule_cannotExitAnotherTake() public {
        _openScriptedTake();
        vm.prank(operator);
        vault.openTake(TAKE2, _scriptedRoute(100));
        MockRule rule = _approvedRule(TAKE);
        vm.prank(operator);
        vault.registerRule(TAKE, address(rule));
        rule.set(true, 1);
        vm.prank(address(rule));
        vm.expectRevert(TakeVault.NotAuthorized.selector);
        vault.exit(TAKE2, 1);
        // its own take still works
        vm.prank(address(rule));
        vault.exit(TAKE, 1);
    }

    function test_exit_unregisteredRule_isRejected_even_ifApprovedAndTriggered() public {
        _open(TAKE);
        MockRule rule = _approvedRule(TAKE);
        rule.set(true, 1);
        vm.prank(address(rule));
        vm.expectRevert(TakeVault.NotAuthorized.selector);
        vault.exit(TAKE, 1);
    }

    function test_exit_routeFails_onStaleOracle_takeStaysOpen_retrySucceeds() public {
        _openScriptedTake();
        vm.prank(operator);
        vault.execute(TAKE, address(scripted), _scripted(address(0), 0, address(whbar), 100e8));
        scripted.setExit(1, 1000, false, false, false);
        vm.warp(T0 + 7200); // both feeds older than 3600 s
        vm.prank(owner);
        vault.exit(TAKE, 1);
        (TakeVault.TakeStatus status,,,,, uint8 mask,) = vault.takeInfo(TAKE);
        assertEq(uint8(status), uint8(TakeVault.TakeStatus.Open));
        assertEq(mask, 0);
        assertEq(scripted.calls(), 1, "only the setup call, the adapter was never asked to exit");

        feedsRefresh();
        vm.prank(owner);
        vault.exit(TAKE, 1);
        (status,,,,, mask,) = vault.takeInfo(TAKE);
        assertEq(uint8(status), uint8(TakeVault.TakeStatus.Exited));
        assertEq(mask, 1);
    }

    function test_exit_routeFails_onAdapterRevert_and_belowMin() public {
        _openScriptedTake();
        vm.prank(operator);
        vault.execute(TAKE, address(scripted), _scripted(address(0), 0, address(whbar), 100e8));

        scripted.setExit(1, 1000, true, false, false);
        vm.prank(owner);
        vault.exit(TAKE, 1);
        (TakeVault.TakeStatus status,,,,,,) = vault.takeInfo(TAKE);
        assertEq(uint8(status), uint8(TakeVault.TakeStatus.Open));

        scripted.setExit(1, 1000, false, true, false); // delivers half of minOut
        vm.prank(owner);
        vault.exit(TAKE, 1);
        (status,,,,,,) = vault.takeInfo(TAKE);
        assertEq(uint8(status), uint8(TakeVault.TakeStatus.Open), "the below-min delivery was rolled back");
        assertEq(whbar.allowance(address(vault), address(scripted)), 0);
        assertEq(vault.held(TAKE, address(whbar)), 100e8);

        scripted.setExit(1, 1000, false, false, false);
        vm.prank(owner);
        vault.exit(TAKE, 1);
        (status,,,,,,) = vault.takeInfo(TAKE);
        assertEq(uint8(status), uint8(TakeVault.TakeStatus.Exited));
    }

    function test_exit_adapterRemovedByOwner_routeFails() public {
        _openScriptedTake();
        vm.prank(operator);
        vault.execute(TAKE, address(scripted), _scripted(address(0), 0, address(whbar), 100e8));
        vm.prank(owner);
        vault.setAdapter(address(scripted), false);
        vm.prank(owner);
        vault.exit(TAKE, 1);
        (TakeVault.TakeStatus status,,,,,,) = vault.takeInfo(TAKE);
        assertEq(uint8(status), uint8(TakeVault.TakeStatus.Open));
        assertEq(scripted.lastAmountIn(), 0, "never called");
    }

    function test_exit_twoRoutes_partialThenComplete() public {
        ExitRoute[] memory exits = new ExitRoute[](2);
        exits[0] = ExitRoute({adapter: address(scripted), path: abi.encodePacked(address(whbar), address(usdc)), maxSlippageBps: 100});
        exits[1] = ExitRoute({adapter: address(scripted), path: abi.encodePacked(address(sauce), address(usdc)), maxSlippageBps: 100});
        vm.prank(owner);
        vault.setFeed(address(sauce), address(sauceFeed), 3600);
        vm.startPrank(operator);
        vault.openTake(TAKE, exits);
        vault.execute(TAKE, address(scripted), _scripted(address(0), 0, address(whbar), 100e8));
        vault.execute(TAKE, address(scripted), _scripted(address(0), 0, address(sauce), 100e6));
        vm.stopPrank();
        scripted.setExit(1, 1000, false, false, false);

        // Only the SAUCE feed goes stale: route 0 (WHBAR) succeeds, route 1 fails.
        vm.warp(T0 + 4000);
        hbarFeed.push(10_000_000);
        usdcFeed.push(100_000_000);
        vm.prank(owner);
        vault.exit(TAKE, 1);
        (TakeVault.TakeStatus status,,,,, uint8 mask,) = vault.takeInfo(TAKE);
        assertEq(uint8(status), uint8(TakeVault.TakeStatus.Open));
        assertEq(mask, 1, "route 0 done");

        sauceFeed.push(5_000_000);
        scripted.setExit(1, 20, false, false, false); // 100e6 SAUCE at $0.05 = $5 = 5e6 USDC
        vm.prank(owner);
        vault.exit(TAKE, 1);
        (status,,,,, mask,) = vault.takeInfo(TAKE);
        assertEq(uint8(status), uint8(TakeVault.TakeStatus.Exited));
        assertEq(mask, 3);
    }

    function test_exit_isExemptFromLimits_and_worksWhilePaused() public {
        _openScriptedTake();
        vm.prank(operator);
        vault.execute(TAKE, address(scripted), _scripted(address(0), 0, address(whbar), 3_000e8)); // held above perTx
        scripted.setExit(1, 1000, false, false, false);
        vm.prank(owner);
        vault.setPaused(true);
        vm.prank(operator);
        vault.exit(TAKE, 1);
        (TakeVault.TakeStatus status,,,,,,) = vault.takeInfo(TAKE);
        assertEq(uint8(status), uint8(TakeVault.TakeStatus.Exited));
        assertEq(scripted.lastAmountIn(), 3_000e8);
        assertEq(vault.spentToday(address(whbar)), 0, "exit does not use the daily limit");
    }

    function test_exit_sellsAtMostWhatTheVaultStillHolds() public {
        _openScriptedTake();
        vm.prank(operator);
        vault.execute(TAKE, address(scripted), _scripted(address(0), 0, address(whbar), 100_000e8));
        vm.prank(owner);
        vault.withdraw(address(whbar), 105_000e8); // the owner pulls funds out: the take's recorded holding is now above the balance
        scripted.setExit(1, 1000, false, false, false);
        vm.prank(owner);
        vault.exit(TAKE, 1);
        assertEq(scripted.lastAmountIn(), 5_000e8);
    }

    function test_exit_rejects_reentrancy() public {
        _openScriptedTake();
        vm.prank(operator);
        vault.execute(TAKE, address(scripted), _scripted(address(0), 0, address(whbar), 100e8));
        scripted.setVault(vault, TAKE);
        scripted.setExit(1, 1000, false, false, true);
        vm.prank(owner);
        vault.exit(TAKE, 1); // the nested exit reverts inside the route, which is caught as a failed route
        (TakeVault.TakeStatus status,,,,,,) = vault.takeInfo(TAKE);
        assertEq(uint8(status), uint8(TakeVault.TakeStatus.Open));
    }

    function test_exitRoute_isSelfCallOnly() public {
        _open(TAKE);
        vm.prank(owner);
        vm.expectRevert(TakeVault.NotSelf.selector);
        vault.exitRoute(TAKE, 0);
    }

    function test_exit_noRoutes_exitsImmediately() public {
        vm.prank(operator);
        vault.openTake(TAKE, new ExitRoute[](0));
        vm.prank(owner);
        vault.exit(TAKE, 2);
        (TakeVault.TakeStatus status,,,,,,) = vault.takeInfo(TAKE);
        assertEq(uint8(status), uint8(TakeVault.TakeStatus.Exited));
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    function test_previewMinOut_reverts_withoutPrice() public {
        vm.expectRevert(abi.encodeWithSelector(TakeVault.PriceUnavailable.selector, address(sauce)));
        vault.previewMinOut(address(whbar), address(sauce), 1e8, 100);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.PriceUnavailable.selector, address(sauce)));
        vault.previewMinOut(address(sauce), address(whbar), 1e8, 100);
    }

    function test_previewMinOut_revertsOnDust() public {
        vm.expectRevert(TakeVault.ZeroMinOut.selector);
        vault.previewMinOut(address(whbar), address(usdc), 1, 100);
    }

    function test_priceChecks_eachFailureMode() public {
        uint256 amount = 1_000e8;
        // negative answer
        hbarFeed.setRaw(5, -1, block.timestamp, 5);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.PriceUnavailable.selector, address(whbar)));
        vault.previewMinOut(address(whbar), address(usdc), amount, 100);
        // incomplete round
        hbarFeed.setRaw(5, 10_000_000, block.timestamp, 4);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.PriceUnavailable.selector, address(whbar)));
        vault.previewMinOut(address(whbar), address(usdc), amount, 100);
        // updatedAt ahead of now
        hbarFeed.setRaw(5, 10_000_000, block.timestamp + 1, 5);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.PriceUnavailable.selector, address(whbar)));
        vault.previewMinOut(address(whbar), address(usdc), amount, 100);
        // never updated
        hbarFeed.setRaw(5, 10_000_000, 0, 5);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.PriceUnavailable.selector, address(whbar)));
        vault.previewMinOut(address(whbar), address(usdc), amount, 100);
        // exactly the maximum age is still fresh; one second more is not
        hbarFeed.setRaw(5, 10_000_000, block.timestamp - 3600, 5);
        assertEq(vault.previewMinOut(address(whbar), address(usdc), amount, 100), 99e6);
        hbarFeed.setRaw(5, 10_000_000, block.timestamp - 3601, 5);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.PriceUnavailable.selector, address(whbar)));
        vault.previewMinOut(address(whbar), address(usdc), amount, 100);
        // a feed that reverts
        hbarFeed.setRaw(5, 10_000_000, block.timestamp, 5);
        hbarFeed.setReverts(true);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.PriceUnavailable.selector, address(whbar)));
        vault.previewMinOut(address(whbar), address(usdc), amount, 100);
        (uint256 nav, bool complete) = vault.navValue();
        assertFalse(complete);
        assertEq(nav, 5_000e18);
    }
}

/// @dev An owner that cannot receive native HBAR.
contract NoReceive {}

/// @dev Records the call the vault makes to a debt token.
contract DelegationSink {
    address public delegatee;
    uint256 public amount;
    address public caller;

    function approveDelegation(address delegatee_, uint256 amount_) external {
        delegatee = delegatee_;
        amount = amount_;
        caller = msg.sender;
    }
}

/// @dev A contract operator that the adapter calls back into mid-`execute`, so the nested vault call comes from the operator itself.
contract ReenteringOperator {
    TakeVault internal vault;
    ScriptedAdapter internal adapter;
    bytes32 internal takeId;
    bytes internal data;

    constructor(TakeVault vault_, ScriptedAdapter adapter_, bytes32 takeId_) {
        vault = vault_;
        adapter = adapter_;
        takeId = takeId_;
    }

    function open(ExitRoute[] calldata exits) external {
        vault.openTake(takeId, exits);
    }

    function run(bytes memory data_) external {
        data = data_;
        adapter.setMode(ScriptedAdapter.Mode.Reenter, address(0));
        adapter.setCallback(address(this));
        vault.execute(takeId, address(adapter), data_);
    }

    function callback() external {
        vault.execute(takeId, address(adapter), data);
    }
}
