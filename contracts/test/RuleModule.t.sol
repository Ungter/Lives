// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {TakeVault} from "../src/TakeVault.sol";
import {PriceCross} from "../src/rules/PriceCross.sol";
import {DrawdownBelow} from "../src/rules/DrawdownBelow.sol";
import {RuleModule} from "../src/rules/RuleModule.sol";
import {RuleModuleFactory} from "../src/rules/RuleModuleFactory.sol";
import {Kind, Node, Op, RuleReasons} from "../src/rules/RuleTypes.sol";
import {MockFeed} from "./mocks/MockFeed.sol";
import {MalformedFeed, MockMarket, SpyVault} from "./mocks/RuleMocks.sol";
import {VaultFixture} from "./TakeVault.t.sol";

/// @notice Node builders shared by the rule tests.
abstract contract RuleNodes {
    /// @dev The check interval the tests give their modules unless they test the interval itself (15 minutes).
    uint32 internal constant INTERVAL = 900;

    function _price(address feed, Op op, uint256 level, uint32 maxStaleness) internal pure returns (Node memory n) {
        n.kind = Kind.PriceCross;
        n.op = op;
        n.source = feed;
        n.level = level;
        n.feedDecimals = 8;
        n.maxStaleness = maxStaleness;
    }

    function _priceWithSecondary(address feed, address secondary, uint8 secondaryDecimals, uint16 maxDeviationBps, Op op, uint256 level)
        internal
        pure
        returns (Node memory n)
    {
        n = _price(feed, op, level, 3600);
        n.secondary = secondary;
        n.secondaryDecimals = secondaryDecimals;
        n.maxDeviationBps = maxDeviationBps;
    }

    function _hf(address market, uint256 level) internal pure returns (Node memory n) {
        n.kind = Kind.HealthFactorBelow;
        n.source = market;
        n.level = level;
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

    function _one(Node memory a) internal pure returns (Node[] memory nodes) {
        nodes = new Node[](1);
        nodes[0] = a;
    }

    function _two(Node memory a, Node memory b) internal pure returns (Node[] memory nodes) {
        nodes = new Node[](2);
        nodes[0] = a;
        nodes[1] = b;
    }

    function _three(Node memory a, Node memory b, Node memory c) internal pure returns (Node[] memory nodes) {
        nodes = new Node[](3);
        nodes[0] = a;
        nodes[1] = b;
        nodes[2] = c;
    }
}

/// @notice Primitives, combinators, the initializer and the factory, on a spy vault (no real vault needed).
contract RuleModuleTest is Test, RuleNodes {
    uint256 internal constant T0 = 1_800_000_000;
    bytes32 internal constant TAKE = keccak256("take-1");
    /// @dev paramsHashOf(0xA11CE, 1, golden nodes, 3600), the same constant as src/rules/rules.test.ts.
    bytes32 internal constant GOLDEN_PARAMS_HASH = 0xd9d722daee0a9b2fc2347089d7bd8ba2749e8265e2c1d5fed9ab094d2ed2d3b9;

    RuleModuleFactory internal factory;
    SpyVault internal spy;
    MockFeed internal feed;
    MockFeed internal feed2;
    MockMarket internal market;

    function setUp() public {
        vm.warp(T0);
        factory = new RuleModuleFactory();
        spy = new SpyVault();
        feed = new MockFeed(8, 10_000_000); // $0.10
        feed2 = new MockFeed(8, 10_000_000);
        market = new MockMarket();
    }

    function _make(Node[] memory nodes) internal returns (RuleModule) {
        return RuleModule(payable(factory.create(address(spy), TAKE, nodes, INTERVAL)));
    }

    function _check(RuleModule m) internal view returns (bool t, uint8 r) {
        return m.check();
    }

    // ---------------------------------------------------------------------------------------------
    // Factory and clones
    // ---------------------------------------------------------------------------------------------

    function test_factory_moduleCodehash_isTheSameForEveryComposition() public {
        RuleModule a = _make(_one(_time(T0 + 1)));
        RuleModule b = _make(_one(_price(address(feed), Op.Lt, 5_000_000, 3600)));
        RuleModule c = _make(_three(_comb(Kind.AnyOf, 6), _time(T0 + 5), _drawdown(500)));
        assertEq(address(a).codehash, factory.moduleCodehash());
        assertEq(address(b).codehash, factory.moduleCodehash());
        assertEq(address(c).codehash, factory.moduleCodehash());
        assertEq(factory.cloneCodehash(), factory.moduleCodehash(), "the S2 name is an alias");
        assertTrue(address(a) != address(b));
        // the interval is storage, not code: a module with another interval has the same code hash
        RuleModule d = RuleModule(payable(factory.create(address(spy), TAKE, _one(_time(T0 + 1)), 86_400)));
        assertEq(address(d).codehash, factory.moduleCodehash());
        assertTrue(address(d) != address(a));
    }

    function test_factory_differentFactoriesHaveDifferentCodehashes() public {
        RuleModuleFactory other = new RuleModuleFactory();
        assertTrue(other.implementation() != factory.implementation());
        assertTrue(other.moduleCodehash() != factory.moduleCodehash());
    }

    /// S4: a module is a full contract, never an EIP-1167 proxy, so its HSS calls are made from its own frame.
    function test_factory_modulesAreFullContracts_notProxies() public {
        RuleModule m = _make(_one(_time(T0 + 1)));
        assertGt(address(m).code.length, 1000);
        bytes memory code = address(m).code;
        bytes memory head = new bytes(10);
        for (uint256 i = 0; i < 10; i++) {
            head[i] = code[i];
        }
        assertTrue(keccak256(head) != keccak256(hex"363d3d373d3d3d363d73"), "not the EIP-1167 runtime prefix");
        assertEq(address(m).code, address(RuleModule(payable(factory.implementation()))).code, "same code as the reference module");
    }

    function test_factory_predict_matchesCreate_and_isIdempotent() public {
        Node[] memory nodes = _one(_time(T0 + 1));
        address predicted = factory.predict(address(spy), TAKE, nodes, INTERVAL);
        assertEq(predicted.code.length, 0);
        bytes32 hash = factory.paramsHashOf(address(spy), TAKE, nodes, INTERVAL);
        vm.expectEmit(true, true, true, true);
        emit RuleModule.Initialized(TAKE, address(spy), hash, 1, INTERVAL);
        vm.expectEmit(true, true, true, true);
        emit RuleModuleFactory.ModuleCreated(TAKE, address(spy), predicted, hash, INTERVAL);
        address created = factory.create(address(spy), TAKE, nodes, INTERVAL);
        assertEq(created, predicted);
        assertEq(factory.create(address(spy), TAKE, nodes, INTERVAL), created, "same composition, same module");
        assertEq(RuleModule(payable(created)).paramsHash(), hash);
    }

    function test_factory_differentParams_differentAddress() public view {
        address a = factory.predict(address(spy), TAKE, _one(_time(T0 + 1)), INTERVAL);
        address b = factory.predict(address(spy), TAKE, _one(_time(T0 + 2)), INTERVAL);
        address c = factory.predict(address(spy), keccak256("other"), _one(_time(T0 + 1)), INTERVAL);
        address d = factory.predict(address(spy), TAKE, _one(_time(T0 + 1)), INTERVAL + 1);
        assertTrue(a != b && a != c && b != c && d != a && d != b && d != c);
    }

    /// The params hash (and so the CREATE2 salt and the address) binds the check interval: the same rule with another interval is another
    /// module, and the hash is exactly keccak256(abi.encode(vault, takeId, nodes, pokeInterval)).
    function test_factory_paramsHash_bindsTheInterval() public {
        Node[] memory nodes = _one(_time(T0 + 1));
        bytes32 h900 = factory.paramsHashOf(address(spy), TAKE, nodes, 900);
        bytes32 h3600 = factory.paramsHashOf(address(spy), TAKE, nodes, 3600);
        assertTrue(h900 != h3600);
        assertEq(h3600, keccak256(abi.encode(address(spy), TAKE, nodes, uint32(3600))));
        RuleModule a = RuleModule(payable(factory.create(address(spy), TAKE, nodes, 900)));
        RuleModule b = RuleModule(payable(factory.create(address(spy), TAKE, nodes, 3600)));
        assertTrue(address(a) != address(b));
        assertEq(a.paramsHash(), h900);
        assertEq(b.paramsHash(), h3600);
        assertEq(a.pokeInterval(), 900);
        assertEq(b.pokeInterval(), 3600);
    }

    function testFuzz_factory_paramsHash_bindsTheInterval(uint32 x, uint32 y) public view {
        vm.assume(x != y);
        Node[] memory nodes = _one(_time(T0 + 1));
        assertTrue(factory.paramsHashOf(address(spy), TAKE, nodes, x) != factory.paramsHashOf(address(spy), TAKE, nodes, y));
        assertTrue(factory.predict(address(spy), TAKE, nodes, x) != factory.predict(address(spy), TAKE, nodes, y));
    }

    function test_init_rejects_intervalOutOfBounds() public {
        Node[] memory nodes = _one(_time(T0 + 1));
        uint32 min = uint32(RuleModule(payable(factory.implementation())).MIN_POKE_INTERVAL());
        uint32 max = uint32(RuleModule(payable(factory.implementation())).MAX_POKE_INTERVAL());
        assertEq(min, 300);
        assertEq(max, 2_592_000);
        vm.expectRevert(abi.encodeWithSelector(RuleModule.BadPokeInterval.selector, uint256(0)));
        factory.create(address(spy), TAKE, nodes, 0);
        vm.expectRevert(abi.encodeWithSelector(RuleModule.BadPokeInterval.selector, uint256(min - 1)));
        factory.create(address(spy), TAKE, nodes, min - 1);
        vm.expectRevert(abi.encodeWithSelector(RuleModule.BadPokeInterval.selector, uint256(max + 1)));
        factory.create(address(spy), TAKE, nodes, max + 1);
        vm.expectRevert(abi.encodeWithSelector(RuleModule.BadPokeInterval.selector, uint256(type(uint32).max)));
        factory.create(address(spy), TAKE, nodes, type(uint32).max);
        // both bounds are inclusive
        assertEq(RuleModule(payable(factory.create(address(spy), TAKE, nodes, min))).pokeInterval(), min);
        assertEq(RuleModule(payable(factory.create(address(spy), TAKE, nodes, max))).pokeInterval(), max);
    }

    function testFuzz_init_intervalBounds(uint32 interval) public {
        Node[] memory nodes = _one(_time(T0 + 1));
        if (interval < 300 || interval > 2_592_000) {
            vm.expectRevert(abi.encodeWithSelector(RuleModule.BadPokeInterval.selector, uint256(interval)));
            factory.create(address(spy), TAKE, nodes, interval);
        } else {
            assertEq(RuleModule(payable(factory.create(address(spy), TAKE, nodes, interval))).pokeInterval(), interval);
        }
    }

    function test_clone_state() public {
        RuleModule m = _make(_one(_time(T0 + 1)));
        assertEq(m.vault(), address(spy));
        assertEq(m.takeId(), TAKE);
        assertTrue(m.initialized());
        assertEq(m.nodeCount(), 1);
        assertEq(uint8(m.nodeAt(0).kind), uint8(Kind.TimeAfter));
        assertEq(m.FACTORY(), address(factory));
        assertEq(m.pokeInterval(), INTERVAL);
    }

    function test_initialize_onlyFactory_andOnce() public {
        RuleModule m = _make(_one(_time(T0 + 1)));
        vm.expectRevert(RuleModule.NotFactory.selector);
        m.initialize(address(spy), TAKE, _one(_time(T0 + 2)), INTERVAL);

        // a module whose factory is this test: the second initialize is rejected
        RuleModule direct = new RuleModule(address(this));
        direct.initialize(address(spy), TAKE, _one(_time(T0 + 1)), INTERVAL);
        vm.expectRevert(RuleModule.AlreadyInitialized.selector);
        direct.initialize(address(spy), TAKE, _one(_time(T0 + 1)), INTERVAL);

        // nobody can initialize the implementation except its factory (which never does)
        RuleModule impl = RuleModule(payable(factory.implementation()));
        assertFalse(impl.initialized());
        vm.expectRevert(RuleModule.NotFactory.selector);
        impl.initialize(address(spy), TAKE, _one(_time(T0 + 1)), INTERVAL);
    }

    function test_uninitialized_checkIsFalse_andPokeDoesNothing() public {
        RuleModule direct = new RuleModule(address(this));
        (bool t, uint8 r) = direct.check();
        assertFalse(t);
        assertEq(r, 0);
        direct.poke();
        assertEq(spy.exitCalls(), 0);
    }

    // ---------------------------------------------------------------------------------------------
    // Initializer validation
    // ---------------------------------------------------------------------------------------------

    function _expectBadNode(uint256 index) internal {
        vm.expectRevert(abi.encodeWithSelector(RuleModule.BadNode.selector, index));
    }

    function test_init_rejects_shapes() public {
        Node[] memory none = new Node[](0);
        vm.expectRevert(RuleModule.BadModule.selector);
        factory.create(address(spy), TAKE, none, INTERVAL);

        Node[] memory many = new Node[](17);
        for (uint256 i = 0; i < 17; i++) many[i] = _time(T0 + 1);
        vm.expectRevert(RuleModule.BadModule.selector);
        factory.create(address(spy), TAKE, many, INTERVAL);

        vm.expectRevert(RuleModule.BadModule.selector);
        factory.create(address(0xdead), TAKE, _one(_time(T0 + 1)), INTERVAL);
        vm.expectRevert(RuleModule.BadModule.selector);
        factory.create(address(spy), bytes32(0), _one(_time(T0 + 1)), INTERVAL);
    }

    function test_init_allows_sixteenNodes() public {
        Node[] memory nodes = new Node[](16);
        nodes[0] = _comb(Kind.AnyOf, 0xfffe);
        for (uint256 i = 1; i < 16; i++) nodes[i] = _time(T0 + i);
        RuleModule m = _make(nodes);
        assertEq(m.nodeCount(), 16);
        vm.warp(T0 + 1);
        (bool t,) = m.check();
        assertTrue(t);
    }

    function test_init_rejects_priceCross_fields() public {
        Node memory n = _price(address(feed), Op.Lt, 5_000_000, 3600);
        n.level = 0;
        _expectBadNode(0);
        factory.create(address(spy), TAKE, _one(n), INTERVAL);

        n = _price(address(feed), Op.Lt, PriceCross.MAX_ANSWER + 1, 3600);
        _expectBadNode(0);
        factory.create(address(spy), TAKE, _one(n), INTERVAL);

        n = _price(address(feed), Op.Lt, 5_000_000, 0);
        _expectBadNode(0);
        factory.create(address(spy), TAKE, _one(n), INTERVAL);

        n = _price(address(0xdead), Op.Lt, 5_000_000, 3600);
        _expectBadNode(0);
        factory.create(address(spy), TAKE, _one(n), INTERVAL);

        n = _price(address(feed), Op.Lt, 5_000_000, 3600);
        n.feedDecimals = 6; // the feed says 8
        _expectBadNode(0);
        factory.create(address(spy), TAKE, _one(n), INTERVAL);

        n = _price(address(feed), Op.Lt, 5_000_000, 3600);
        n.maxDeviationBps = 100; // no secondary
        _expectBadNode(0);
        factory.create(address(spy), TAKE, _one(n), INTERVAL);

        n = _price(address(feed), Op.Lt, 5_000_000, 3600);
        n.secondaryDecimals = 8; // no secondary
        _expectBadNode(0);
        factory.create(address(spy), TAKE, _one(n), INTERVAL);
    }

    function test_init_rejects_secondary_fields() public {
        Node memory n = _priceWithSecondary(address(feed), address(feed2), 8, 0, Op.Lt, 5_000_000);
        _expectBadNode(0);
        factory.create(address(spy), TAKE, _one(n), INTERVAL); // deviation 0

        n = _priceWithSecondary(address(feed), address(feed2), 8, 10_001, Op.Lt, 5_000_000);
        _expectBadNode(0);
        factory.create(address(spy), TAKE, _one(n), INTERVAL); // deviation above 100%

        n = _priceWithSecondary(address(feed), address(feed2), 6, 100, Op.Lt, 5_000_000);
        _expectBadNode(0);
        factory.create(address(spy), TAKE, _one(n), INTERVAL); // decimals mismatch

        n = _priceWithSecondary(address(feed), address(0xdead), 8, 100, Op.Lt, 5_000_000);
        _expectBadNode(0);
        factory.create(address(spy), TAKE, _one(n), INTERVAL); // not a contract

        n = _priceWithSecondary(address(feed), address(feed2), 8, 100, Op.Lt, 5_000_000);
        assertTrue(address(_make(_one(n))) != address(0));
    }

    function test_init_rejects_otherPrimitives() public {
        _expectBadNode(0);
        factory.create(address(spy), TAKE, _one(_hf(address(0xdead), 1e18)), INTERVAL);
        _expectBadNode(0);
        factory.create(address(spy), TAKE, _one(_hf(address(market), 0)), INTERVAL);
        _expectBadNode(0);
        factory.create(address(spy), TAKE, _one(_time(0)), INTERVAL);
        _expectBadNode(0);
        factory.create(address(spy), TAKE, _one(_drawdown(0)), INTERVAL);
        _expectBadNode(0);
        factory.create(address(spy), TAKE, _one(_drawdown(10_001)), INTERVAL);

        Node memory n = _time(T0 + 1);
        n.source = address(market);
        _expectBadNode(0);
        factory.create(address(spy), TAKE, _one(n), INTERVAL);
        n = _time(T0 + 1);
        n.maxStaleness = 5;
        _expectBadNode(0);
        factory.create(address(spy), TAKE, _one(n), INTERVAL);
        n = _drawdown(100);
        n.childMask = 2;
        _expectBadNode(0);
        factory.create(address(spy), TAKE, _one(n), INTERVAL);
    }

    function test_init_rejects_badTrees() public {
        // no children
        _expectBadNode(0);
        factory.create(address(spy), TAKE, _two(_comb(Kind.AnyOf, 0), _time(T0)), INTERVAL);
        // a child below or at the parent, or beyond the node count
        _expectBadNode(0);
        factory.create(address(spy), TAKE, _two(_comb(Kind.AnyOf, 1), _time(T0)), INTERVAL);
        _expectBadNode(0);
        factory.create(address(spy), TAKE, _two(_comb(Kind.AnyOf, 6), _time(T0)), INTERVAL);
        // a combinator carrying primitive fields
        Node memory c = _comb(Kind.AllOf, 2);
        c.level = 1;
        _expectBadNode(0);
        factory.create(address(spy), TAKE, _two(c, _time(T0)), INTERVAL);
        // a node with two parents
        vm.expectRevert(abi.encodeWithSelector(RuleModule.BadNode.selector, 1));
        factory.create(address(spy), TAKE, _three(_comb(Kind.AnyOf, 6), _comb(Kind.AllOf, 4), _time(T0)), INTERVAL);
        // an orphan node (nobody lists it), and a single leaf with a stray second node
        vm.expectRevert(RuleModule.BadModule.selector);
        factory.create(address(spy), TAKE, _two(_time(T0), _time(T0 + 1)), INTERVAL);
        vm.expectRevert(RuleModule.BadModule.selector);
        factory.create(address(spy), TAKE, _three(_comb(Kind.AnyOf, 2), _time(T0), _time(T0 + 1)), INTERVAL);
    }

    // ---------------------------------------------------------------------------------------------
    // Golden vectors shared with src/rules/rules.test.ts (the TypeScript encoders must produce the same bytes)
    // ---------------------------------------------------------------------------------------------

    function test_goldenVectors_matchTheTypeScriptEncoders() public {
        Node[] memory nodes = new Node[](4);
        nodes[0] = _comb(Kind.AnyOf, 14);
        nodes[1] = _priceWithSecondary(address(0xFEED01), address(0xFEED02), 6, 150, Op.Lt, 5_000_000);
        nodes[1].maxStaleness = 3600;
        nodes[2] = _time(1_800_000_000);
        nodes[3] = _drawdown(2000);
        assertEq(factory.paramsHashOf(address(0xA11CE), bytes32(uint256(1)), nodes, 3600), GOLDEN_PARAMS_HASH);
    }

    // ---------------------------------------------------------------------------------------------
    // PriceCross
    // ---------------------------------------------------------------------------------------------

    function test_priceCross_lt_isStrict() public {
        RuleModule m = _make(_one(_price(address(feed), Op.Lt, 10_000_000, 3600)));
        (bool t,) = m.check();
        assertFalse(t, "equal is not a cross");
        feed.push(9_999_999);
        (bool t2, uint8 r2) = m.check();
        assertTrue(t2);
        assertEq(r2, RuleReasons.PRICE);
    }

    function test_priceCross_gt_isStrict() public {
        RuleModule m = _make(_one(_price(address(feed), Op.Gt, 10_000_000, 3600)));
        (bool t,) = m.check();
        assertFalse(t);
        feed.push(10_000_001);
        (t,) = m.check();
        assertTrue(t);
        feed.push(9_000_000);
        (t,) = m.check();
        assertFalse(t);
    }

    function test_priceCross_staleness_exactMaxAgeIsFresh() public {
        RuleModule m = _make(_one(_price(address(feed), Op.Lt, 20_000_000, 3600)));
        (bool t,) = m.check();
        assertTrue(t);
        vm.warp(T0 + 3600);
        (t,) = m.check();
        assertTrue(t, "exactly maxStaleness old");
        vm.warp(T0 + 3601);
        (t,) = m.check();
        assertFalse(t, "one second older");
    }

    function test_priceCross_futureUpdatedAt_isNotTrusted() public {
        RuleModule m = _make(_one(_price(address(feed), Op.Lt, 20_000_000, 3600)));
        feed.setRaw(5, 1, block.timestamp + 1, 5);
        (bool t,) = m.check();
        assertFalse(t);
        feed.setRaw(5, 1, block.timestamp, 5);
        (t,) = m.check();
        assertTrue(t);
        feed.setRaw(5, 1, 0, 5); // never updated
        (t,) = m.check();
        assertFalse(t);
    }

    function test_priceCross_nonPositiveAndIncompleteRound() public {
        RuleModule m = _make(_one(_price(address(feed), Op.Lt, 20_000_000, 3600)));
        feed.setRaw(5, 0, block.timestamp, 5);
        (bool t,) = m.check();
        assertFalse(t, "zero");
        feed.setRaw(5, -1, block.timestamp, 5);
        (t,) = m.check();
        assertFalse(t, "negative");
        feed.setRaw(5, 1, block.timestamp, 4);
        (t,) = m.check();
        assertFalse(t, "answeredInRound < roundId");
        feed.setRaw(5, 1, block.timestamp, 6);
        (t,) = m.check();
        assertTrue(t, "answered in a later round is complete");
    }

    function test_priceCross_unusableFeeds_neverTrigger() public {
        RuleModule m = _make(_one(_price(address(feed), Op.Lt, 20_000_000, 3600)));
        feed.setReverts(true);
        (bool t,) = m.check();
        assertFalse(t, "reverting feed");

        MalformedFeed bad = new MalformedFeed();
        RuleModule m2 = _make(_one(_price(address(bad), Op.Lt, 20_000_000, 3600)));
        (t,) = m2.check();
        assertFalse(t, "short return");
        bad.setMode(1);
        (t,) = m2.check();
        assertFalse(t, "roundId beyond uint80");

        RuleModule m3 = _make(_one(_price(address(feed2), Op.Gt, 1, 3600)));
        feed2.setRaw(1, int256(PriceCross.MAX_ANSWER) + 1, block.timestamp, 1);
        (t,) = m3.check();
        assertFalse(t, "absurd answer");
        feed2.setRaw(1, int256(PriceCross.MAX_ANSWER), block.timestamp, 1);
        (t,) = m3.check();
        assertTrue(t);
    }

    function test_priceCross_secondary_agreementAndFailClosed() public {
        // fires only when both feeds are usable and within 1% of each other
        RuleModule m = _make(_one(_priceWithSecondary(address(feed), address(feed2), 8, 100, Op.Lt, 20_000_000)));
        (bool t,) = m.check();
        assertTrue(t, "equal feeds");

        feed2.push(10_100_000); // exactly +1% of the primary: still within
        (t,) = m.check();
        assertTrue(t, "deviation exactly at the bound");
        feed2.push(10_100_001);
        (t,) = m.check();
        assertFalse(t, "just beyond the bound");
        feed2.push(9_900_000);
        (t,) = m.check();
        assertTrue(t, "-1%");
        feed2.push(9_899_999);
        (t,) = m.check();
        assertFalse(t, "just under -1%");

        feed2.push(10_000_000);
        feed2.setReverts(true);
        (t,) = m.check();
        assertFalse(t, "secondary down");
        feed2.setReverts(false);
        feed2.setRaw(9, 10_000_000, block.timestamp - 7200, 9);
        (t,) = m.check();
        assertFalse(t, "secondary stale");
    }

    function test_priceCross_secondary_withOtherDecimals() public {
        MockFeed wide = new MockFeed(18, 0.1e18);
        RuleModule m = _make(_one(_priceWithSecondary(address(feed), address(wide), 18, 100, Op.Lt, 20_000_000)));
        (bool t,) = m.check();
        assertTrue(t);
        wide.push(0.1011e18);
        (t,) = m.check();
        assertFalse(t, "1.1% apart");
        wide.push(0.101e18);
        (t,) = m.check();
        assertTrue(t, "1% apart");
    }

    function testFuzz_priceCross_matchesReference(
        uint80 roundId,
        int128 answer,
        uint64 age,
        bool future,
        uint80 answeredInRound,
        uint32 maxStaleness,
        uint128 level,
        bool gt
    ) public {
        maxStaleness = uint32(bound(maxStaleness, 1, type(uint32).max));
        level = uint128(bound(level, 1, PriceCross.MAX_ANSWER));
        RuleModule m = _make(_one(_price(address(feed), gt ? Op.Gt : Op.Lt, level, maxStaleness)));
        uint256 updatedAt = future ? block.timestamp + 1 + (age % 1000) : (age > block.timestamp ? 0 : block.timestamp - age);
        feed.setRaw(roundId, answer, updatedAt, answeredInRound);

        bool usable = answer > 0 && uint256(uint128(answer)) <= PriceCross.MAX_ANSWER && answeredInRound >= roundId && updatedAt != 0
            && updatedAt <= block.timestamp && block.timestamp - updatedAt <= maxStaleness;
        bool expected = usable && (gt ? uint256(uint128(answer)) > level : uint256(uint128(answer)) < level);
        (bool t, uint8 r) = m.check();
        assertEq(t, expected);
        assertEq(r, expected ? RuleReasons.PRICE : 0);
    }

    // ---------------------------------------------------------------------------------------------
    // HealthFactorBelow, TimeAfter, DrawdownBelow
    // ---------------------------------------------------------------------------------------------

    function test_healthFactor_belowLevel() public {
        RuleModule m = _make(_one(_hf(address(market), 1.2e18)));
        (bool t,) = m.check();
        assertFalse(t, "no debt: health factor is max");
        market.set(1000e18, 500e18, 1.2e18);
        (t,) = m.check();
        assertFalse(t, "equal is not below");
        market.set(1000e18, 500e18, 1.2e18 - 1);
        (bool t2, uint8 r2) = m.check();
        assertTrue(t2);
        assertEq(r2, RuleReasons.HEALTH);
        market.set(1000e18, 0, 0);
        (t,) = m.check();
        assertFalse(t, "no debt never fires, whatever the reported factor");
    }

    function test_healthFactor_unusableMarket_neverTriggers() public {
        RuleModule m = _make(_one(_hf(address(market), 1.2e18)));
        market.set(1000e18, 500e18, 1);
        market.setReverts(true);
        (bool t,) = m.check();
        assertFalse(t);
        market.setReverts(false);
        market.setShortReturn(true);
        (t,) = m.check();
        assertFalse(t);
    }

    function test_timeAfter_isInclusive() public {
        RuleModule m = _make(_one(_time(T0 + 100)));
        (bool t,) = m.check();
        assertFalse(t);
        vm.warp(T0 + 99);
        (t,) = m.check();
        assertFalse(t);
        vm.warp(T0 + 100);
        (bool t2, uint8 r2) = m.check();
        assertTrue(t2);
        assertEq(r2, RuleReasons.TIME);
    }

    function test_drawdown_thresholds() public {
        RuleModule m = _make(_one(_drawdown(2000))); // 20%
        spy.setNav(1, 1000e18, true, 800e18, true); // exactly 20%
        (bool t, uint8 r) = m.check();
        assertTrue(t);
        assertEq(r, RuleReasons.DRAWDOWN);
        spy.setNav(1, 1000e18, true, 800e18 + 1, true);
        (t,) = m.check();
        assertFalse(t, "just under 20%");
        spy.setNav(1, 1000e18, true, 1200e18, true);
        (t,) = m.check();
        assertFalse(t, "a gain");
        spy.setNav(1, 1000e18, true, 0, true);
        (t,) = m.check();
        assertTrue(t, "total loss");
    }

    function test_drawdown_failsClosed() public {
        RuleModule m = _make(_one(_drawdown(1)));
        spy.setNav(1, 1000e18, true, 0, false);
        (bool t,) = m.check();
        assertFalse(t, "current value incomplete");
        spy.setNav(1, 1000e18, false, 0, true);
        (t,) = m.check();
        assertFalse(t, "entry value incomplete");
        spy.setNav(1, 0, true, 0, true);
        (t,) = m.check();
        assertFalse(t, "no entry value");
        spy.setNav(2, 1000e18, true, 0, true);
        (t,) = m.check();
        assertFalse(t, "take already exited");
        spy.setNav(0, 1000e18, true, 0, true);
        (t,) = m.check();
        assertFalse(t, "take unknown");
        spy.setNav(1, 1000e18, true, 0, true);
        (t,) = m.check();
        assertTrue(t);
    }

    function testFuzz_drawdownDecide_matchesReference(uint128 entry, uint128 current, uint16 bps, bool entryComplete, bool currentComplete) public pure {
        bool expected;
        if (entryComplete && currentComplete && entry != 0 && current < entry && bps != 0 && bps <= 10_000) {
            // loss/entry >= bps/10000 in wide arithmetic
            expected = uint256(entry - current) * 10_000 >= uint256(bps) * uint256(entry);
        }
        assertEq(DrawdownBelow.decide(entry, entryComplete, current, currentComplete, bps), expected);
    }

    // ---------------------------------------------------------------------------------------------
    // Combinators
    // ---------------------------------------------------------------------------------------------

    function test_anyOf_firesOnTheFirstTriggeredChild_withItsReason() public {
        RuleModule m = _make(_three(_comb(Kind.AnyOf, 6), _time(T0 + 100), _drawdown(1000)));
        (bool t,) = m.check();
        assertFalse(t);
        spy.setNav(1, 100e18, true, 80e18, true);
        (bool t1, uint8 r1) = m.check();
        assertTrue(t1);
        assertEq(r1, RuleReasons.DRAWDOWN);
        vm.warp(T0 + 100);
        (t1, r1) = m.check();
        assertTrue(t1);
        assertEq(r1, RuleReasons.TIME, "first child in index order");
    }

    function test_allOf_needsEveryChild() public {
        RuleModule m = _make(_three(_comb(Kind.AllOf, 6), _time(T0 + 100), _drawdown(1000)));
        spy.setNav(1, 100e18, true, 80e18, true);
        (bool t,) = m.check();
        assertFalse(t, "time not reached");
        vm.warp(T0 + 100);
        (bool t1, uint8 r1) = m.check();
        assertTrue(t1);
        assertEq(r1, RuleReasons.TIME, "reason of the first child");
        spy.setNav(1, 100e18, true, 95e18, true);
        (t,) = m.check();
        assertFalse(t, "drawdown gone");
    }

    function test_nestedTree() public {
        // AnyOf( AllOf(time, hf), price )
        Node[] memory nodes = new Node[](5);
        nodes[0] = _comb(Kind.AnyOf, 0x6); // children 1, 2
        nodes[1] = _comb(Kind.AllOf, 0x18); // children 3, 4
        nodes[2] = _price(address(feed), Op.Lt, 5_000_000, 3600);
        nodes[3] = _time(T0 + 50);
        nodes[4] = _hf(address(market), 1.1e18);
        RuleModule m = _make(nodes);
        market.set(100e18, 50e18, 1.0e18);
        (bool t,) = m.check();
        assertFalse(t);
        vm.warp(T0 + 50);
        feed.push(10_000_000); // keep the primary fresh at the new time
        (bool t1, uint8 r1) = m.check();
        assertTrue(t1);
        assertEq(r1, RuleReasons.TIME);
        market.set(100e18, 50e18, 1.5e18);
        (t,) = m.check();
        assertFalse(t);
        feed.push(4_000_000);
        (t1, r1) = m.check();
        assertTrue(t1);
        assertEq(r1, RuleReasons.PRICE);
    }

    // ---------------------------------------------------------------------------------------------
    // poke
    // ---------------------------------------------------------------------------------------------

    function test_poke_exitsOnlyWhenTriggered_andOnlyItsOwnTake() public {
        RuleModule m = _make(_one(_time(T0 + 100)));
        m.poke();
        assertEq(spy.exitCalls(), 0);
        assertEq(spy.otherCalls(), 0);
        vm.warp(T0 + 100);
        address anyone = makeAddr("anyone");
        vm.prank(anyone);
        m.poke();
        assertEq(spy.exitCalls(), 1);
        assertEq(spy.lastTakeId(), TAKE);
        assertEq(spy.lastReason(), RuleReasons.TIME);
        assertEq(spy.lastCaller(), address(m));
        assertEq(spy.otherCalls(), 0, "no other state-changing call reached the vault");
        assertEq(address(m).balance, 0);
    }

    /// S4: the module takes HBAR only through `receive` (the reserve that pays its scheduled pokes); no other entry is payable.
    function test_poke_hasNoPayableEntry_onlyReceive() public {
        RuleModule m = _make(_one(_time(T0 + 100)));
        vm.deal(address(this), 1 ether);
        (bool ok,) = address(m).call{value: 1}(abi.encodeCall(RuleModule.poke, ()));
        assertFalse(ok, "poke is not payable");
        (ok,) = address(m).call{value: 1}(abi.encodeWithSignature("arm()"));
        assertFalse(ok, "arm is not payable");
        (ok,) = address(m).call{value: 1}(hex"deadbeef");
        assertFalse(ok, "no payable fallback");
        (ok,) = address(m).call{value: 7}("");
        assertTrue(ok, "receive accepts the reserve");
        assertEq(address(m).balance, 7);
    }
}

/// @notice The real TakeVault with a rule module from the factory: approval by code hash, registration, a price cross that exits through
///         the committed routes, and the take-isolation guarantees.
contract RuleModuleVaultTest is VaultFixture, RuleNodes {
    RuleModuleFactory internal factory;

    function setUp() public override {
        super.setUp();
        factory = new RuleModuleFactory();
    }

    function _approve() internal {
        bytes32 codehash = factory.cloneCodehash();
        vm.prank(owner);
        vault.approveRuleTemplate(codehash, true);
    }

    function _priceRule(bytes32 takeId, uint256 level) internal returns (RuleModule) {
        return RuleModule(payable(factory.create(address(vault), takeId, _one(_price(address(hbarFeed), Op.Lt, level, 3600)), INTERVAL)));
    }

    /// @dev An open take that holds `amount` WHBAR (minted by the scripted adapter) and a V1 exit route WHBAR -> USDC.
    function _openHolding(bytes32 takeId, uint256 amount) internal {
        _open(takeId);
        vm.prank(operator);
        vault.execute(takeId, address(scripted), _scripted(address(0), 0, address(whbar), amount));
    }

    function test_approvedModule_registers_and_priceCross_exitsThroughCommittedRoutes() public {
        _approve();
        _openHolding(TAKE, 50e8);
        RuleModule m = _priceRule(TAKE, 5_000_000); // below $0.05
        vm.prank(operator);
        vault.registerRule(TAKE, address(m));
        (, address rule,,,,,) = vault.takeInfo(TAKE);
        assertEq(rule, address(m));

        // $0.10: nothing happens, whoever pokes
        vm.prank(attacker);
        m.poke();
        (TakeVault.TakeStatus status,,,,,,) = vault.takeInfo(TAKE);
        assertEq(uint8(status), uint8(TakeVault.TakeStatus.Open));

        // the price crosses
        hbarFeed.push(4_000_000);
        uint256 usdcBefore = usdc.balanceOf(address(vault));
        vm.expectEmit(true, true, false, true);
        emit TakeVault.TakeExited(TAKE, RuleReasons.PRICE, address(m), true);
        vm.prank(attacker); // permissionless
        m.poke();
        (status,,,,,,) = vault.takeInfo(TAKE);
        assertEq(uint8(status), uint8(TakeVault.TakeStatus.Exited));
        assertEq(vault.held(TAKE, address(whbar)), 0);
        assertGt(usdc.balanceOf(address(vault)), usdcBefore, "sold through the committed V1 route");
    }

    function test_poke_afterTheFeedGoesStale_doesNotExit() public {
        _approve();
        _openHolding(TAKE, 50e8);
        RuleModule m = _priceRule(TAKE, 5_000_000);
        vm.prank(operator);
        vault.registerRule(TAKE, address(m));
        hbarFeed.push(4_000_000);
        vm.warp(block.timestamp + 3601);
        (bool t,) = m.check();
        assertFalse(t);
        m.poke();
        (TakeVault.TakeStatus status,,,,,,) = vault.takeInfo(TAKE);
        assertEq(uint8(status), uint8(TakeVault.TakeStatus.Open), "no exit on an untrusted answer");
    }

    function test_poke_whilePaused_stillExits() public {
        _approve();
        _openHolding(TAKE, 50e8);
        RuleModule m = _priceRule(TAKE, 5_000_000);
        vm.prank(operator);
        vault.registerRule(TAKE, address(m));
        vm.prank(owner);
        vault.setPaused(true);
        hbarFeed.push(4_000_000);
        m.poke();
        (TakeVault.TakeStatus status,,,,,,) = vault.takeInfo(TAKE);
        assertEq(uint8(status), uint8(TakeVault.TakeStatus.Exited));
    }

    function test_unapprovedCodehash_isRejected() public {
        _openHolding(TAKE, 50e8);
        RuleModule m = _priceRule(TAKE, 5_000_000);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.RuleTemplateNotApproved.selector, address(m).codehash));
        vault.registerRule(TAKE, address(m));
    }

    function test_codehashOfAnotherFactory_isRejected() public {
        _approve();
        _openHolding(TAKE, 50e8);
        RuleModuleFactory rogue = new RuleModuleFactory();
        address m = rogue.create(address(vault), TAKE, _one(_time(0 + 1)), INTERVAL);
        bytes memory expected = abi.encodeWithSelector(TakeVault.RuleTemplateNotApproved.selector, rogue.cloneCodehash());
        vm.prank(operator);
        vm.expectRevert(expected);
        vault.registerRule(TAKE, m);

        // a directly deployed module of the same source (not a clone) has other code
        RuleModule direct = new RuleModule(address(this));
        direct.initialize(address(vault), TAKE, _one(_time(1)), INTERVAL);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(TakeVault.RuleTemplateNotApproved.selector, address(direct).codehash));
        vault.registerRule(TAKE, address(direct));
    }

    function test_revokedApproval_isRejected() public {
        _approve();
        bytes32 codehash = factory.cloneCodehash();
        vm.prank(owner);
        vault.approveRuleTemplate(codehash, false);
        _openHolding(TAKE, 50e8);
        RuleModule m = _priceRule(TAKE, 5_000_000);
        bytes memory expected = abi.encodeWithSelector(TakeVault.RuleTemplateNotApproved.selector, factory.cloneCodehash());
        vm.prank(operator);
        vm.expectRevert(expected);
        vault.registerRule(TAKE, address(m));
    }

    function test_oneApproval_coversEveryComposition() public {
        _approve();
        _openHolding(TAKE, 50e8);
        _openHolding(TAKE2, 50e8);
        RuleModule a = _priceRule(TAKE, 5_000_000);
        RuleModule b = RuleModule(payable(factory.create(address(vault), TAKE2, _three(_comb(Kind.AnyOf, 6), _time(block.timestamp + 5), _drawdown(500)), 86_400)));
        vm.startPrank(operator);
        vault.registerRule(TAKE, address(a));
        vault.registerRule(TAKE2, address(b));
        vm.stopPrank();
        assertEq(address(a).codehash, address(b).codehash);
    }

    function test_moduleOfTakeA_cannotExitTakeB() public {
        _approve();
        _openHolding(TAKE, 50e8);
        _openHolding(TAKE2, 50e8);
        RuleModule a = _priceRule(TAKE, 5_000_000);
        vm.startPrank(operator);
        vault.registerRule(TAKE, address(a));
        // A's module cannot be registered for B: it reports another take
        vm.expectRevert(abi.encodeWithSelector(TakeVault.RuleTakeMismatch.selector, TAKE2, TAKE));
        vault.registerRule(TAKE2, address(a));
        vm.stopPrank();

        hbarFeed.push(4_000_000);
        // even triggered, A's module has no standing on take B
        vm.prank(address(a));
        vm.expectRevert(TakeVault.NotAuthorized.selector);
        vault.exit(TAKE2, RuleReasons.PRICE);

        a.poke();
        (TakeVault.TakeStatus statusA,,,,,,) = vault.takeInfo(TAKE);
        (TakeVault.TakeStatus statusB,,,,,,) = vault.takeInfo(TAKE2);
        assertEq(uint8(statusA), uint8(TakeVault.TakeStatus.Exited));
        assertEq(uint8(statusB), uint8(TakeVault.TakeStatus.Open), "take B untouched");
        assertEq(vault.held(TAKE2, address(whbar)), 50e8);
    }

    function test_moduleOfAnotherVault_cannotExitThisOne() public {
        _approve();
        _openHolding(TAKE, 50e8);
        TakeVault other = new TakeVault(owner, operator);
        RuleModule foreign = RuleModule(payable(factory.create(address(other), TAKE, _one(_time(1)), INTERVAL)));
        vm.prank(operator);
        vault.registerRule(TAKE, address(foreign)); // codehash and take id match; it is simply bound to the other vault
        vm.expectRevert(abi.encodeWithSelector(TakeVault.TakeNotOpen.selector, TAKE));
        foreign.poke(); // exits on `other`, where the take does not exist
        (TakeVault.TakeStatus status,,,,,,) = vault.takeInfo(TAKE);
        assertEq(uint8(status), uint8(TakeVault.TakeStatus.Open));
    }

    function test_drawdownRule_overTheRealVault() public {
        _approve();
        _open(TAKE); // value recorded at open: 10,000 WHBAR ($1,000) + 5,000 USDC (HBAR has no feed) = $6,000
        RuleModule m = RuleModule(payable(factory.create(address(vault), TAKE, _one(_drawdown(1000)), INTERVAL))); // 10%
        vm.prank(operator);
        vault.registerRule(TAKE, address(m));
        (bool t,) = m.check();
        assertFalse(t);
        hbarFeed.push(5_000_000); // WHBAR halves: the vault loses $500 of $6,000 (8.3%)
        (t,) = m.check();
        assertFalse(t);
        hbarFeed.push(4_000_000); // loses $600 = exactly 10%
        (bool t2, uint8 r2) = m.check();
        assertTrue(t2);
        assertEq(r2, RuleReasons.DRAWDOWN);
        m.poke();
        (TakeVault.TakeStatus status,,,,,,) = vault.takeInfo(TAKE);
        assertEq(uint8(status), uint8(TakeVault.TakeStatus.Exited));
    }

    function test_moduleCannotMoveFunds_noFundsNoAllowance() public {
        _approve();
        _openHolding(TAKE, 50e8);
        RuleModule m = _priceRule(TAKE, 5_000_000);
        vm.prank(operator);
        vault.registerRule(TAKE, address(m));
        assertEq(address(m).balance, 0);
        assertEq(whbar.balanceOf(address(m)), 0);
        assertEq(whbar.allowance(address(vault), address(m)), 0);
        assertEq(usdc.allowance(address(vault), address(m)), 0);
        // it is not an operator or owner either
        vm.prank(address(m));
        vm.expectRevert(TakeVault.NotOperator.selector);
        vault.openTake(keccak256("x"), _routes(address(v1), 100));
        vm.prank(address(m));
        vm.expectRevert(TakeVault.NotOwner.selector);
        vault.withdraw(address(usdc), 1);
    }
}
