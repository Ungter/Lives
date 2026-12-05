// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice The part of FlashExecutor the TakeVault uses (S7). Struct layouts match FlashExecutor.SwapRoute / DeleverageParams exactly, so
///         the ABI selector of `deleverage` is the executor's own.
interface IFlashExecutor {
    struct SwapRoute {
        address via;
        uint256 minOut;
    }

    struct DeleverageParams {
        address collateral;
        address debt;
        uint256 amount;
        uint256 collateralAmount;
        SwapRoute route;
        uint256 minHealthFactor;
    }

    function deleverage(DeleverageParams calldata p) external;
    /// @dev The one vault allowed to call the entry points besides the operator.
    function vault() external view returns (address);
    function LENDING_POOL() external view returns (address);
}
