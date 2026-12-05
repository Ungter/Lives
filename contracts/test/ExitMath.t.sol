// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {ExitMath} from "../src/libraries/ExitMath.sol";

/// @dev Makes the library's reverts observable with `vm.expectRevert`.
contract ExitMathHarness {
    function fairOut(uint256 a, uint256 pi, uint256 fdi, uint256 tdi, uint256 po, uint256 fdo, uint256 tdo) external pure returns (uint256) {
        return ExitMath.fairOut(a, pi, fdi, tdi, po, fdo, tdo);
    }

    function minOut(uint256 fair, uint256 bps) external pure returns (uint256) {
        return ExitMath.minOut(fair, bps);
    }

    function pow10(uint256 e) external pure returns (uint256) {
        return ExitMath.pow10(e);
    }
}

contract ExitMathTest is Test {
    ExitMathHarness internal h = new ExitMathHarness();

    // ---- priceValid ----

    function test_priceValid_fresh() public pure {
        assertTrue(ExitMath.priceValid(1, 1000, 5, 5, 1000, 60));
        assertTrue(ExitMath.priceValid(1, 940, 5, 6, 1000, 60), "answeredInRound ahead of the round is fine");
    }

    function test_priceValid_rejects_nonPositive() public pure {
        assertFalse(ExitMath.priceValid(0, 1000, 5, 5, 1000, 60));
        assertFalse(ExitMath.priceValid(-5, 1000, 5, 5, 1000, 60));
        assertFalse(ExitMath.priceValid(type(int256).min, 1000, 5, 5, 1000, 60));
    }

    function test_priceValid_rejects_incompleteRound() public pure {
        assertFalse(ExitMath.priceValid(1, 1000, 5, 4, 1000, 60));
    }

    function test_priceValid_rejects_updatedAtAheadOfNow_and_zero() public pure {
        assertFalse(ExitMath.priceValid(1, 1001, 5, 5, 1000, 60));
        assertFalse(ExitMath.priceValid(1, type(uint256).max, 5, 5, 1000, 60));
        assertFalse(ExitMath.priceValid(1, 0, 5, 5, 1000, type(uint256).max));
    }

    function test_priceValid_ageBoundary() public pure {
        assertTrue(ExitMath.priceValid(1, 940, 5, 5, 1000, 60), "exactly the max age");
        assertFalse(ExitMath.priceValid(1, 939, 5, 5, 1000, 60), "one second older");
        assertTrue(ExitMath.priceValid(1, 1000, 5, 5, 1000, 0), "age 0 with max 0");
    }

    function testFuzz_priceValid_matchesSpec(int256 answer, uint256 updatedAt, uint80 roundId, uint80 answeredInRound, uint256 nowTs, uint256 maxAge) public pure {
        bool expected = answer > 0 && answeredInRound >= roundId && updatedAt != 0 && updatedAt <= nowTs && nowTs - updatedAt <= maxAge;
        assertEq(ExitMath.priceValid(answer, updatedAt, roundId, answeredInRound, nowTs, maxAge), expected);
    }

    // ---- fairOut ----

    function test_fairOut_whbarToUsdc() public pure {
        // 1,000 WHBAR (8 dp) at $0.10 (8-dec feed) into USDC (6 dp) at $1.00: 100 USDC.
        assertEq(ExitMath.fairOut(1_000e8, 10_000_000, 8, 8, 100_000_000, 8, 6), 100e6);
    }

    function test_fairOut_usdcToWhbar_and_differentFeedDecimals() public pure {
        assertEq(ExitMath.fairOut(100e6, 100_000_000, 8, 6, 10_000_000, 8, 8), 1_000e8);
        // 18-decimal feeds on both sides give the same answer.
        assertEq(ExitMath.fairOut(100e6, 1e18, 18, 6, 0.1e18, 18, 8), 1_000e8);
    }

    function test_fairOut_roundsDown() public pure {
        // 1 raw WHBAR unit = $0.0000000010 -> 0.001 raw USDC unit -> 0
        assertEq(ExitMath.fairOut(1, 10_000_000, 8, 8, 100_000_000, 8, 6), 0);
        assertEq(ExitMath.fairOut(1999, 10_000_000, 8, 8, 100_000_000, 8, 6), 1);
    }

    function test_fairOut_sameTokenIsIdentity() public pure {
        assertEq(ExitMath.fairOut(123_456_789, 7_777, 8, 8, 7_777, 8, 8), 123_456_789);
    }

    function test_fairOut_rejects() public {
        vm.expectRevert(ExitMath.ZeroPrice.selector);
        h.fairOut(1, 1, 8, 8, 0, 8, 8);
        vm.expectRevert(abi.encodeWithSelector(ExitMath.ExponentTooLarge.selector, 37));
        h.fairOut(1, 1, 18, 19, 1, 0, 0); // d = 37
        vm.expectRevert(abi.encodeWithSelector(ExitMath.ExponentTooLarge.selector, 37));
        h.fairOut(1, 1, 0, 0, 1, 18, 19); // e = 37
    }

    /// @dev floor(true value): fair * priceOut * 10^d <= amountIn * priceIn * 10^e < (fair + 1) * priceOut * 10^d (6-decimal tokens, 8-dec feeds).
    function testFuzz_fairOut_isFloorOfExactValue(uint128 amountIn, uint64 priceIn, uint64 priceOut) public pure {
        vm.assume(priceIn > 0 && priceOut > 0);
        uint256 fair = ExitMath.fairOut(amountIn, priceIn, 8, 8, priceOut, 8, 6);
        // e = 14, d = 16: exact value = amountIn * priceIn / (priceOut * 100)
        uint256 num = uint256(amountIn) * priceIn;
        uint256 den = uint256(priceOut) * 100;
        assertLe(fair * den, num);
        assertGt((fair + 1) * den, num);
    }

    // ---- minOut ----

    function test_minOut_examples() public pure {
        assertEq(ExitMath.minOut(100e6, 100), 99e6);
        assertEq(ExitMath.minOut(100e6, 0), 100e6);
        assertEq(ExitMath.minOut(100e6, 10_000), 0);
        assertEq(ExitMath.minOut(0, 50), 0);
        assertEq(ExitMath.minOut(1, 1), 1, "rounds up: 0.9999 becomes 1");
        assertEq(ExitMath.minOut(3, 3333), 3, "3 * 0.6667 = 2.0001 rounds up to 3");
    }

    function test_minOut_rejects_slippageAbove100Percent() public {
        vm.expectRevert(abi.encodeWithSelector(ExitMath.SlippageTooHigh.selector, 10_001));
        h.minOut(1, 10_001);
    }

    /// @dev never above fair, never below the exact slippage bound, and within one unit of it.
    function testFuzz_minOut_bounds(uint128 fair, uint16 bps) public pure {
        bps = uint16(bound(bps, 0, 10_000));
        uint256 m = ExitMath.minOut(fair, bps);
        assertLe(m, fair, "never above fair value");
        assertGe(m * 10_000, uint256(fair) * (10_000 - bps), "never below the slippage bound");
        assertLt(m * 10_000, uint256(fair) * (10_000 - bps) + 10_000, "within one unit of the bound");
    }

    function testFuzz_minOut_monotoneInSlippage(uint128 fair, uint16 a, uint16 b) public pure {
        a = uint16(bound(a, 0, 10_000));
        b = uint16(bound(b, a, 10_000));
        assertGe(ExitMath.minOut(fair, a), ExitMath.minOut(fair, b));
    }

    // ---- usdValue and pow10 ----

    function test_usdValue() public pure {
        assertEq(ExitMath.usdValue(1_000e8, 10_000_000, 8, 8), 100e18, "1,000 WHBAR at $0.10");
        assertEq(ExitMath.usdValue(5e6, 100_000_000, 8, 6), 5e18, "5 USDC");
        assertEq(ExitMath.usdValue(1e18, 1e8, 18, 18), 1e8, "36 decimals divide down to 1e18 scale");
    }

    function test_pow10_bounds() public {
        assertEq(ExitMath.pow10(0), 1);
        assertEq(ExitMath.pow10(36), 1e36);
        vm.expectRevert(abi.encodeWithSelector(ExitMath.ExponentTooLarge.selector, 37));
        h.pow10(37);
    }
}
