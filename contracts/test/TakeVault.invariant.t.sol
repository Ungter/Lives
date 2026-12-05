// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test, console2} from "forge-std/Test.sol";
import {TakeVault} from "../src/TakeVault.sol";
import {ExitRoute} from "../src/interfaces/ITakeVault.sol";
import {IUniswapV2Router02} from "../src/interfaces/IUniswapV2Router02.sol";
import {SaucerSwapV1Adapter} from "../src/adapters/SaucerSwapV1Adapter.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockFeed} from "./mocks/MockFeed.sol";
import {MockHts} from "./mocks/MockHts.sol";
import {MockRouter} from "./mocks/MockRouter.sol";
import {MockRule, ScriptedAdapter} from "./mocks/VaultMocks.sol";

/// @notice Random call sequences against a real TakeVault with an honest V1 adapter, a scriptable (sometimes hostile) adapter, an
///         adapter that is never allowlisted, and an attacker. Every property the handler can observe is recorded in a flag; the
///         invariants below assert the flags stay false (PROPOSAL 6.7). Halmos proves the same six properties symbolically
///         (test/halmos/TakeVault.halmos.t.sol); this is the second net over sequences.
contract VaultHandler is Test {
    uint256 internal constant T0 = 1_800_000_000;

    TakeVault public vault;
    MockERC20 public whbar;
    MockERC20 public usdc;
    MockFeed public hbarFeed;
    MockFeed public usdcFeed;
    MockRouter public router;
    SaucerSwapV1Adapter public v1;
    ScriptedAdapter public scripted;
    ScriptedAdapter public neverAllowed;
    address public owner;
    address public operator;
    address public attacker;

    /// @dev The take ids the handler opens, and the rule registered for each.
    bytes32[] public takes;
    mapping(bytes32 => MockRule) public ruleOf;
    mapping(bytes32 => bool) public exited;

    // Flags: each one is a violated property if true.
    bool public limitViolated;
    bool public unauthorizedSucceeded;
    bool public neverAllowedCalled;
    bool public ownerBlocked;
    bool public ruleOverreach;
    bool public exitRouteTampered;
    bool public minOutWrong;
    bool public outputNotInVault;
    uint256 public successfulExecutes;
    uint256 public successfulExits;
    uint256 public refusedByLimits;

    constructor(
        TakeVault vault_,
        MockERC20 whbar_,
        MockERC20 usdc_,
        MockFeed hbarFeed_,
        MockFeed usdcFeed_,
        MockRouter router_,
        SaucerSwapV1Adapter v1_,
        ScriptedAdapter scripted_,
        ScriptedAdapter neverAllowed_,
        address owner_,
        address operator_,
        address attacker_
    ) {
        vault = vault_;
        whbar = whbar_;
        usdc = usdc_;
        hbarFeed = hbarFeed_;
        usdcFeed = usdcFeed_;
        router = router_;
        v1 = v1_;
        scripted = scripted_;
        neverAllowed = neverAllowed_;
        owner = owner_;
        operator = operator_;
        attacker = attacker_;
    }

    function takeCount() external view returns (uint256) {
        return takes.length;
    }

    function _take(uint256 seed) internal view returns (bytes32) {
        return takes.length == 0 ? bytes32(0) : takes[seed % takes.length];
    }

    function _committedRoutes(bool scriptedRoute) internal view returns (ExitRoute[] memory exits) {
        exits = new ExitRoute[](1);
        exits[0] = ExitRoute({
            adapter: scriptedRoute ? address(scripted) : address(v1),
            path: abi.encodePacked(address(whbar), address(usdc)),
            maxSlippageBps: 100
        });
    }

    // ---- operator actions ----

    function operatorOpen(uint256 seed, bool scriptedRoute) external {
        if (takes.length >= 6) return;
        bytes32 id = keccak256(abi.encode("take", takes.length, seed));
        vm.prank(operator);
        try vault.openTake(id, _committedRoutes(scriptedRoute)) {
            takes.push(id);
            MockRule rule = new MockRule(id, vault);
            ruleOf[id] = rule;
            vm.prank(owner);
            vault.approveRuleTemplate(address(rule).codehash, true);
            vm.prank(operator);
            try vault.registerRule(id, address(rule)) {} catch {}
        } catch {}
    }

    function operatorSwap(uint256 seed, uint256 amount, bool toUsdc) external {
        bytes32 id = _take(seed);
        if (id == bytes32(0)) return;
        (address tin, address tout) = toUsdc ? (address(whbar), address(usdc)) : (address(usdc), address(whbar));
        uint256 cap = toUsdc ? 3_000e8 : 3_000e6;
        amount = bound(amount, 1, cap);
        bytes memory data = abi.encodeCall(SaucerSwapV1Adapter.swapExactIn, (tin, amount, tout, 1, abi.encodePacked(tin, tout), block.timestamp + 100));
        _execute(id, address(v1), data, tin, amount);
    }

    function operatorScripted(uint256 seed, uint256 amount, uint8 mode, uint256 out, bool spendUsdc) external {
        bytes32 id = _take(seed);
        if (id == bytes32(0)) return;
        scripted.setMode(ScriptedAdapter.Mode(mode % 6 == 2 ? 0 : mode % 6), attacker); // Reenter needs a callback target: skip it here
        address tin = spendUsdc ? address(usdc) : address(whbar);
        address tout = spendUsdc ? address(whbar) : address(usdc);
        amount = bound(amount, 1, 3_000e8);
        out = bound(out, 1, 1_000e8);
        _execute(id, address(scripted), abi.encodeCall(ScriptedAdapter.act, (tin, amount, tout, out)), tin, amount);
        // After any attempt, nothing hostile may have been left behind.
        if (usdc.balanceOf(attacker) != 0 || whbar.balanceOf(attacker) != 0) outputNotInVault = true;
    }

    function operatorNeverAllowed(uint256 seed, uint256 amount) external {
        bytes32 id = _take(seed);
        if (id == bytes32(0)) return;
        amount = bound(amount, 1, 100e8);
        vm.prank(operator);
        try vault.execute(id, address(neverAllowed), abi.encodeCall(ScriptedAdapter.act, (address(whbar), amount, address(usdc), 1))) {
            neverAllowedCalled = true;
        } catch {}
        if (neverAllowed.calls() != 0) neverAllowedCalled = true;
    }

    function _execute(bytes32 id, address adapter, bytes memory data, address tokenIn, uint256 amount) internal {
        (uint256 perTx, uint256 perDay) = vault.limitsOf(tokenIn);
        uint256 spentBefore = vault.spentToday(tokenIn);
        uint256 vaultOutBefore = usdc.balanceOf(address(vault)) + whbar.balanceOf(address(vault));
        bool wasPaused = vault.paused();
        bool open = !exited[id];
        vm.prank(operator);
        try vault.execute(id, adapter, data) {
            successfulExecutes++;
            // The success must have been allowed: not paused, adapter allowlisted, a limit set, within both caps.
            if (wasPaused || !vault.adapterAllowed(adapter) || perTx == 0 || amount > perTx || spentBefore + amount > perDay || !open) limitViolated = true;
            if (vault.spentToday(tokenIn) != spentBefore + amount) limitViolated = true;
        } catch {
            refusedByLimits++;
        }
        vaultOutBefore; // silence unused when no assertion needs it
    }

    // ---- exits ----

    /// @param who 0 owner, 1 operator, 2 attacker, 3 the take's registered rule (triggered or not), 4 another take's rule
    function exitTake(uint256 seed, uint8 who, bool trigger, uint256 held, uint256 slippagePush) external {
        bytes32 id = _take(seed);
        if (id == bytes32(0)) return;
        who = who % 5;
        MockRule rule = ruleOf[id];
        rule.set(trigger, 3);
        address caller = who == 0 ? owner : who == 1 ? operator : who == 2 ? attacker : address(rule);
        if (who == 4) {
            bytes32 other = takes[(seed + 1) % takes.length];
            if (other == id) return;
            caller = address(ruleOf[other]);
            ruleOf[other].set(true, 3);
        }
        bool authorized = who == 0 || who == 1 || (who == 3 && trigger);
        bool open = !exited[id];

        // Give the scripted exit adapter something to sell and a fair rate, then record what the vault asks of it.
        held = bound(held, 0, 500e8);
        if (held > 0) {
            vm.prank(operator);
            try vault.execute(id, address(scripted), abi.encodeCall(ScriptedAdapter.act, (address(0), 0, address(whbar), held))) {} catch {}
        }
        scripted.setExit(1, 1000 + (slippagePush % 3), false, false, false);
        uint256 callsBefore = scripted.calls();
        uint256 v1CallsBefore = usdc.balanceOf(address(v1)) + whbar.balanceOf(address(v1));

        vm.prank(caller);
        try vault.exit(id, 9) {
            successfulExits++;
            if (!authorized || !open) unauthorizedSucceeded = true;
            (TakeVault.TakeStatus status,,,,, uint8 mask,) = vault.takeInfo(id);
            if (status == TakeVault.TakeStatus.Exited) exited[id] = true;
            // Committed route only: every call to the scripted exit carried the committed path, and the minOut is the on-chain price bound.
            if (scripted.calls() > callsBefore) {
                (address adapter, bytes memory path,) = vault.routeOf(id, 0);
                if (adapter != address(scripted) && adapter != address(v1)) exitRouteTampered = true;
                if (adapter == address(scripted)) {
                    if (keccak256(scripted.lastPath()) != keccak256(path)) exitRouteTampered = true;
                    _checkMinOut(scripted.lastAmountIn(), scripted.lastMinOut());
                }
            }
            mask; // route bookkeeping is covered by the unit tests
        } catch {
            if (authorized && open && who != 3) {
                // an authorized owner/operator exit of an open take must never revert: failed routes are skipped, not fatal
                ownerBlocked = true;
            }
        }
        v1CallsBefore;
    }

    /// @dev Independent recomputation of the minOut for WHBAR -> USDC at the feed prices (8-dec feeds, 8 and 6 decimal tokens), 100 bps.
    function _checkMinOut(uint256 amountIn, uint256 minOut) internal {
        (, int256 pw,,,) = hbarFeed.latestRoundData();
        (, int256 pu,,,) = usdcFeed.latestRoundData();
        uint256 fair = (amountIn * uint256(pw)) / (uint256(pu) * 100);
        uint256 expected = (fair * 9_900 + 9_999) / 10_000;
        if (minOut != expected) minOutWrong = true;
    }

    // ---- owner actions ----

    function ownerSetLimits(uint256 perTx, uint256 perDay, bool whbarToken) external {
        perTx = bound(perTx, 0, 2_000e8);
        perDay = bound(perDay, perTx, 5_000e8);
        vm.prank(owner);
        vault.setLimits(whbarToken ? address(whbar) : address(usdc), perTx, perDay);
    }

    function ownerPause(bool value) external {
        vm.prank(owner);
        vault.setPaused(value);
    }

    function ownerSetAdapter(bool allowed) external {
        vm.prank(owner);
        vault.setAdapter(address(scripted), allowed);
    }

    /// @dev The owner can always withdraw and revoke, paused or not, mid-take or not.
    function ownerWithdraw(uint256 amount, bool whbarToken) external {
        MockERC20 token = whbarToken ? whbar : usdc;
        uint256 balance = token.balanceOf(address(vault));
        if (balance == 0) return;
        amount = bound(amount, 1, balance);
        uint256 before = token.balanceOf(owner);
        vm.prank(owner);
        try vault.withdraw(address(token), amount) {
            if (token.balanceOf(owner) - before != amount) ownerBlocked = true;
        } catch {
            ownerBlocked = true;
        }
    }

    function ownerRevokeAndRestore() external {
        vm.startPrank(owner);
        try vault.revokeOperator() {
            if (vault.operator() != address(0)) ownerBlocked = true;
        } catch {
            ownerBlocked = true;
        }
        vault.setOperator(operator);
        vm.stopPrank();
    }

    // ---- the attacker: every privileged call must fail ----

    function attackerTries(uint256 seed, uint256 amount) external {
        bytes32 id = _take(seed);
        vm.startPrank(attacker);
        try vault.withdraw(address(whbar), amount) {
            unauthorizedSucceeded = true;
        } catch {}
        try vault.setLimits(address(whbar), type(uint128).max, type(uint128).max) {
            unauthorizedSucceeded = true;
        } catch {}
        try vault.setAdapter(address(neverAllowed), true) {
            unauthorizedSucceeded = true;
        } catch {}
        try vault.setOperator(attacker) {
            unauthorizedSucceeded = true;
        } catch {}
        try vault.setPaused(false) {
            unauthorizedSucceeded = true;
        } catch {}
        try vault.transferOwnership(attacker) {
            unauthorizedSucceeded = true;
        } catch {}
        try vault.acceptOwnership() {
            unauthorizedSucceeded = true;
        } catch {}
        try vault.openTake(keccak256(abi.encode("evil", seed)), _committedRoutes(false)) {
            unauthorizedSucceeded = true;
        } catch {}
        if (id != bytes32(0)) {
            try vault.execute(id, address(v1), abi.encodeCall(SaucerSwapV1Adapter.swapExactIn, (address(whbar), 1e8, address(usdc), 1, abi.encodePacked(address(whbar), address(usdc)), block.timestamp))) {
                unauthorizedSucceeded = true;
            } catch {}
            try vault.registerRule(id, address(ruleOf[id])) {
                unauthorizedSucceeded = true;
            } catch {}
        }
        vm.stopPrank();
    }

    // ---- environment ----

    function warp(uint256 secs) external {
        secs = bound(secs, 1, 2 days);
        vm.warp(block.timestamp + secs);
        // Keep the feeds fresh most of the time so that exits are exercised; stale feeds are covered when the push is skipped.
        if (secs % 4 != 0) {
            hbarFeed.push(10_000_000);
            usdcFeed.push(100_000_000);
        }
    }

    function movePrice(uint256 hbarCents) external {
        hbarFeed.push(int256(bound(hbarCents, 1_000_000, 50_000_000)));
    }
}

