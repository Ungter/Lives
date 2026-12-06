// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {SymTest} from "halmos-cheatcodes/SymTest.sol";
import {PriceCross} from "../../src/rules/PriceCross.sol";
import {DrawdownBelow} from "../../src/rules/DrawdownBelow.sol";
import {RuleModule} from "../../src/rules/RuleModule.sol";
import {IRuleModule} from "../../src/interfaces/IRuleModule.sol";
import {Kind, Node, Op, RuleReasons} from "../../src/rules/RuleTypes.sol";
import {SymFeed} from "./TakeVaultHalmosMocks.sol";
import {SpyVault} from "../mocks/RuleMocks.sol";
import {MockScheduleService} from "../mocks/MockScheduleService.sol";
import {Intruder, RevertingMarket, ShortMarket, SymMarket} from "./RuleHalmosMocks.sol";

interface IRuleHevm {
    function assume(bool condition) external pure;
    function warp(uint256 timestamp) external;
    function etch(address target, bytes calldata code) external;
    function deal(address who, uint256 newBalance) external;
}

/// @notice Symbolic proofs for the rule primitives and modules (PROPOSAL 6.8, 6.20). Run from contracts/:
///         `halmos --contract RuleModuleHalmos` (about a minute; `npm run contracts:halmos` includes it).
///
/// Every `check()` property compares the module with an independent reference written next to it, for EVERY input the prover can choose:
/// the round data of the feeds (round id, answer, updatedAt, answeredInRound), the block time, the staleness bound, the level and
/// direction, the pool's account data, the vault's entry and current value, the combinators' children. The test contract is the module's
/// factory, so it can initialize modules directly.
///
/// Bounds (documented, as in the other suites): the feed answer is at most 2**120 by the module's own rule (anything larger is untrusted),
/// vault values are at most 2**192 by DrawdownBelow's rule; the secondary-feed deviation proof bounds both answers to < 2**64 because
/// two symbolic 256-bit products make the solver time out at full width (the fuzz test covers the full range).
///
/// Template strength: `RuleBrokenChecks` runs the same property bodies as `checkBroken_*`; contracts/test/halmos/broken holds nine modules
/// with one defect each, and `npm run contracts:strength` demands a counterexample for every one of them (and a pass for the control).
abstract contract RuleHalmosBase is SymTest {
    IRuleHevm internal constant vm = IRuleHevm(address(uint160(uint256(keccak256("hevm cheat code")))));

    bytes32 internal constant TAKE = bytes32(uint256(1));
    uint256 internal constant MAX_ANSWER = 2 ** 120;
    /// @dev The check interval of modules whose property is not about the interval (15 minutes).
    uint32 internal constant INTERVAL = 900;
    uint256 internal constant MIN_INTERVAL = 300;
    uint256 internal constant MAX_INTERVAL = 2_592_000;

    SpyVault internal spy;
    /// @dev The Hedera Schedule Service, etched at 0x16b (storage starts empty: no bookings, every future second has capacity).
    MockScheduleService internal hss;

    function setUp() public virtual {
        spy = new SpyVault();
        vm.etch(address(0x16b), address(new MockScheduleService()).code);
        hss = MockScheduleService(address(0x16b));
    }

    /// @dev The module under test (real, or a deliberately broken variant). This contract is its factory.
    function _newModule() internal virtual returns (RuleModule);

    function _init(Node[] memory nodes) internal returns (RuleModule m) {
        m = _initWith(nodes, INTERVAL);
    }

    function _initWith(Node[] memory nodes, uint32 interval) internal returns (RuleModule m) {
        m = _newModule();
        m.initialize(address(spy), TAKE, nodes, interval);
    }

    function _one(Node memory a) internal pure returns (Node[] memory nodes) {
        nodes = new Node[](1);
        nodes[0] = a;
    }

    function _price(address feed, Op op, uint256 level, uint32 maxStaleness) internal pure returns (Node memory n) {
        n.kind = Kind.PriceCross;
        n.op = op;
        n.source = feed;
        n.level = level;
        n.feedDecimals = 8;
        n.maxStaleness = maxStaleness;
    }

    function _time(uint256 unix) internal pure returns (Node memory n) {
        n.kind = Kind.TimeAfter;
        n.level = unix;
    }

    function _drawdown(uint256 bps) internal pure returns (Node memory n) {
        n.kind = Kind.DrawdownBelow;
        n.level = bps;
    }

    function _comb(Kind kind, uint16 mask) internal pure returns (Node memory n) {
        n.kind = kind;
        n.childMask = mask;
    }

    /// @dev What a usable Chainlink answer is, written without ExitMath or the module's code.
    function _usable(uint256 roundId, int256 answer, uint256 updatedAt, uint256 answeredInRound, uint256 nowTs, uint256 maxStaleness)
        internal
        pure
        returns (bool)
    {
        if (answer <= 0 || uint256(answer) > MAX_ANSWER) return false;
        if (answeredInRound < roundId) return false;
        if (updatedAt == 0 || updatedAt > nowTs) return false;
        return nowTs - updatedAt <= maxStaleness;
    }

    // ---- PriceCross ----

    /// check() is exact for every feed answer, time, staleness bound, level and direction.
    function _propPriceExact(uint80 roundId, int256 answer, uint256 updatedAt, uint80 answeredInRound, uint256 nowTs, uint32 maxStaleness, uint256 level, bool gt)
        internal
    {
        vm.assume(maxStaleness > 0 && level > 0 && level <= MAX_ANSWER);
        SymFeed feed = new SymFeed(8, roundId, answer, updatedAt, answeredInRound);
        RuleModule m = _init(_one(_price(address(feed), gt ? Op.Gt : Op.Lt, level, maxStaleness)));
        vm.warp(nowTs);
        bool expected = _usable(roundId, answer, updatedAt, answeredInRound, nowTs, maxStaleness)
            && (gt ? uint256(answer) > level : uint256(answer) < level);
        (bool t, uint8 r) = m.check();
        assert(t == expected);
        assert(r == (expected ? RuleReasons.PRICE : 0));
    }

    /// An `updatedAt` ahead of the block time never fires, whatever else the answer says.
    function _propPriceFuture(uint80 roundId, int256 answer, uint256 updatedAt, uint80 answeredInRound, uint256 nowTs, uint32 maxStaleness, uint256 level, bool gt)
        internal
    {
        vm.assume(maxStaleness > 0 && level > 0 && level <= MAX_ANSWER && updatedAt > nowTs);
        SymFeed feed = new SymFeed(8, roundId, answer, updatedAt, answeredInRound);
        RuleModule m = _init(_one(_price(address(feed), gt ? Op.Gt : Op.Lt, level, maxStaleness)));
        vm.warp(nowTs);
        (bool t,) = m.check();
        assert(!t);
    }

    /// Exactly `maxStaleness` seconds old is fresh and fires on a cross; one second older never does.
    function _propPriceMaxAge(uint256 nowTs, uint32 maxStaleness, uint256 level, uint80 roundId, uint80 answeredInRound) internal {
        vm.assume(maxStaleness > 0 && level >= 2 && level <= MAX_ANSWER && roundId <= answeredInRound);
        vm.assume(nowTs > uint256(maxStaleness) + 1);
        SymFeed atMax = new SymFeed(8, roundId, int256(level - 1), nowTs - maxStaleness, answeredInRound);
        SymFeed pastMax = new SymFeed(8, roundId, int256(level - 1), nowTs - maxStaleness - 1, answeredInRound);
        RuleModule fresh = _init(_one(_price(address(atMax), Op.Lt, level, maxStaleness)));
        RuleModule stale = _init(_one(_price(address(pastMax), Op.Lt, level, maxStaleness)));
        vm.warp(nowTs);
        (bool tFresh,) = fresh.check();
        (bool tStale,) = stale.check();
        assert(tFresh);
        assert(!tStale);
    }

    /// A zero or negative answer never fires.
    function _propPriceNonPositive(uint80 roundId, int256 answer, uint256 updatedAt, uint80 answeredInRound, uint256 nowTs, uint32 maxStaleness, uint256 level, bool gt)
        internal
    {
        vm.assume(maxStaleness > 0 && level > 0 && level <= MAX_ANSWER && answer <= 0);
        SymFeed feed = new SymFeed(8, roundId, answer, updatedAt, answeredInRound);
        RuleModule m = _init(_one(_price(address(feed), gt ? Op.Gt : Op.Lt, level, maxStaleness)));
        vm.warp(nowTs);
        (bool t,) = m.check();
        assert(!t);
    }

    /// An incomplete round (`answeredInRound < roundId`) never fires.
    function _propPriceIncomplete(uint80 roundId, int256 answer, uint256 updatedAt, uint80 answeredInRound, uint256 nowTs, uint32 maxStaleness, uint256 level, bool gt)
        internal
    {
        vm.assume(maxStaleness > 0 && level > 0 && level <= MAX_ANSWER && answeredInRound < roundId);
        SymFeed feed = new SymFeed(8, roundId, answer, updatedAt, answeredInRound);
        RuleModule m = _init(_one(_price(address(feed), gt ? Op.Gt : Op.Lt, level, maxStaleness)));
        vm.warp(nowTs);
        (bool t,) = m.check();
        assert(!t);
    }

    /// A fresh complete round fires exactly on a strict cross: equal to the level never does.
    function _propPriceStrict(int256 answer, uint256 nowTs, uint256 level, bool gt) internal {
        vm.assume(level > 0 && level <= MAX_ANSWER && answer > 0 && nowTs > 0);
        SymFeed feed = new SymFeed(8, 5, answer, nowTs, 5);
        RuleModule m = _init(_one(_price(address(feed), gt ? Op.Gt : Op.Lt, level, 1)));
        vm.warp(nowTs);
        (bool t,) = m.check();
        bool expected = uint256(answer) <= MAX_ANSWER && (gt ? uint256(answer) > level : uint256(answer) < level);
        assert(t == expected);
        if (uint256(answer) == level) assert(!t);
    }

    /// The optional secondary feed: the rule fires only when it is usable too and within `maxDeviationBps` of the primary. The primary is a
    /// fresh crossing answer here, so the outcome is exactly the secondary's verdict.
    function _propSecondary(
        uint8 secondaryDecimals,
        uint64 primaryAnswer,
        uint80 roundId,
        int256 secondaryAnswer,
        uint256 updatedAt,
        uint80 answeredInRound,
        uint256 nowTs,
        uint16 maxDeviationBps
    ) internal {
        vm.assume(maxDeviationBps > 0 && maxDeviationBps <= 10_000 && primaryAnswer > 0 && nowTs > 0);
        vm.assume(secondaryAnswer < int256(uint256(2 ** 64)));
        SymFeed primary = new SymFeed(8, 3, int256(uint256(primaryAnswer)), nowTs, 3);
        SymFeed secondary = new SymFeed(secondaryDecimals, roundId, secondaryAnswer, updatedAt, answeredInRound);
        Node memory n = _price(address(primary), Op.Lt, MAX_ANSWER, 3600);
        n.secondary = address(secondary);
        n.secondaryDecimals = secondaryDecimals;
        n.maxDeviationBps = maxDeviationBps;
        RuleModule m = _init(_one(n));
        vm.warp(nowTs);

        bool expected;
        if (_usable(roundId, secondaryAnswer, updatedAt, answeredInRound, nowTs, 3600)) {
            // both brought to the larger number of decimals; the primary has 8, the secondary 6 or 8
            uint256 p = uint256(primaryAnswer) * (secondaryDecimals > 8 ? 10 ** (secondaryDecimals - 8) : 1);
            uint256 s = uint256(secondaryAnswer) * (secondaryDecimals < 8 ? 10 ** (8 - secondaryDecimals) : 1);
            uint256 diff = p > s ? p - s : s - p;
            expected = diff * 10_000 <= uint256(maxDeviationBps) * p;
        }
        (bool t,) = m.check();
        assert(t == expected);
    }

    // ---- HealthFactorBelow ----

    /// check() fires exactly when the pool reports debt and a health factor strictly below the level.
    function _propHealthFactor(uint256 collateral, uint256 debt, uint256 healthFactor, uint256 level) internal {
        vm.assume(level > 0 && level <= type(uint128).max);
        SymMarket market = new SymMarket(collateral, debt, healthFactor);
        Node memory n;
        n.kind = Kind.HealthFactorBelow;
        n.source = address(market);
        n.level = level;
        RuleModule m = _init(_one(n));
        bool expected = debt > 0 && healthFactor < level;
        (bool t, uint8 r) = m.check();
        assert(t == expected);
        assert(r == (expected ? RuleReasons.HEALTH : 0));
    }

    /// A pool that reverts or answers with too little data never fires.
    function _propHealthFactorUnusable(uint256 level) internal {
        vm.assume(level > 0 && level <= type(uint128).max);
        Node memory n;
        n.kind = Kind.HealthFactorBelow;
        n.level = level;
        n.source = address(new RevertingMarket());
        (bool t,) = _init(_one(n)).check();
        assert(!t);
        n.source = address(new ShortMarket());
        (t,) = _init(_one(n)).check();
        assert(!t);
    }

    // ---- TimeAfter ----

    function _propTime(uint256 unix, uint256 nowTs) internal {
        vm.assume(unix > 0 && unix <= type(uint64).max);
        RuleModule m = _init(_one(_time(unix)));
        vm.warp(nowTs);
        (bool t, uint8 r) = m.check();
        assert(t == (nowTs >= unix));
        assert(r == (t ? RuleReasons.TIME : 0));
    }

    // ---- DrawdownBelow ----

    function _propDrawdown(uint8 status, uint256 entry, bool entryComplete, uint256 current, bool currentComplete, uint256 bps) internal {
        vm.assume(bps > 0 && bps <= 10_000);
        spy.setNav(status, entry, entryComplete, current, currentComplete);
        RuleModule m = _init(_one(_drawdown(bps)));
        bool expected = status == 1 && entryComplete && currentComplete && entry != 0 && entry <= 2 ** 192 && current < entry
            && (entry - current) * 10_000 >= bps * entry;
        (bool t, uint8 r) = m.check();
        assert(t == expected);
        assert(r == (expected ? RuleReasons.DRAWDOWN : 0));
    }

    /// The pure decision is exact too (this is what the module calls).
    function _propDrawdownDecide(uint256 entry, bool entryComplete, uint256 current, bool currentComplete, uint256 bps) internal pure {
        bool expected = entryComplete && currentComplete && entry != 0 && entry <= 2 ** 192 && current < entry && bps > 0 && bps <= 10_000
            && (entry - current) * 10_000 >= bps * entry;
        assert(DrawdownBelow.decide(entry, entryComplete, current, currentComplete, bps) == expected);
    }

    // ---- Combinators ----

    /// AnyOf over two TimeAfter children fires iff either does.
    function _propAnyOf(uint256 a, uint256 b, uint256 nowTs) internal {
        vm.assume(a > 0 && a <= type(uint64).max && b > 0 && b <= type(uint64).max);
        Node[] memory nodes = new Node[](3);
        nodes[0] = _comb(Kind.AnyOf, 6);
        nodes[1] = _time(a);
        nodes[2] = _time(b);
        RuleModule m = _init(nodes);
        vm.warp(nowTs);
        (bool t, uint8 r) = m.check();
        assert(t == (nowTs >= a || nowTs >= b));
        assert(r == (t ? RuleReasons.TIME : 0));
    }

    /// AllOf over TimeAfter and DrawdownBelow fires iff both do; the reason is the first child's.
    function _propAllOf(uint256 a, uint256 nowTs, uint256 entry, uint256 current, uint256 bps) internal {
        vm.assume(a > 0 && a <= type(uint64).max && bps > 0 && bps <= 10_000);
        spy.setNav(1, entry, true, current, true);
        Node[] memory nodes = new Node[](3);
        nodes[0] = _comb(Kind.AllOf, 6);
        nodes[1] = _time(a);
        nodes[2] = _drawdown(bps);
        RuleModule m = _init(nodes);
        vm.warp(nowTs);
        bool timeFires = nowTs >= a;
        bool ddFires = entry != 0 && entry <= 2 ** 192 && current < entry && (entry - current) * 10_000 >= bps * entry;
        (bool t, uint8 r) = m.check();
        assert(t == (timeFires && ddFires));
        assert(r == (t ? RuleReasons.TIME : 0));
    }

    /// AnyOf(drawdown, time): the reason is the first firing child in index order.
    function _propAnyOfReason(uint256 a, uint256 nowTs, uint256 entry, uint256 current, uint256 bps) internal {
        vm.assume(a > 0 && a <= type(uint64).max && bps > 0 && bps <= 10_000);
        spy.setNav(1, entry, true, current, true);
        Node[] memory nodes = new Node[](3);
        nodes[0] = _comb(Kind.AnyOf, 6);
        nodes[1] = _drawdown(bps);
        nodes[2] = _time(a);
        RuleModule m = _init(nodes);
        vm.warp(nowTs);
        bool ddFires = entry != 0 && entry <= 2 ** 192 && current < entry && (entry - current) * 10_000 >= bps * entry;
        bool timeFires = nowTs >= a;
        (bool t, uint8 r) = m.check();
        assert(t == (ddFires || timeFires));
        assert(r == (ddFires ? RuleReasons.DRAWDOWN : (timeFires ? RuleReasons.TIME : 0)));
    }

    /// AnyOf(AllOf(a, b), c) : nesting composes.
    function _propNested(uint256 a, uint256 b, uint256 c, uint256 nowTs) internal {
        vm.assume(a > 0 && a <= type(uint64).max && b > 0 && b <= type(uint64).max && c > 0 && c <= type(uint64).max);
        Node[] memory nodes = new Node[](5);
        nodes[0] = _comb(Kind.AnyOf, 6);
        nodes[1] = _comb(Kind.AllOf, 24);
        nodes[2] = _time(c);
        nodes[3] = _time(a);
        nodes[4] = _time(b);
        RuleModule m = _init(nodes);
        vm.warp(nowTs);
        (bool t,) = m.check();
        assert(t == ((nowTs >= a && nowTs >= b) || nowTs >= c));
    }

    // ---- poke: only `vault.exit`, only for the module's own take, only when triggered ----

    function _propPoke(uint256 a, uint256 nowTs, uint256 entry, uint256 current, uint256 bps) internal {
        vm.assume(a > 0 && a <= type(uint64).max && bps > 0 && bps <= 10_000);
        spy.setNav(1, entry, true, current, true);
        Node[] memory nodes = new Node[](3);
        nodes[0] = _comb(Kind.AnyOf, 6);
        nodes[1] = _time(a);
        nodes[2] = _drawdown(bps);
        RuleModule m = _init(nodes);
        vm.warp(nowTs);
        (bool t, uint8 r) = m.check();
        m.poke();
        assert(spy.exitCalls() == (t ? 1 : 0));
        if (t) {
            assert(spy.lastTakeId() == TAKE);
            assert(spy.lastReason() == r);
            assert(spy.lastCaller() == address(m));
        }
        assert(spy.otherCalls() == 0); // nothing but `exit` was ever called on the vault
        assert(address(m).balance == 0);
    }

    // ---- S4 self-scheduling: re-arm iff the take is open and the rule did not trigger; always the module's own poke() ----

    /// For every take status, block time, deadline and drawdown figures: after one `poke()` the module has booked a schedule IFF the
    /// take is open and `check()` was false (no pending schedule existed, it was funded, HSS had capacity); a booking is made by the module
    /// itself (the payer, so the call came from its own frame), targets the module itself with exactly `poke()` as calldata and no value,
    /// at a second after now; a second `poke()` while that second is ahead books nothing more; and the module never exits unless
    /// `check()` is true.
    function _propRearm(uint256 a, uint256 nowTs, uint8 status, uint256 entry, uint256 current, uint256 bps) internal {
        vm.assume(a > 0 && a <= type(uint64).max && bps > 0 && bps <= 10_000);
        vm.assume(nowTs > 0 && nowTs < 2 ** 62 && status <= 2);
        spy.setNav(status, entry, true, current, true);
        Node[] memory nodes = new Node[](3);
        nodes[0] = _comb(Kind.AnyOf, 6);
        nodes[1] = _time(a);
        nodes[2] = _drawdown(bps);
        RuleModule m = _init(nodes);
        vm.deal(address(m), 10 ether);
        vm.warp(nowTs);
        (bool t,) = m.check();
        m.poke();
        assert(spy.exitCalls() == (t ? 1 : 0));
        uint256 booked = hss.count();
        assert((booked == 1) == (status == 1 && !t));
        if (booked == 1) {
            (address caller, address to, uint256 expiry,, uint64 value, bytes memory data,,) = hss.bookingAt(0);
            assert(caller == address(m));
            assert(to == address(m));
            assert(value == 0);
            assert(keccak256(data) == keccak256(abi.encodeCall(IRuleModule.poke, ())));
            assert(expiry > nowTs);
            m.poke();
            assert(hss.count() == 1);
        }
    }

    /// The per-module check interval: for every interval within the bounds, block time and `TimeAfter` deadline still ahead, one
    /// `poke()` on an open take books exactly one wake-up, at the deadline when it comes no later than the next periodic check
    /// (`now + pokeInterval`), else at `now + pokeInterval`; `nextPokeAt` records that second.
    function _propInterval(uint32 interval, uint256 nowTs, uint256 a) internal {
        vm.assume(interval >= MIN_INTERVAL && interval <= MAX_INTERVAL);
        vm.assume(nowTs > 0 && nowTs < 2 ** 62 && a > nowTs && a <= type(uint64).max);
        spy.setNav(1, 0, true, 0, true);
        RuleModule m = _initWith(_one(_time(a)), interval);
        vm.deal(address(m), 10 ether);
        vm.warp(nowTs);
        m.poke();
        assert(spy.exitCalls() == 0);
        assert(hss.count() == 1);
        (,, uint256 expiry,,,,,) = hss.bookingAt(0);
        uint256 periodic = nowTs + interval;
        assert(expiry == (a <= periodic ? a : periodic));
        assert(m.nextPokeAt() == expiry);
    }

    /// The interval bounds are enforced at initialization (both ends inclusive) and the params hash binds the interval: it is exactly
    /// keccak256(abi.encode(vault, takeId, nodes, pokeInterval)), so another interval is another hash (and another CREATE2 address).
    function _propIntervalBounds(uint32 interval, uint32 other, uint256 a) internal {
        vm.assume(a > 0 && a <= type(uint64).max);
        RuleModule m = _newModule();
        Node[] memory nodes = _one(_time(a));
        (bool ok,) = address(m).call(abi.encodeCall(RuleModule.initialize, (address(spy), TAKE, nodes, interval)));
        bool inBounds = interval >= MIN_INTERVAL && interval <= MAX_INTERVAL;
        assert(ok == inBounds);
        assert(m.initialized() == inBounds);
        if (inBounds) {
            assert(m.pokeInterval() == interval);
            assert(m.paramsHash() == keccak256(abi.encode(address(spy), TAKE, nodes, interval)));
            if (other != interval) assert(m.paramsHash() != keccak256(abi.encode(address(spy), TAKE, nodes, other)));
        }
    }

    /// Only the factory initializes, and only once.
    function _propInit(uint256 a) internal {
        vm.assume(a > 0 && a <= type(uint64).max);
        RuleModule m = _newModule();
        Node[] memory nodes = _one(_time(a));
        bytes memory callData = abi.encodeCall(RuleModule.initialize, (address(spy), TAKE, nodes, INTERVAL));
        Intruder intruder = new Intruder();
        assert(!intruder.tryInit(address(m), callData));
        assert(!m.initialized());
        m.initialize(address(spy), TAKE, nodes, INTERVAL);
        assert(m.initialized());
        assert(m.takeId() == TAKE);
        (bool again,) = address(m).call(callData);
        assert(!again);
    }
}

