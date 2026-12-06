// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {TakeVault} from "../src/TakeVault.sol";
import {IRuleModule} from "../src/interfaces/IRuleModule.sol";
import {RuleModule} from "../src/rules/RuleModule.sol";
import {RuleModuleFactory} from "../src/rules/RuleModuleFactory.sol";
import {RuleSchedule} from "../src/rules/RuleSchedule.sol";
import {Kind, Node, Op, RuleReasons} from "../src/rules/RuleTypes.sol";
import {HssCodes} from "../src/interfaces/IHederaScheduleService.sol";
import {MockFeed} from "./mocks/MockFeed.sol";
import {MockScheduleService} from "./mocks/MockScheduleService.sol";
import {SpyVault} from "./mocks/RuleMocks.sol";
import {RuleNodes} from "./RuleModule.t.sol";
import {VaultFixture} from "./TakeVault.t.sol";

/// @notice Etches the mock HSS at 0x16b.
abstract contract HssEtch is Test {
    address internal constant HSS = address(0x16b);

    function _etchHss() internal returns (MockScheduleService) {
        vm.etch(HSS, address(new MockScheduleService()).code);
        return MockScheduleService(HSS);
    }
}

/// @notice S4: a rule module books and re-arms its own `poke()` through HSS (HIP-1215), on a spy vault and the mock schedule service.
contract RuleScheduleTest is HssEtch, RuleNodes {
    uint256 internal constant T0 = 1_800_000_000;
    bytes32 internal constant TAKE = keccak256("take-1");
    uint256 internal constant FUNDED = 10 ether; // far above MIN_RESERVE (8 HBAR) in any unit

    RuleModuleFactory internal factory;
    SpyVault internal spy;
    MockFeed internal feed;
    MockScheduleService internal hss;

    function setUp() public {
        vm.warp(T0);
        factory = new RuleModuleFactory();
        spy = new SpyVault();
        spy.setNav(1, 0, true, 0, true); // the take is open
        feed = new MockFeed(8, 10_000_000);
        hss = _etchHss();
    }

    function _make(Node[] memory nodes) internal returns (RuleModule m) {
        m = _makeWith(nodes, INTERVAL);
    }

    function _makeWith(Node[] memory nodes, uint32 interval) internal returns (RuleModule m) {
        m = RuleModule(payable(factory.create(address(spy), TAKE, nodes, interval)));
        vm.deal(address(m), FUNDED);
    }

    function _priceModule() internal returns (RuleModule) {
        return _make(_one(_price(address(feed), Op.Lt, 5_000_000, 3600)));
    }

    function _bookingExpiry(uint256 i) internal view returns (uint256 expiry) {
        (, , expiry,,,,,) = hss.bookingAt(i);
    }

    // ---- booking shape ----

    function test_arm_booksOwnPoke_fromItsOwnFrame() public {
        RuleModule m = _priceModule();
        address first = hss.addressOf(0);
        uint256 interval = m.pokeInterval();
        vm.expectEmit(true, true, false, true);
        emit RuleSchedule.PokeScheduled(TAKE, first, T0 + interval, false);
        assertTrue(m.arm());
        assertEq(hss.count(), 1);
        (address caller, address to, uint256 expiry, uint256 gasLimit, uint64 value, bytes memory data, bool deleted,) = hss.bookingAt(0);
        assertEq(caller, address(m), "the module itself is the payer: scheduleCall is issued from its own frame");
        assertEq(to, address(m), "the target is the module itself");
        assertEq(data, abi.encodeCall(IRuleModule.poke, ()), "the call data is poke()");
        assertEq(expiry, T0 + 900);
        assertEq(gasLimit, m.POKE_GAS_LIMIT());
        assertEq(value, 0);
        assertFalse(deleted);
        assertEq(m.schedule(), hss.addressOf(0));
        assertEq(m.nextPokeAt(), T0 + 900);
        assertEq(m.scheduleCount(), 1);
    }

    function test_arm_doesNotStackWhileASecondIsStillAhead() public {
        RuleModule m = _priceModule();
        assertTrue(m.arm());
        assertFalse(m.arm());
        vm.warp(T0 + 899);
        assertFalse(m.arm());
        m.poke(); // an early poke by anyone does not add a schedule either
        assertEq(hss.count(), 1);
        assertEq(spy.exitCalls(), 0);
    }

    function test_arm_isPermissionless_andCostsTheCallerNothing() public {
        RuleModule m = _priceModule();
        vm.prank(makeAddr("stranger"));
        assertTrue(m.arm());
    }

    function test_arm_neverBooksForAClosedTake() public {
        RuleModule m = _priceModule();
        spy.setNav(2, 0, true, 0, true); // exited
        assertFalse(m.arm());
        spy.setNav(0, 0, true, 0, true); // never opened
        assertFalse(m.arm());
        assertEq(hss.count(), 0);
    }

    // ---- TimeAfter: one exact exit ----

    function test_timeAfter_deadlineWithinTheInterval_booksTheExactSecond() public {
        RuleModule m = _make(_one(_time(T0 + 300)));
        address first = hss.addressOf(0);
        vm.expectEmit(true, true, false, true);
        emit RuleSchedule.PokeScheduled(TAKE, first, T0 + 300, true);
        assertTrue(m.arm());
        assertEq(_bookingExpiry(0), T0 + 300);

        vm.warp(T0 + 300);
        assertTrue(hss.fire(0));
        assertEq(spy.exitCalls(), 1, "the exact exit");
        assertEq(spy.lastReason(), RuleReasons.TIME);
        assertEq(hss.count(), 1, "a triggered poke does not re-arm");
    }

    function test_timeAfter_farDeadline_isReachedByPeriodicPokes() public {
        RuleModule m = _make(_one(_time(T0 + 2000)));
        m.arm();
        assertEq(_bookingExpiry(0), T0 + 900);
        vm.warp(T0 + 900);
        hss.fire(0);
        assertEq(_bookingExpiry(1), T0 + 1800);
        vm.warp(T0 + 1800);
        hss.fire(1);
        assertEq(_bookingExpiry(2), T0 + 2000, "the last wake-up is the deadline itself");
        vm.warp(T0 + 2000);
        hss.fire(2);
        assertEq(spy.exitCalls(), 1);
        assertEq(hss.count(), 3);
    }

    function test_timeAfter_pastDeadlinesAreIgnored_forWakeUps() public {
        Node[] memory nodes = _three(_comb(Kind.AllOf, 6), _time(T0 - 5), _price(address(feed), Op.Lt, 5_000_000, 3600));
        RuleModule m = _make(nodes);
        m.arm();
        assertEq(_bookingExpiry(0), T0 + 900);
    }

    // ---- the per-module interval ----

    function test_interval_isTheModulesOwn_forEveryWakeUp() public {
        RuleModule m = _makeWith(_one(_price(address(feed), Op.Lt, 5_000_000, 3600)), 6 hours);
        assertEq(m.pokeInterval(), 6 hours);
        vm.expectEmit(true, true, false, true);
        emit RuleSchedule.PokeScheduled(TAKE, hss.addressOf(0), T0 + 6 hours, false);
        assertTrue(m.arm());
        assertEq(m.nextPokeAt(), T0 + 6 hours);
        vm.warp(T0 + 6 hours);
        feed.push(10_000_000);
        assertTrue(hss.fire(0));
        assertEq(_bookingExpiry(1), T0 + 12 hours, "the re-arm uses the same interval");
    }

    function test_interval_bounds_bothEndsUsable() public {
        RuleModule lo = _makeWith(_one(_drawdown(500)), 300);
        assertTrue(lo.arm());
        assertEq(lo.nextPokeAt(), T0 + 300);
        RuleModule hi = RuleModule(payable(factory.create(address(spy), keccak256("take-2"), _one(_drawdown(500)), 30 days)));
        vm.deal(address(hi), FUNDED);
        assertTrue(hi.arm());
        assertEq(hi.nextPokeAt(), T0 + 30 days);
    }

    function test_interval_deadlineBeforeTheNextCheck_stillWins() public {
        RuleModule m = _makeWith(_one(_time(T0 + 1 days)), 7 days);
        vm.expectEmit(true, true, false, true);
        emit RuleSchedule.PokeScheduled(TAKE, hss.addressOf(0), T0 + 1 days, true);
        assertTrue(m.arm());
        assertEq(m.nextPokeAt(), T0 + 1 days);
    }

    function test_interval_deadlineAfterTheNextCheck_waitsForThePeriodicCheck() public {
        RuleModule m = _makeWith(_one(_time(T0 + 1 days)), 1 hours);
        assertTrue(m.arm());
        assertEq(m.nextPokeAt(), T0 + 1 hours);
    }

    function testFuzz_interval_nextWakeUp(uint32 interval, uint32 deadlineIn) public {
        interval = uint32(bound(interval, 300, 2_592_000));
        deadlineIn = uint32(bound(deadlineIn, 1, 60 days));
        RuleModule m = _makeWith(_one(_time(T0 + deadlineIn)), interval);
        assertTrue(m.arm());
        uint256 expected = deadlineIn <= interval ? T0 + deadlineIn : T0 + interval;
        assertEq(m.nextPokeAt(), expected);
    }

    function test_timeAfter_earliestDeadlineWins() public {
        RuleModule m = _make(_three(_comb(Kind.AnyOf, 6), _time(T0 + 600), _time(T0 + 200)));
        m.arm();
        assertEq(_bookingExpiry(0), T0 + 200);
    }

    // ---- capacity: shift forward, bounded ----

    function test_busySecond_shiftsForward_andEmitsRescheduled() public {
        RuleModule m = _priceModule();
        hss.setFull(T0 + 900, true);
        vm.recordLogs();
        assertTrue(m.arm());
        uint256 booked = _bookingExpiry(0);
        assertGt(booked, T0 + 900, "never earlier than wanted");
        assertLe(booked, T0 + 900 + 2 + 1, "the first probe is 1 + jitter < 1 second further");
        assertEq(m.nextPokeAt(), booked);
    }

    function test_busySecond_rescheduledEvent() public {
        RuleModule m = _priceModule();
        hss.setFull(T0 + 900, true);
        vm.expectEmit(true, false, false, false);
        emit RuleSchedule.PokeRescheduled(TAKE, T0 + 900, 0, 0);
        m.arm();
    }

    function test_manyBusySeconds_stillBounded_andFailsWithBusy() public {
        RuleModule m = _priceModule();
        hss.setAllFull(true);
        vm.expectEmit(true, false, false, true);
        emit RuleSchedule.ScheduleFailed(TAKE, HssCodes.SCHEDULE_EXPIRY_IS_BUSY, T0 + 900);
        assertFalse(m.arm());
        assertEq(hss.count(), 0);
        assertEq(m.nextPokeAt(), 0, "nothing pending: the keeper or the next poke can retry");
        // the very next arm succeeds once capacity is back
        hss.setAllFull(false);
        assertTrue(m.arm());
    }

    function testFuzz_shift_neverEarlier_neverBeyondTheProbeBound(uint8 fullBelow) public {
        RuleModule m = _priceModule();
        uint256 wanted = T0 + 900;
        for (uint256 s = wanted; s < wanted + fullBelow; s++) {
            hss.setFull(s, true);
        }
        bool armed = m.arm();
        if (armed) {
            uint256 booked = _bookingExpiry(0);
            assertGe(booked, wanted);
            assertLt(booked, wanted + 2 ** m.MAX_PROBES() + 2 ** m.MAX_PROBES());
            assertFalse(hss.full(booked));
        } else {
            assertEq(hss.count(), 0);
        }
    }

    // ---- poke: re-arm iff open and not triggered ----

    function test_poke_rearmsWhileOpenAndNotTriggered() public {
        RuleModule m = _priceModule();
        m.arm();
        vm.warp(T0 + 900);
        assertTrue(hss.fire(0), "the scheduled poke runs");
        assertEq(spy.exitCalls(), 0);
        assertEq(hss.count(), 2);
        assertEq(_bookingExpiry(1), T0 + 1800);
        (address caller, address to,,,, bytes memory data,,) = hss.bookingAt(1);
        assertEq(caller, address(m));
        assertEq(to, address(m));
        assertEq(data, abi.encodeCall(IRuleModule.poke, ()));
        assertEq(m.scheduleCount(), 2);
    }

    function test_poke_triggered_exitsAndDoesNotRearm() public {
        RuleModule m = _priceModule();
        m.arm();
        feed.push(4_000_000);
        vm.warp(T0 + 900);
        feed.push(4_000_000); // fresh again at the poke time
        hss.fire(0);
        assertEq(spy.exitCalls(), 1);
        assertEq(spy.lastReason(), RuleReasons.PRICE);
        assertEq(hss.count(), 1, "exited: no further schedule");
    }

    function test_poke_staleRound_meansNoTrigger_andRearm() public {
        RuleModule m = _priceModule();
        feed.push(4_000_000); // below the level, but it will be older than maxStaleness (3600) when the poke runs
        m.arm();
        vm.warp(T0 + 900 * 5); // 4500 s after the round
        (bool t,) = m.check();
        assertFalse(t, "a stale round is not a trigger");
        // book from the (now stale) module: nextPokeAt has passed, the poke re-arms instead of exiting
        hss.fire(0);
        assertEq(spy.exitCalls(), 0);
        assertEq(hss.count(), 2);
    }

    function test_poke_afterTheTakeClosed_doesNotRearm() public {
        RuleModule m = _priceModule();
        m.arm();
        spy.setNav(2, 0, true, 0, true);
        vm.warp(T0 + 900);
        hss.fire(0);
        assertEq(hss.count(), 1);
    }

    function test_missedSchedule_isRecoveredByAnyPokeOrArm() public {
        RuleModule m = _priceModule();
        m.arm();
        vm.warp(T0 + 5000); // the booked second passed and nothing fired it
        assertEq(m.nextPokeAt(), T0 + 900);
        vm.prank(makeAddr("keeper"));
        m.poke();
        assertEq(hss.count(), 2, "poke re-armed the missed schedule");
        assertEq(_bookingExpiry(1), T0 + 5000 + 900);
    }

    // ---- failures never block a poke ----

    function test_underfundedModule_doesNotBook() public {
        RuleModule m = _priceModule();
        vm.deal(address(m), m.MIN_RESERVE() - 1);
        vm.expectEmit(true, false, false, true);
        emit RuleSchedule.ScheduleFailed(TAKE, HssCodes.INSUFFICIENT_PAYER_BALANCE, T0 + 900);
        assertFalse(m.arm());
        vm.deal(address(m), m.MIN_RESERVE());
        assertTrue(m.arm());
    }

    function test_hssFailureCode_isReported_andPokeStillWorks() public {
        RuleModule m = _priceModule();
        hss.setForcedCode(HssCodes.SCHEDULE_EXPIRY_IS_BUSY);
        vm.expectEmit(true, false, false, true);
        emit RuleSchedule.ScheduleFailed(TAKE, HssCodes.SCHEDULE_EXPIRY_IS_BUSY, T0 + 900);
        assertFalse(m.arm());
        m.poke(); // not triggered; re-arm fails quietly
        feed.push(4_000_000);
        m.poke(); // triggered: exits regardless of the schedule service
        assertEq(spy.exitCalls(), 1);
    }

    function test_noScheduleService_neverBlocksAnExit() public {
        vm.etch(HSS, ""); // a network without 0x16b
        RuleModule m = _priceModule();
        vm.expectEmit(true, false, false, true);
        // an empty answer to hasScheduleCapacity reads as "no capacity": the failure is reported as the busy code and nothing is booked
        emit RuleSchedule.ScheduleFailed(TAKE, HssCodes.SCHEDULE_EXPIRY_IS_BUSY, T0 + 900);
        assertFalse(m.arm());
        feed.push(4_000_000);
        m.poke();
        assertEq(spy.exitCalls(), 1);
    }

    // ---- funding and reclaim ----

    function test_receive_emitsFunded() public {
        RuleModule m = _priceModule();
        address donor = makeAddr("donor");
        vm.deal(donor, 3);
        vm.expectEmit(true, false, false, true);
        emit RuleSchedule.Funded(donor, 3);
        vm.prank(donor);
        (bool ok,) = address(m).call{value: 3}("");
        assertTrue(ok);
    }

    function test_reclaim_onlyAfterTheTakeClosed_sendsBalanceToTheVault_andDeletesTheSchedule() public {
        RuleModule m = _priceModule();
        m.arm();
        vm.expectRevert(RuleSchedule.TakeStillOpen.selector);
        m.reclaim();
        spy.setNav(2, 0, true, 0, true);
        uint256 before = address(spy).balance;
        uint256 got = m.reclaim();
        assertEq(got, FUNDED);
        assertEq(address(spy).balance - before, FUNDED);
        assertEq(address(m).balance, 0);
        (,,,,,, bool deleted,) = hss.bookingAt(0);
        assertTrue(deleted, "the pending schedule was deleted by the module that created it");
    }

    function test_reclaim_uninitializedModule_reverts() public {
        RuleModule direct = new RuleModule(address(this));
        vm.deal(address(direct), 1 ether);
        vm.expectRevert(RuleSchedule.NotInitialized.selector);
        direct.reclaim();
    }
}

