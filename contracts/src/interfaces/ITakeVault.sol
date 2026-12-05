// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice One unwind committed at `openTake`. `adapter` must be an owner-allowlisted vault adapter. `path` is the adapter's packed route:
///         the first 20 bytes are the token sold and the last 20 bytes the token received (V1: packed addresses, V2: token|fee|token...).
struct ExitRoute {
    address adapter;
    bytes path;
    uint16 maxSlippageBps;
}

/// @notice S7: the flash deleverage committed for one take (PROPOSAL 6.8, 6.18). Everything a caller could want to choose is fixed here:
///         the vault derives the exact amounts at run time from its own debt, the committed caps and the Chainlink prices.
///  - `debtAsset`: the Bonzo debt repaid with the flash loan (e.g. USDC); `collateralAsset`: the supplied asset sold to repay it (e.g. WHBAR).
///  - `maxRepay`: cap on the flash amount in `debtAsset` units; the vault repays min(maxRepay, its outstanding debt).
///  - `targetHealthFactor`: WAD (>= 1e18). The flash executor reverts the whole deleverage unless the position ends at or above it
///    (or the debt is fully closed).
///  - `maxSlippageBps`: the sale's `minOut` is the Chainlink fair value of the collateral sold, less this slippage.
///  - `via`: optional hop token of the swap path (0 = direct).
struct DeleverageRoute {
    address debtAsset;
    address collateralAsset;
    uint256 maxRepay;
    uint256 targetHealthFactor;
    uint16 maxSlippageBps;
    address via;
}

/// @notice PROPOSAL 6.7. The owner is the user (possibly a threshold-key account); the operator is the agent.
interface ITakeVault {
    // owner
    function setOperator(address operator) external;
    function revokeOperator() external;
    function setLimits(address token, uint256 perTx, uint256 perDay) external;
    function setAdapter(address adapter, bool allowed) external;
    function approveRuleTemplate(bytes32 codehash, bool allowed) external;
    function withdraw(address token, uint256 amount) external; // always to the owner

    // operator
    function openTake(bytes32 takeId, ExitRoute[] calldata exits) external;
    function execute(bytes32 takeId, address adapter, bytes calldata data) external returns (bytes memory);
    function registerRule(bytes32 takeId, address module) external; // codehash must be owner-approved

    // owner, operator, or the take's registered rule module
    function exit(bytes32 takeId, uint8 reason) external;

    // S7 (flash deleverage): the owner approves the executor and the deleverage-capable rule templates, the operator commits the route
    function setFlashExecutor(address executor) external;
    function approveDeleverageTemplate(bytes32 codehash, bool allowed) external;
    function setDeleverageRoute(bytes32 takeId, DeleverageRoute calldata route) external;
    // owner, operator, or the take's registered rule module (an approved deleverage template whose HealthFactorBelow fired)
    function deleverage(bytes32 takeId, uint8 reason) external;
}