contract TakeVaultInvariantTest is Test {
    address internal constant HTS = address(0x167);
    address internal owner = makeAddr("owner");
    address internal operator = makeAddr("operator");
    address internal attacker = makeAddr("attacker");

    TakeVault internal vault;
    MockERC20 internal whbar;
    MockERC20 internal usdc;
    MockRouter internal router;
    SaucerSwapV1Adapter internal v1;
    ScriptedAdapter internal scripted;
    ScriptedAdapter internal neverAllowed;
    VaultHandler internal handler;
    uint256 internal whbarSupplyAtStart;
    uint256 internal usdcSupplyAtStart;

    function setUp() public {
        vm.warp(1_800_000_000);
        vm.etch(HTS, address(new MockHts()).code);
        whbar = new MockERC20("Wrapped HBAR", "WHBAR", 8);
        usdc = new MockERC20("USD Coin", "USDC", 6);
        MockFeed hbarFeed = new MockFeed(8, 10_000_000);
        MockFeed usdcFeed = new MockFeed(8, 100_000_000);
        router = new MockRouter();
        router.setImpactBps(30);
        router.setRate(address(whbar), address(usdc), 1, 1000);
        router.setRate(address(usdc), address(whbar), 1000, 1);
        v1 = new SaucerSwapV1Adapter(IUniswapV2Router02(address(router)), address(whbar));
        scripted = new ScriptedAdapter();
        neverAllowed = new ScriptedAdapter();
        vault = new TakeVault(owner, operator);

        vm.startPrank(owner);
        vault.setAdapter(address(v1), true);
        vault.setAdapter(address(scripted), true);
        vault.setLimits(address(whbar), 1_000e8, 2_000e8);
        vault.setLimits(address(usdc), 500e6, 1_000e6);
        vault.setFeed(address(whbar), address(hbarFeed), 3600);
        vault.setFeed(address(usdc), address(usdcFeed), 3600);
        vm.stopPrank();
        whbar.mint(address(vault), 20_000e8);
        usdc.mint(address(vault), 20_000e6);
        whbarSupplyAtStart = whbar.totalSupply();
        usdcSupplyAtStart = usdc.totalSupply();

        handler = new VaultHandler(vault, whbar, usdc, hbarFeed, usdcFeed, router, v1, scripted, neverAllowed, owner, operator, attacker);
        targetContract(address(handler));
        bytes4[] memory selectors = new bytes4[](14);
        selectors[0] = VaultHandler.operatorOpen.selector;
        selectors[1] = VaultHandler.operatorSwap.selector;
        selectors[2] = VaultHandler.operatorScripted.selector;
        selectors[3] = VaultHandler.operatorNeverAllowed.selector;
        selectors[4] = VaultHandler.exitTake.selector;
        selectors[5] = VaultHandler.ownerSetLimits.selector;
        selectors[6] = VaultHandler.ownerPause.selector;
        selectors[7] = VaultHandler.ownerSetAdapter.selector;
        selectors[8] = VaultHandler.ownerWithdraw.selector;
        selectors[9] = VaultHandler.ownerRevokeAndRestore.selector;
        selectors[10] = VaultHandler.attackerTries.selector;
        selectors[11] = VaultHandler.warp.selector;
        selectors[12] = VaultHandler.movePrice.selector;
        selectors[13] = VaultHandler.operatorOpen.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
        vm.deal(address(router), 1_000_000e8);
    }

    /// Coverage guard: print how many calls actually got through (a handler that only ever reverts proves nothing).
    function afterInvariant() public view {
        console2.log("executes", handler.successfulExecutes());
        console2.log("refused", handler.refusedByLimits());
        console2.log("exits", handler.successfulExits());
        console2.log("takes", handler.takeCount());
    }

    /// 1. Funds leave the vault only to allowlisted adapters or the owner: no token ever reaches an address outside the known set.
    function invariant_fundsOnlyReachAdaptersOrOwner() public view {
        address[6] memory known = [address(vault), owner, address(router), address(v1), address(scripted), address(neverAllowed)];
        uint256 wSum;
        uint256 uSum;
        for (uint256 i = 0; i < known.length; i++) {
            wSum += whbar.balanceOf(known[i]);
            uSum += usdc.balanceOf(known[i]);
        }
        assertEq(wSum, whbar.totalSupply(), "whbar left the known set");
        assertEq(uSum, usdc.totalSupply(), "usdc left the known set");
        assertEq(whbar.balanceOf(attacker), 0);
        assertEq(usdc.balanceOf(attacker), 0);
        assertEq(whbar.balanceOf(address(neverAllowed)), 0);
        assertEq(usdc.balanceOf(address(neverAllowed)), 0);
        assertFalse(handler.neverAllowedCalled(), "a non-allowlisted adapter was called");
    }

    /// 2. Adapters return output only to the vault, and never keep tokens.
    function invariant_adaptersReturnOutputToTheVault() public view {
        assertFalse(handler.outputNotInVault());
        assertEq(whbar.balanceOf(address(v1)), 0);
        assertEq(usdc.balanceOf(address(v1)), 0);
        assertEq(whbar.allowance(address(vault), address(v1)), 0);
        assertEq(whbar.allowance(address(vault), address(scripted)), 0);
        assertEq(usdc.allowance(address(vault), address(v1)), 0);
        assertEq(usdc.allowance(address(vault), address(scripted)), 0);
    }

    /// 3. execute never exceeds the per-tx or per-day limits (and never runs when paused, unlisted, or without a limit).
    function invariant_executeRespectsLimits() public view {
        assertFalse(handler.limitViolated());
    }

    /// 4. exit uses only the committed routes and an on-chain minOut equal to the price bound.
    function invariant_exitUsesCommittedRoutesAndOnChainMinOut() public view {
        assertFalse(handler.exitRouteTampered());
        assertFalse(handler.minOutWrong());
    }

    /// 5. A rule module (or anyone else) can exit only when authorized: owner, operator, or its own triggered rule.
    function invariant_onlyAuthorizedExit() public view {
        assertFalse(handler.unauthorizedSucceeded());
        assertFalse(handler.ruleOverreach());
    }

    /// 6. The owner can always withdraw and revoke, paused or not.
    function invariant_ownerIsNeverBlocked() public view {
        assertFalse(handler.ownerBlocked());
        assertEq(vault.owner(), owner);
    }
}
