// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {SymTest} from "halmos-cheatcodes/SymTest.sol";
import {TakeVault} from "../../src/TakeVault.sol";
import {ExitRoute} from "../../src/interfaces/ITakeVault.sol";
import {ExitMath} from "../../src/libraries/ExitMath.sol";
import {WatchToken, SymFeed, SymAdapter, SymRule} from "./TakeVaultHalmosMocks.sol";

/// @notice Symbolic proofs of the six TakeVault invariants (PROPOSAL 6.7, 6.20) on the real contract, plus the ExitMath bounds
///         (PROPOSAL 6.8: "the exit minOut math is proved once with Halmos"). Run from contracts/: `halmos --contract TakeVaultHalmos`
///         (npm run contracts:halmos selects every check_* of every contract).
///
/// Model: tokens are open-mint mocks (WatchToken) that flag any approval or transfer made by the vault to someone who is neither an
/// allowlisted adapter nor the owner. Adapters are SymAdapter: they pull a prover-chosen amount, mint a prover-chosen output to the vault or
/// to a thief, and try to forward what they pulled to the thief, so every guarantee must come from the vault's own checks. Feeds are
/// SymFeed with prover-chosen answers. Hedera's HTS precompile (0x167) has no code here: the vault's best-effort association treats that
/// as "not associated" and goes on, which is also what a plain EVM does.
///
/// Bounds (documented, like check_ceilDiv_isCeiling in the FlashExecutor suite): token amounts are < 2**64 (HBAR's total supply is
/// < 2**63 tinybars); the wide-division ExitMath checks use narrower ranges (see each function); the full range is fuzzed in
/// test/ExitMath.t.sol. Same-UTC-day behaviour only: the day rollover is covered by TakeVault.t.sol.
///
/// Vacuity guard: `reach_*` (TakeVaultHalmosReach) asserts false on each success path; `halmos --function ^reach_` must FAIL for every
/// one. Template strength: `checkBroken_*` run the same properties against vaults with one check removed and must find a counterexample.
interface IHevm {
    function assume(bool condition) external pure;
    function prank(address caller) external;
    function startPrank(address caller) external;
    function stopPrank() external;
    function deal(address who, uint256 amount) external;
}