/// @notice The same, on the real TakeVault: register, arm, fire the scheduled poke at its second, exit through the committed routes, reclaim.
contract RuleScheduleVaultTest is VaultFixture, RuleNodes {
    address internal constant HSS = address(0x16b);
    RuleModuleFactory internal factory;
    MockScheduleService internal hss;

    function setUp() public override {
        super.setUp();
        factory = new RuleModuleFactory();
        vm.etch(HSS, address(new MockScheduleService()).code);
        hss = MockScheduleService(HSS);
        bytes32 codehash = factory.moduleCodehash();
        vm.prank(owner);
        vault.approveRuleTemplate(codehash, true);
    }

    function test_scheduledPoke_exitsTheRealVault_whenThePriceCrosses_andStops() public {
        _open(TAKE);
        vm.prank(operator);
        vault.execute(TAKE, address(scripted), _scripted(address(0), 0, address(whbar), 50e8));
        RuleModule m = RuleModule(payable(factory.create(address(vault), TAKE, _one(_price(address(hbarFeed), Op.Lt, 5_000_000, 3600)), INTERVAL)));
        vm.prank(operator);
        vault.registerRule(TAKE, address(m));
        vm.deal(address(m), 10 ether);

        assertTrue(m.arm());
        (TakeVault.TakeStatus status,,,,,,) = vault.takeInfo(TAKE);
        assertEq(uint8(status), uint8(TakeVault.TakeStatus.Open));

        // first wake-up: nothing crossed, the poke re-arms
        vm.warp(block.timestamp + 900);
        hbarFeed.push(10_000_000);
        assertTrue(hss.fire(0));
        assertEq(hss.count(), 2);

        // second wake-up: HBAR halved, the scheduled poke exits through the committed route
        vm.warp(block.timestamp + 900);
        hbarFeed.push(4_000_000);
        assertTrue(hss.fire(1));
        (status,,,,,,) = vault.takeInfo(TAKE);
        assertEq(uint8(status), uint8(TakeVault.TakeStatus.Exited));
        assertEq(hss.count(), 2, "no schedule after the exit");

        // the reserve goes back to the vault
        uint256 before = address(vault).balance;
        m.reclaim();
        assertEq(address(vault).balance - before, 10 ether);
    }
}
