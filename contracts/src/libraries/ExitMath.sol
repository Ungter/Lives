// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice Pure arithmetic behind the TakeVault exit `minOut` and the Chainlink consumer-side checks (PROPOSAL 6.7, 6.8, 6.20).
///         Kept separate so Halmos can prove it for every input and the S2 rule primitives reuse the same code.
library ExitMath {
    uint256 internal constant BPS = 10_000;
    /// @dev Largest power of ten accepted: 10**36 fits comfortably in 256 bits next to any 128-bit amount and 64-bit price.
    uint256 internal constant MAX_EXPONENT = 36;
    /// @dev USD values are scaled by 1e18.
    uint256 internal constant VALUE_DECIMALS = 18;

    error ExponentTooLarge(uint256 exponent);
    error SlippageTooHigh(uint256 slippageBps);
    error ZeroPrice();

    /// @notice Chainlink answer check, written so each failure mode is a separate, provable clause:
    ///         a positive answer, a complete round (`answeredInRound >= roundId`), a real `updatedAt` that is not ahead of `nowTs`, and
    ///         an age of at most `maxStaleness` seconds (exactly the maximum is still fresh).
    function priceValid(int256 answer, uint256 updatedAt, uint80 roundId, uint80 answeredInRound, uint256 nowTs, uint256 maxStaleness)
        internal
        pure
        returns (bool)
    {
        if (answer <= 0) return false;
        if (answeredInRound < roundId) return false;
        if (updatedAt == 0 || updatedAt > nowTs) return false;
        return nowTs - updatedAt <= maxStaleness;
    }

    function pow10(uint256 exponent) internal pure returns (uint256) {
        if (exponent > MAX_EXPONENT) revert ExponentTooLarge(exponent);
        return 10 ** exponent;
    }

    /// @notice Fair value of `amountIn` (token-in base units) in token-out base units at the two oracle prices, rounded DOWN:
    ///         floor(amountIn * priceIn * 10^(feedDecOut + tokDecOut) / (priceOut * 10^(feedDecIn + tokDecIn))).
    ///         Both prices must be quoted in the same currency (USD).
    function fairOut(
        uint256 amountIn,
        uint256 priceIn,
        uint256 feedDecIn,
        uint256 tokDecIn,
        uint256 priceOut,
        uint256 feedDecOut,
        uint256 tokDecOut
    ) internal pure returns (uint256) {
        if (priceOut == 0) revert ZeroPrice();
        uint256 e = feedDecOut + tokDecOut;
        uint256 d = feedDecIn + tokDecIn;
        if (e >= d) return (amountIn * priceIn * pow10(e - d)) / priceOut;
        return (amountIn * priceIn) / (priceOut * pow10(d - e));
    }

    /// @notice Inverse of `fairOut`, rounded UP: the least token-in amount whose fair value is at least `amountOut` (token-out base units).
    ///         `fairOut(fairIn(x, ...), ...) >= x` for every x (S7 sizes the collateral a flash deleverage sells with it).
    function fairIn(
        uint256 amountOut,
        uint256 priceOut,
        uint256 feedDecOut,
        uint256 tokDecOut,
        uint256 priceIn,
        uint256 feedDecIn,
        uint256 tokDecIn
    ) internal pure returns (uint256) {
        if (priceIn == 0) revert ZeroPrice();
        uint256 e = feedDecOut + tokDecOut;
        uint256 d = feedDecIn + tokDecIn;
        // token-in per token-out = priceOut * 10^d / (priceIn * 10^e)
        if (d >= e) return _ceilDiv(amountOut * priceOut * pow10(d - e), priceIn);
        return _ceilDiv(amountOut * priceOut, priceIn * pow10(e - d));
    }

    /// @notice ceil(amount * 10_000 / (10_000 - slippageBps)): the amount that still covers `amount` after losing `slippageBps` of it.
    ///         So `minOut(grossUp(x, s), s) >= x` for every x and every s < 10_000.
    function grossUp(uint256 amount, uint256 slippageBps) internal pure returns (uint256) {
        if (slippageBps >= BPS) revert SlippageTooHigh(slippageBps);
        return _ceilDiv(amount * BPS, BPS - slippageBps);
    }

    function _ceilDiv(uint256 x, uint256 y) private pure returns (uint256) {
        return x == 0 ? 0 : (x - 1) / y + 1;
    }

    /// @notice Exit floor: ceil(fair * (10_000 - slippageBps) / 10_000). Never above `fair`, never below the exact slippage bound
    ///         fair * (1 - slippageBps / 10_000), and within one unit of it (rounding favours the vault).
    function minOut(uint256 fair, uint256 slippageBps) internal pure returns (uint256) {
        if (slippageBps > BPS) revert SlippageTooHigh(slippageBps);
        uint256 scaled = fair * (BPS - slippageBps);
        return scaled == 0 ? 0 : (scaled - 1) / BPS + 1;
    }

    /// @notice USD value (scaled 1e18) of `amount` base units of a token with `tokDec` decimals at an oracle price with `feedDec` decimals.
    function usdValue(uint256 amount, uint256 price, uint256 feedDec, uint256 tokDec) internal pure returns (uint256) {
        uint256 e = feedDec + tokDec;
        if (e <= VALUE_DECIMALS) return amount * price * pow10(VALUE_DECIMALS - e);
        return (amount * price) / pow10(e - VALUE_DECIMALS);
    }
}