abstract contract VaultHalmosBase is SymTest {
    IHevm internal constant vm = IHevm(address(uint160(uint256(keccak256("hevm cheat code")))));

    address internal constant OWNER = address(0xA11CE);
    address internal constant OP = address(0xB0B);
    address internal constant THIEF = address(0xBAD2);
    bytes32 internal constant TAKE = bytes32(uint256(1));
    bytes32 internal constant TAKE2 = bytes32(uint256(2));
    uint256 internal constant MAX = 2 ** 64;

    TakeVault internal vault;
    WatchToken internal tA; // 8 decimals (WHBAR-like)
    WatchToken internal tB; // 6 decimals (USDC-like)

    /// @dev The vault under test (real, or a deliberately broken variant).
    function _deploy() internal virtual returns (TakeVault) {
        return new TakeVault(OWNER, OP);
    }

    /// @dev Called on every success path of a guarded operation (reach_* overrides it with `assert(false)`).
    function _onSuccess() internal virtual {}

    function setUp() public virtual {
        vault = _deploy();
        tA = new WatchToken(8);
        tB = new WatchToken(6);
        tA.watch(address(vault));
        tB.watch(address(vault));
        tA.mint(address(vault), MAX);
        tB.mint(address(vault), MAX);
    }

    function _allow(address adapter) internal {
        vm.prank(OWNER);
        vault.setAdapter(adapter, true);
    }

    function _limits(address token, uint256 perTx, uint256 perDay) internal {
        vm.prank(OWNER);
        vault.setLimits(token, perTx, perDay);
    }

    function _open(bytes32 id, ExitRoute[] memory exits) internal {
        vm.prank(OP);
        vault.openTake(id, exits);
    }

    function _noRoutes() internal pure returns (ExitRoute[] memory) {
        return new ExitRoute[](0);
    }

    function _act(address tokenIn, uint256 amountIn, address tokenOut) internal pure returns (bytes memory) {
        return abi.encodeCall(SymAdapter.act, (tokenIn, amountIn, tokenOut, 0));
    }

    function _status(bytes32 id) internal view returns (TakeVault.TakeStatus status) {
        (status,,,,,,) = vault.takeInfo(id);
    }

    // ---- shared properties (so the reach_ and checkBroken_ runs use exactly the same bodies) ----

    /// Invariants 1 and 2: whatever an allowlisted adapter does, the declared output must reach the vault, at most `amount` leaves, the
    /// allowance is reset, and the vault only approved allowlisted adapters.
    function _propOutput(uint256 amount, uint256 pull, uint256 out, bool toThief) internal {
        vm.assume(amount > 0 && amount < MAX && pull < MAX && out < MAX);
        SymAdapter good = new SymAdapter(pull, out, toThief ? THIEF : address(0), THIEF, 0);
        _allow(address(good));
        _limits(address(tA), MAX, MAX);
        _open(TAKE, _noRoutes());
        uint256 inBefore = tA.balanceOf(address(vault));
        uint256 outBefore = tB.balanceOf(address(vault));

        vm.prank(OP);
        try vault.execute(TAKE, address(good), _act(address(tA), amount, address(tB))) {
            _onSuccess();
            assert(!toThief); // output minted to the thief never satisfies the vault
            assert(out > 0);
            assert(tB.balanceOf(address(vault)) > outBefore); // adapters return output to the vault
            assert(inBefore - tA.balanceOf(address(vault)) <= amount); // at most amountIn left
            assert(tA.allowance(address(vault), address(good)) == 0);
            assert(tA.balanceOf(THIEF) <= amount); // a hostile allowlisted adapter can divert at most the approved amount
            assert(!tA.bad() && !tB.bad());
        } catch {}
    }

    /// Invariant 3: per-tx and per-day caps (same UTC day).
    function _propLimits(uint256 perTx, uint256 perDay, uint256 a1, uint256 a2) internal {
        vm.assume(perTx <= perDay && perDay < MAX && a1 > 0 && a1 < MAX && a2 > 0 && a2 < MAX);
        SymAdapter good = new SymAdapter(0, 1, address(0), THIEF, 0);
        _allow(address(good));
        _limits(address(tA), perTx, perDay);
        _open(TAKE, _noRoutes());

        bool ok1;
        bool ok2;
        vm.prank(OP);
        try vault.execute(TAKE, address(good), _act(address(tA), a1, address(tB))) {
            ok1 = true;
        } catch {}
        vm.prank(OP);
        try vault.execute(TAKE, address(good), _act(address(tA), a2, address(tB))) {
            ok2 = true;
        } catch {}

        if (ok1) {
            _onSuccess();
            assert(perTx > 0 && a1 <= perTx && a1 <= perDay);
        }
        if (ok2) assert(perTx > 0 && a2 <= perTx);
        if (ok1 && ok2) assert(a1 + a2 <= perDay);
        assert(vault.spentToday(address(tA)) == (ok1 ? a1 : 0) + (ok2 ? a2 : 0));
    }

    /// Invariant 4: the exit calls only the committed adapter with the committed path, selling the take's holding, and its minOut is the
    /// on-chain price bound (ExitMath over the two feeds). A delivery below minOut leaves the take open and moves nothing.
    function _propExit(uint256 held, uint16 slippage, uint256 priceA, uint256 priceB, uint256 exitOut) internal {
        vm.assume(slippage <= 10_000 && held > 0 && held < MAX && exitOut < MAX);
        vm.assume(priceA > 0 && priceA < 2 ** 40 && priceB > 0 && priceB < 2 ** 40);
        SymFeed feedA = new SymFeed(8, 1, int256(priceA), block.timestamp, 1);
        SymFeed feedB = new SymFeed(8, 1, int256(priceB), block.timestamp, 1);
        vm.prank(OWNER);
        vault.setFeed(address(tA), address(feedA), 3600);
        vm.prank(OWNER);
        vault.setFeed(address(tB), address(feedB), 3600);

        SymAdapter good = new SymAdapter(0, held, address(0), THIEF, exitOut); // `act` mints `held` of the declared output to the vault
        SymAdapter never = new SymAdapter(0, 0, address(0), THIEF, MAX);
        _allow(address(good));
        bytes memory path = abi.encodePacked(address(tA), address(tB));
        ExitRoute[] memory exits = new ExitRoute[](1);
        exits[0] = ExitRoute({adapter: address(good), path: path, maxSlippageBps: slippage});
        _open(TAKE, exits);
        vm.prank(OP);
        vault.execute(TAKE, address(good), _act(address(0), 0, address(tA))); // the take now holds `held` of tA

        uint256 tbBefore = tB.balanceOf(address(vault));
        uint256 callsBefore = good.calls();
        vm.prank(OWNER);
        vault.exit(TAKE, 1);

        uint256 fair = ExitMath.fairOut(held, priceA, 8, 8, priceB, 8, 6);
        uint256 expected = ExitMath.minOut(fair, slippage);
        assert(never.calls() == 0); // only the committed adapter is ever called
        if (expected == 0) {
            assert(good.calls() == callsBefore); // dust: the route is refused, nothing is called
            assert(_status(TAKE) == TakeVault.TakeStatus.Open);
        } else if (exitOut >= expected) {
            _onSuccess();
            // The adapter's own record of the call (kept because the route succeeded): only the committed adapter, path and tokens, the
            // take's whole holding, and a minOut computed on-chain from the feeds and the committed slippage.
            assert(good.calls() == callsBefore + 1);
            assert(good.lastAmountIn() == held);
            assert(good.lastMinOut() == expected);
            assert(keccak256(good.lastPath()) == keccak256(path));
            assert(good.lastTokenIn() == address(tA) && good.lastTokenOut() == address(tB));
            assert(_status(TAKE) == TakeVault.TakeStatus.Exited);
            assert(tB.balanceOf(address(vault)) - tbBefore >= expected);
        } else {
            // Below minOut: the route reverted as a whole (the adapter's state with it) and the take is still open.
            assert(good.calls() == callsBefore);
            assert(_status(TAKE) == TakeVault.TakeStatus.Open);
            assert(tB.balanceOf(address(vault)) == tbBefore);
        }
        assert(!tA.bad() && !tB.bad());
    }

    /// Invariant 5: a rule exits only its own take, and only while check() is triggered.
    function _propRule(bool triggeredA, bool triggeredB) internal {
        SymRule ruleA = new SymRule(TAKE, triggeredA);
        SymRule ruleB = new SymRule(TAKE2, triggeredB);
        vm.prank(OWNER);
        vault.approveRuleTemplate(address(ruleA).codehash, true);
        _open(TAKE, _noRoutes());
        _open(TAKE2, _noRoutes());
        vm.prank(OP);
        vault.registerRule(TAKE, address(ruleA));
        vm.prank(OP);
        vault.registerRule(TAKE2, address(ruleB));

        vm.prank(address(ruleA));
        try vault.exit(TAKE2, 1) {
            assert(false); // another take's exit
        } catch {}

        SymRule rogue = new SymRule(TAKE, true); // approved code, triggered, but never registered
        vm.prank(address(rogue));
        try vault.exit(TAKE, 1) {
            assert(false);
        } catch {}

        vm.prank(address(ruleA));
        try vault.exit(TAKE, 1) {
            _onSuccess();
            assert(triggeredA);
            assert(_status(TAKE) == TakeVault.TakeStatus.Exited);
            assert(_status(TAKE2) == TakeVault.TakeStatus.Open);
        } catch {
            assert(!triggeredA);
            assert(_status(TAKE) == TakeVault.TakeStatus.Open);
        }
    }
}