/// @notice The real module: every property must PASS.
contract RuleModuleHalmos is RuleHalmosBase {
    function _newModule() internal virtual override returns (RuleModule) {
        return new RuleModule(address(this));
    }

    function check_priceCross_exact(uint80 roundId, int256 answer, uint256 updatedAt, uint80 answeredInRound, uint256 nowTs, uint32 maxStaleness, uint256 level, bool gt) public {
        _propPriceExact(roundId, answer, updatedAt, answeredInRound, nowTs, maxStaleness, level, gt);
    }

    function check_priceCross_futureUpdatedAtNeverFires(uint80 roundId, int256 answer, uint256 updatedAt, uint80 answeredInRound, uint256 nowTs, uint32 maxStaleness, uint256 level, bool gt) public {
        _propPriceFuture(roundId, answer, updatedAt, answeredInRound, nowTs, maxStaleness, level, gt);
    }

    function check_priceCross_exactMaxAge(uint256 nowTs, uint32 maxStaleness, uint256 level, uint80 roundId, uint80 answeredInRound) public {
        _propPriceMaxAge(nowTs, maxStaleness, level, roundId, answeredInRound);
    }

    function check_priceCross_nonPositiveNeverFires(uint80 roundId, int256 answer, uint256 updatedAt, uint80 answeredInRound, uint256 nowTs, uint32 maxStaleness, uint256 level, bool gt) public {
        _propPriceNonPositive(roundId, answer, updatedAt, answeredInRound, nowTs, maxStaleness, level, gt);
    }

    function check_priceCross_incompleteRoundNeverFires(uint80 roundId, int256 answer, uint256 updatedAt, uint80 answeredInRound, uint256 nowTs, uint32 maxStaleness, uint256 level, bool gt) public {
        _propPriceIncomplete(roundId, answer, updatedAt, answeredInRound, nowTs, maxStaleness, level, gt);
    }

    function check_priceCross_strictCross(int256 answer, uint256 nowTs, uint256 level, bool gt) public {
        _propPriceStrict(answer, nowTs, level, gt);
    }

    function check_priceCross_secondary_sameDecimals(uint64 primaryAnswer, uint80 roundId, int256 secondaryAnswer, uint256 updatedAt, uint80 answeredInRound, uint256 nowTs, uint16 maxDeviationBps) public {
        _propSecondary(8, primaryAnswer, roundId, secondaryAnswer, updatedAt, answeredInRound, nowTs, maxDeviationBps);
    }

    function check_priceCross_secondary_otherDecimals(uint64 primaryAnswer, uint80 roundId, int256 secondaryAnswer, uint256 updatedAt, uint80 answeredInRound, uint256 nowTs, uint16 maxDeviationBps) public {
        _propSecondary(6, primaryAnswer, roundId, secondaryAnswer, updatedAt, answeredInRound, nowTs, maxDeviationBps);
    }

    function check_healthFactor_exact(uint256 collateral, uint256 debt, uint256 healthFactor, uint256 level) public {
        _propHealthFactor(collateral, debt, healthFactor, level);
    }

    function check_healthFactor_unusableMarketNeverFires(uint256 level) public {
        _propHealthFactorUnusable(level);
    }

    function check_timeAfter_exact(uint256 unix, uint256 nowTs) public {
        _propTime(unix, nowTs);
    }

    function check_drawdown_exact(uint8 status, uint256 entry, bool entryComplete, uint256 current, bool currentComplete, uint256 bps) public {
        _propDrawdown(status, entry, entryComplete, current, currentComplete, bps);
    }

    function check_drawdown_decideExact(uint256 entry, bool entryComplete, uint256 current, bool currentComplete, uint256 bps) public pure {
        _propDrawdownDecide(entry, entryComplete, current, currentComplete, bps);
    }

    function check_anyOf_exact(uint256 a, uint256 b, uint256 nowTs) public {
        _propAnyOf(a, b, nowTs);
    }

    function check_allOf_exact(uint256 a, uint256 nowTs, uint256 entry, uint256 current, uint256 bps) public {
        _propAllOf(a, nowTs, entry, current, bps);
    }

    function check_anyOf_reasonIsTheFirstFiringChild(uint256 a, uint256 nowTs, uint256 entry, uint256 current, uint256 bps) public {
        _propAnyOfReason(a, nowTs, entry, current, bps);
    }

    function check_nested_exact(uint256 a, uint256 b, uint256 c, uint256 nowTs) public {
        _propNested(a, b, c, nowTs);
    }

    function check_poke_callsOnlyExit_onlyForItsTake_onlyWhenTriggered(uint256 a, uint256 nowTs, uint256 entry, uint256 current, uint256 bps) public {
        _propPoke(a, nowTs, entry, current, bps);
    }

    function check_poke_rearms_iffOpenAndNotTriggered_targetIsItself(uint256 a, uint256 nowTs, uint8 status, uint256 entry, uint256 current, uint256 bps) public {
        _propRearm(a, nowTs, status, entry, current, bps);
    }

    function check_initialize_onlyFactory_andOnce(uint256 a) public {
        _propInit(a);
    }

    function check_poke_nextWakeUp_usesTheModulesInterval(uint32 interval, uint256 nowTs, uint256 a) public {
        _propInterval(interval, nowTs, a);
    }

    function check_initialize_intervalBounds_andParamsHashBindsIt(uint32 interval, uint32 other, uint256 a) public {
        _propIntervalBounds(interval, other, a);
    }
}

