// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice Pure flash-loan arithmetic, kept separate so Halmos can prove it for every input.
library FlashMath {
    uint256 internal constant BPS = 10_000;

    /// @notice Premium rounded UP: ceil(amount * premiumBps / 10_000). Aave v2 itself rounds down, so this is never below the pool's premium.
    function premiumCeil(uint256 amount, uint256 premiumBps) internal pure returns (uint256) {
        return ceilDiv(amount * premiumBps, BPS);
    }

    /// @notice ceil(x / y) for y > 0 without overflow at the top of the range.
    function ceilDiv(uint256 x, uint256 y) internal pure returns (uint256) {
        return x == 0 ? 0 : (x - 1) / y + 1;
    }

    /// @notice Amount the executor must hold at the end of a strategy: loan plus the larger of the pool's premium and the rounded-up premium.
    function repayAmount(uint256 amount, uint256 poolPremium, uint256 premiumBps) internal pure returns (uint256) {
        uint256 ceilPremium = premiumCeil(amount, premiumBps);
        return amount + (poolPremium > ceilPremium ? poolPremium : ceilPremium);
    }

    /// @notice Leverage of a position, collateral / equity in bps, rounded UP. Reverts when debt >= collateral.
    function leverageBps(uint256 collateral, uint256 debt) internal pure returns (uint256) {
        uint256 equity = collateral - debt;
        return (collateral * BPS + equity - 1) / equity;
    }

    /// @notice Exact check that collateral / equity <= maxBps / 10_000 (no rounding): collateral * 10_000 <= maxBps * equity.
    function leverageWithin(uint256 collateral, uint256 debt, uint256 maxBps) internal pure returns (bool) {
        if (debt >= collateral) return false;
        return collateral * BPS <= maxBps * (collateral - debt);
    }
}