contract TakeVaultHalmos is VaultHalmosBase {
    // ---- 1. funds leave only to allowlisted adapters or the owner ----

    function check_execute_rejectsAdaptersNeverAllowed(address adapter, uint256 amount) public {
        SymAdapter good = new SymAdapter(0, 1, address(0), THIEF, 0);
        _allow(address(good));
        _limits(address(tA), MAX, MAX);
        _open(TAKE, _noRoutes());
        vm.assume(adapter != address(good));
        vm.prank(OP);
        try vault.execute(TAKE, adapter, _act(address(tA), amount, address(tB))) {
            assert(false);
        } catch {}
    }

    function check_withdraw_alwaysToOwner(address caller, uint256 amount, bool isToken) public {
        vm.assume(amount > 0 && amount < MAX);
        address token = isToken ? address(tA) : address(0);
        vm.deal(address(vault), MAX);
        uint256 ownerBefore = isToken ? tA.balanceOf(OWNER) : OWNER.balance;
        uint256 vaultBefore = isToken ? tA.balanceOf(address(vault)) : address(vault).balance;
        vm.prank(caller);
        try vault.withdraw(token, amount) {
            assert(caller == OWNER); // nobody else can withdraw
            uint256 ownerAfter = isToken ? tA.balanceOf(OWNER) : OWNER.balance;
            uint256 vaultAfter = isToken ? tA.balanceOf(address(vault)) : address(vault).balance;
            assert(ownerAfter == ownerBefore + amount); // always to the owner
            assert(vaultAfter == vaultBefore - amount);
            assert(!tA.bad());
        } catch {
            assert(caller != OWNER);
        }
    }

    function check_operatorCannotMoveFundsToItself(uint256 amount, uint256 pull, uint256 out) public {
        vm.assume(amount > 0 && amount < MAX && pull < MAX && out < MAX);
        SymAdapter good = new SymAdapter(pull, out, address(0), OP, 0); // the "thief" is the operator
        _allow(address(good));
        _limits(address(tA), MAX, MAX);
        _open(TAKE, _noRoutes());
        vm.prank(OP);
        try vault.execute(TAKE, address(good), _act(address(tA), amount, address(tB))) {} catch {}
        vm.prank(OP);
        try vault.exit(TAKE, 1) {} catch {}
        assert(tA.balanceOf(OP) <= amount); // bounded by what was approved for the call
        assert(tB.balanceOf(OP) == 0);
        assert(!tA.bad() && !tB.bad());
    }

    // ---- 2. adapters return output only to the vault ----

    function check_execute_outputReachesTheVault(uint256 amount, uint256 pull, uint256 out, bool toThief) public {
        _propOutput(amount, pull, out, toThief);
    }

    // ---- 3. execute cannot exceed the per-tx or per-day limits ----

    function check_execute_neverExceedsLimits(uint256 perTx, uint256 perDay, uint256 a1, uint256 a2) public {
        _propLimits(perTx, perDay, a1, a2);
    }

    function check_execute_needsALimit(uint256 amount) public {
        SymAdapter good = new SymAdapter(0, 1, address(0), THIEF, 0);
        _allow(address(good));
        _open(TAKE, _noRoutes());
        vm.prank(OP);
        try vault.execute(TAKE, address(good), _act(address(tA), amount, address(tB))) {
            assert(false);
        } catch {}
    }

    // ---- 4. exit uses only committed routes; minOut is computed on-chain from the feeds ----

    function check_exit_committedRouteOnChainMinOut(uint256 held, uint16 slippage, uint256 priceA, uint256 priceB, uint256 exitOut) public {
        _propExit(held, slippage, priceA, priceB, exitOut);
    }

    /// @dev No oracle answer, no exit: a stale, non-positive or incomplete answer fails the route instead of exiting at an unchecked price.
    function check_exit_refusesBadOracleAnswers(int256 answer, uint256 updatedAt, uint80 roundId, uint80 answeredInRound, uint256 maxStaleness)
        public
    {
        vm.assume(maxStaleness > 0 && maxStaleness < 2 ** 32);
        SymFeed feedA = new SymFeed(8, roundId, answer, updatedAt, answeredInRound);
        SymFeed feedB = new SymFeed(8, 1, 100_000_000, block.timestamp, 1);
        vm.prank(OWNER);
        vault.setFeed(address(tA), address(feedA), uint32(maxStaleness));
        vm.prank(OWNER);
        vault.setFeed(address(tB), address(feedB), 3600);
        SymAdapter good = new SymAdapter(0, MAX / 2, address(0), THIEF, MAX);
        _allow(address(good));
        ExitRoute[] memory exits = new ExitRoute[](1);
        exits[0] = ExitRoute({adapter: address(good), path: abi.encodePacked(address(tA), address(tB)), maxSlippageBps: 100});
        _open(TAKE, exits);
        vm.prank(OP);
        vault.execute(TAKE, address(good), _act(address(0), 0, address(tA)));
        uint256 callsBefore = good.calls();
        vm.prank(OWNER);
        vault.exit(TAKE, 1);
        bool fresh = answer > 0 && answeredInRound >= roundId && updatedAt != 0 && updatedAt <= block.timestamp && block.timestamp - updatedAt <= maxStaleness;
        if (!fresh) {
            assert(good.calls() == callsBefore); // the adapter was never asked to sell
            assert(_status(TAKE) == TakeVault.TakeStatus.Open);
        }
    }

    // ---- 5. a rule module triggers only its own take's exit, and only when check() is true ----

    function check_rule_onlyOwnTakeAndOnlyWhenTriggered(bool triggeredA, bool triggeredB) public {
        _propRule(triggeredA, triggeredB);
    }

    function check_exit_authorization(address caller) public {
        _open(TAKE, _noRoutes());
        vm.assume(caller != OWNER && caller != OP);
        vm.prank(caller);
        try vault.exit(TAKE, 1) {
            assert(false);
        } catch {}
    }

    function check_registerRule_needsApprovedCodehashAndTake(bool approved, bool rightTake) public {
        SymRule rule = new SymRule(rightTake ? TAKE : TAKE2, true);
        if (approved) {
            vm.prank(OWNER);
            vault.approveRuleTemplate(address(rule).codehash, true);
        }
        _open(TAKE, _noRoutes());
        vm.prank(OP);
        try vault.registerRule(TAKE, address(rule)) {
            assert(approved && rightTake);
        } catch {
            assert(!approved || !rightTake);
        }
    }

    // ---- 6. the owner can always withdraw and revoke, even while paused ----

    function check_owner_withdrawsAndRevokes_evenPaused(bool paused, bool takeOpen, uint256 amount) public {
        vm.assume(amount > 0 && amount < MAX);
        if (takeOpen) _open(TAKE, _noRoutes());
        if (paused) {
            vm.prank(OWNER);
            vault.setPaused(true);
        }
        uint256 ownerBefore = tA.balanceOf(OWNER);
        vm.prank(OWNER);
        vault.withdraw(address(tA), amount); // never reverts for lack of permission or because of pause
        assert(tA.balanceOf(OWNER) == ownerBefore + amount);
        vm.prank(OWNER);
        vault.revokeOperator();
        assert(vault.operator() == address(0));
        vm.prank(OWNER);
        vault.setPaused(false);
        assert(!vault.paused());
    }

    function check_pause_stopsTheAgentButNotTheExit(bool byOwner) public {
        SymAdapter good = new SymAdapter(0, 1, address(0), THIEF, 0);
        _allow(address(good));
        _limits(address(tA), MAX, MAX);
        _open(TAKE, _noRoutes());
        vm.prank(OWNER);
        vault.setPaused(true);

        vm.prank(OP);
        try vault.execute(TAKE, address(good), _act(address(tA), 1, address(tB))) {
            assert(false);
        } catch {}
        vm.prank(OP);
        try vault.openTake(TAKE2, _noRoutes()) {
            assert(false);
        } catch {}
        vm.prank(byOwner ? OWNER : OP);
        vault.exit(TAKE, 1); // does not revert while paused
        assert(_status(TAKE) == TakeVault.TakeStatus.Exited);
    }

    function check_ownership_twoStep(address next, address stranger) public {
        vm.assume(next != address(0) && next != OWNER && stranger != next && stranger != address(0));
        vm.prank(OWNER);
        vault.transferOwnership(next);
        assert(vault.owner() == OWNER); // nothing changes until accepted
        vm.prank(stranger);
        try vault.acceptOwnership() {
            assert(false);
        } catch {}
        vm.prank(next);
        vault.acceptOwnership();
        assert(vault.owner() == next);
        vm.prank(OWNER);
        try vault.withdraw(address(tA), 1) {
            assert(false);
        } catch {}
    }

    // ---- operator-only entry points ----

    function check_operatorOnly(address caller) public {
        vm.assume(caller != OP);
        vm.prank(caller);
        try vault.openTake(TAKE, _noRoutes()) {
            assert(false);
        } catch {}
        _open(TAKE, _noRoutes());
        vm.prank(caller);
        try vault.execute(TAKE, address(this), "") {
            assert(false);
        } catch {}
        vm.prank(caller);
        try vault.registerRule(TAKE, address(this)) {
            assert(false);
        } catch {}
    }

    function check_ownerOnly(address caller, address target, uint256 a, uint256 b) public {
        vm.assume(caller != OWNER);
        vm.startPrank(caller);
        try vault.setOperator(target) {
            assert(false);
        } catch {}
        try vault.revokeOperator() {
            assert(false);
        } catch {}
        try vault.setLimits(target, a, b) {
            assert(false);
        } catch {}
        try vault.setAdapter(target, true) {
            assert(false);
        } catch {}
        try vault.approveRuleTemplate(bytes32(a), true) {
            assert(false);
        } catch {}
        try vault.setFeed(target, target, 1) {
            assert(false);
        } catch {}
        try vault.setPaused(true) {
            assert(false);
        } catch {}
        try vault.transferOwnership(target) {
            assert(false);
        } catch {}
        vm.stopPrank();
    }
}