/// @notice The same properties under the `checkBroken_` prefix, for the broken modules: each variant MUST fail at least one of them.
abstract contract RuleBrokenChecks is RuleHalmosBase {
    function checkBroken_priceCross_exact(uint80 roundId, int256 answer, uint256 updatedAt, uint80 answeredInRound, uint256 nowTs, uint32 maxStaleness, uint256 level, bool gt) public {
        _propPriceExact(roundId, answer, updatedAt, answeredInRound, nowTs, maxStaleness, level, gt);
    }

    function checkBroken_priceCross_future(uint80 roundId, int256 answer, uint256 updatedAt, uint80 answeredInRound, uint256 nowTs, uint32 maxStaleness, uint256 level, bool gt) public {
        _propPriceFuture(roundId, answer, updatedAt, answeredInRound, nowTs, maxStaleness, level, gt);
    }

    function checkBroken_priceCross_maxAge(uint256 nowTs, uint32 maxStaleness, uint256 level, uint80 roundId, uint80 answeredInRound) public {
        _propPriceMaxAge(nowTs, maxStaleness, level, roundId, answeredInRound);
    }

    function checkBroken_priceCross_nonPositive(uint80 roundId, int256 answer, uint256 updatedAt, uint80 answeredInRound, uint256 nowTs, uint32 maxStaleness, uint256 level, bool gt) public {
        _propPriceNonPositive(roundId, answer, updatedAt, answeredInRound, nowTs, maxStaleness, level, gt);
    }

    function checkBroken_priceCross_incompleteRound(uint80 roundId, int256 answer, uint256 updatedAt, uint80 answeredInRound, uint256 nowTs, uint32 maxStaleness, uint256 level, bool gt) public {
        _propPriceIncomplete(roundId, answer, updatedAt, answeredInRound, nowTs, maxStaleness, level, gt);
    }

    function checkBroken_priceCross_strict(int256 answer, uint256 nowTs, uint256 level, bool gt) public {
        _propPriceStrict(answer, nowTs, level, gt);
    }

    function checkBroken_timeAfter_exact(uint256 unix, uint256 nowTs) public {
        _propTime(unix, nowTs);
    }

    function checkBroken_anyOf_exact(uint256 a, uint256 b, uint256 nowTs) public {
        _propAnyOf(a, b, nowTs);
    }

    function checkBroken_poke_onlyExit(uint256 a, uint256 nowTs, uint256 entry, uint256 current, uint256 bps) public {
        _propPoke(a, nowTs, entry, current, bps);
    }

    function checkBroken_poke_rearm(uint256 a, uint256 nowTs, uint8 status, uint256 entry, uint256 current, uint256 bps) public {
        _propRearm(a, nowTs, status, entry, current, bps);
    }

    function checkBroken_poke_interval(uint32 interval, uint256 nowTs, uint256 a) public {
        _propInterval(interval, nowTs, a);
    }
}