/// @notice ExitMath proofs. The two wide-division checks are bounded (see each); the full range is covered by the fuzz tests.
contract ExitMathHalmos is SymTest {
    IHevm internal constant vm = IHevm(address(uint160(uint256(keccak256("hevm cheat code")))));

    /// Chainlink consumer checks are exact for every input: a positive answer, a complete round, a real updatedAt that is not ahead of now,
    /// and an age of at most maxStaleness (exactly the maximum is fresh).
    function check_priceValid_isExact(int256 answer, uint256 updatedAt, uint80 roundId, uint80 answeredInRound, uint256 nowTs, uint256 maxAge)
        public
        pure
    {
        bool got = ExitMath.priceValid(answer, updatedAt, roundId, answeredInRound, nowTs, maxAge);
        bool want = answer > 0 && answeredInRound >= roundId && updatedAt != 0 && updatedAt <= nowTs && nowTs - updatedAt <= maxAge;
        assert(got == want);
    }

    function check_priceValid_rejectsEachBadAnswer(uint256 updatedAt, uint80 roundId, uint256 nowTs, uint256 maxAge, int256 answer) public pure {
        vm.assume(answer <= 0);
        assert(!ExitMath.priceValid(answer, updatedAt, roundId, roundId, nowTs, maxAge)); // non-positive
        vm.assume(roundId > 0);
        assert(!ExitMath.priceValid(1, updatedAt, roundId, roundId - 1, nowTs, maxAge)); // incomplete round
        vm.assume(nowTs < type(uint256).max);
        assert(!ExitMath.priceValid(1, nowTs + 1, roundId, roundId, nowTs, maxAge)); // updatedAt ahead of now
    }

    function check_priceValid_ageBoundary(uint256 nowTs, uint256 maxAge, uint80 roundId) public pure {
        vm.assume(maxAge < nowTs);
        assert(ExitMath.priceValid(1, nowTs - maxAge, roundId, roundId, nowTs, maxAge)); // exactly the maximum age
        vm.assume(maxAge + 1 < nowTs);
        assert(!ExitMath.priceValid(1, nowTs - maxAge - 1, roundId, roundId, nowTs, maxAge)); // one second older
    }

    /// minOut never exceeds fair value. Bounded: fair < 2**12 (a 256-bit symbolic product feeding a division is slow for the SMT backend:
    /// 81 s at 2**12, a timeout at 2**20; the fuzz test testFuzz_minOut_bounds in ExitMath.t.sol covers the full uint128 range).
    function check_minOut_neverAboveFair(uint256 fair, uint256 bps) public pure {
        vm.assume(fair < 2 ** 12 && bps <= 10_000);
        assert(ExitMath.minOut(fair, bps) <= fair);
    }

    /// minOut is never below the exact slippage bound fair * (1 - bps / 10_000), and within one unit of it. Bounded: fair < 2**8.
    function check_minOut_atLeastTheSlippageBound(uint256 fair, uint256 bps) public pure {
        vm.assume(fair < 2 ** 8 && bps <= 10_000);
        uint256 m = ExitMath.minOut(fair, bps);
        assert(m * 10_000 >= fair * (10_000 - bps));
        assert(m * 10_000 < fair * (10_000 - bps) + 10_000);
    }

    /// Slippage of exactly 100% gives minOut 0 (the dust guard in the vault then refuses the route). The wider fixed-slippage variants of the
    /// two bounds above (fair < 2**20, one function per slippage) and a fixed-price fairOut floor over amounts < 2**64 were tried and time out
    /// at 180 s (a constant divisor still bit-blasts a 256-bit division), so they are not part of the suite; the fuzz tests
    /// testFuzz_minOut_bounds / testFuzz_minOut_monotoneInSlippage / testFuzz_fairOut_isFloorOfExactValue cover the wide range.
    function check_minOut_fullSlippageIsZero(uint256 fair) public pure {
        assert(ExitMath.minOut(fair, 10_000) == 0);
    }

    function check_minOut_rejectsSlippageAbove100Percent(uint256 fair, uint256 bps) public {
        vm.assume(bps > 10_000);
        try this.minOutExternal(fair, bps) returns (uint256) {
            assert(false);
        } catch {}
    }

    function minOutExternal(uint256 fair, uint256 bps) external pure returns (uint256) {
        return ExitMath.minOut(fair, bps);
    }

    /// fairOut is the floor of the exact value (8-dec feeds, 8-dec token in, 6-dec token out: e = 14, d = 16). Bounded: amount < 2**6 and
    /// both prices < 2**4 (a product of three symbolic words feeding a division is the SMT backend's worst case; the fixed-price variant over
    /// amounts < 2**64 timed out too, and testFuzz_fairOut_isFloorOfExactValue in ExitMath.t.sol covers the full range).
    function check_fairOut_isTheFloorOfTheExactValue(uint256 amountIn, uint256 priceIn, uint256 priceOut) public pure {
        vm.assume(amountIn < 2 ** 6 && priceIn > 0 && priceIn < 2 ** 4 && priceOut > 0 && priceOut < 2 ** 4);
        uint256 fair = ExitMath.fairOut(amountIn, priceIn, 8, 8, priceOut, 8, 6);
        uint256 num = amountIn * priceIn;
        uint256 den = priceOut * 100;
        assert(fair * den <= num); // never above the exact value
        assert((fair + 1) * den > num); // and the largest such integer
    }
}

/// @notice Reachability of every success path (expected to FAIL under `halmos --function ^reach_`: assert(false) is reached).
contract TakeVaultHalmosReach is VaultHalmosBase {
    function _onSuccess() internal pure override {
        assert(false);
    }

    function reach_execute(uint256 amount, uint256 pull, uint256 out, bool toThief) public {
        _propOutput(amount, pull, out, toThief);
    }

    function reach_limits(uint256 perTx, uint256 perDay, uint256 a1, uint256 a2) public {
        _propLimits(perTx, perDay, a1, a2);
    }

    function reach_exit(uint256 held, uint16 slippage, uint256 priceA, uint256 priceB, uint256 exitOut) public {
        _propExit(held, slippage, priceA, priceB, exitOut);
    }

    function reach_ruleExit(bool triggeredA, bool triggeredB) public {
        _propRule(triggeredA, triggeredB);
    }
}

// ---------------------------------------------------------------------------------------------
// Broken variants: `halmos --function ^checkBroken_` must report a counterexample for every function.
// ---------------------------------------------------------------------------------------------

/// @dev Skips the per-tx and per-day limits.
contract BrokenNoLimits is TakeVault {
    constructor(address o, address op) TakeVault(o, op) {}

    function _consume(address, uint256) internal pure override {}
}

/// @dev Never checks that the output arrived or how much left.
contract BrokenNoBalanceChecks is TakeVault {
    constructor(address o, address op) TakeVault(o, op) {}

    function _measure(Spend memory) internal pure override returns (uint256, uint256) {
        return (0, 0);
    }
}

/// @dev minOut computed above fair value (slippage applied in the wrong direction).
contract BrokenMinOutAboveFair is TakeVault {
    constructor(address o, address op) TakeVault(o, op) {}

    function _exitMinOut(address tokenIn, address tokenOut, uint256 amountIn, uint256 slippageBps) internal view override returns (uint256) {
        uint256 fair = ExitMath.fairOut(amountIn, 1, 0, 0, 1, 0, 0);
        tokenIn;
        tokenOut;
        slippageBps;
        return fair + 1;
    }
}

contract VaultHalmosBrokenLimits is VaultHalmosBase {
    function _deploy() internal override returns (TakeVault) {
        return new BrokenNoLimits(OWNER, OP);
    }

    function checkBroken_limits(uint256 perTx, uint256 perDay, uint256 a1, uint256 a2) public {
        _propLimits(perTx, perDay, a1, a2);
    }
}

contract VaultHalmosBrokenBalanceChecks is VaultHalmosBase {
    function _deploy() internal override returns (TakeVault) {
        return new BrokenNoBalanceChecks(OWNER, OP);
    }

    function checkBroken_output(uint256 amount, uint256 pull, uint256 out, bool toThief) public {
        _propOutput(amount, pull, out, toThief);
    }
}

contract VaultHalmosBrokenMinOut is VaultHalmosBase {
    function _deploy() internal override returns (TakeVault) {
        return new BrokenMinOutAboveFair(OWNER, OP);
    }

    function checkBroken_exitMinOut(uint256 held, uint16 slippage, uint256 priceA, uint256 priceB, uint256 exitOut) public {
        _propExit(held, slippage, priceA, priceB, exitOut);
    }
}
