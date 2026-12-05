// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IRuleModule} from "../../src/interfaces/IRuleModule.sol";
import {IFlashExecutor} from "../../src/interfaces/IFlashExecutor.sol";
import {ILendingPool} from "../../src/interfaces/ILendingPool.sol";

/// @notice The collateral aToken for the S7 vault proofs: records every approval the vault grants, so the proof can show the vault only
///         ever approves the committed executor and resets it to zero.
contract SymAToken {
    address public watchedVault;
    address public allowedSpender;
    /// @dev Set when the vault approves anyone other than `allowedSpender`.
    bool public approvedOther;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function watch(address vault_, address spender_) external {
        watchedVault = vault_;
        allowedSpender = spender_;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        if (msg.sender == watchedVault && spender != allowedSpender) approvedOther = true;
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) allowance[from][msg.sender] = allowed - amount; // reverts on shortfall
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// @notice Variable debt token with a prover-chosen balance (the vault's outstanding debt).
contract SymDebtBalance {
    uint256 public immutable debt;

    constructor(uint256 debt_) {
        debt = debt_;
    }

    function balanceOf(address) external view returns (uint256) {
        return debt;
    }
}

/// @notice The Aave pool as the vault reads it for sizing: the collateral's aToken, the debt token and the 9 bps flash premium.
contract SymDeleveragePool {
    address public immutable aToken;
    address public immutable debtToken;
    /// @dev The position's health factor (WAD), chosen by the prover. The weighted liquidation threshold is fixed at 75%.
    uint256 public immutable healthFactor;

    constructor(address aToken_, address debtToken_, uint256 healthFactor_) {
        aToken = aToken_;
        debtToken = debtToken_;
        healthFactor = healthFactor_;
    }

    function getUserAccountData(address) external view returns (uint256, uint256, uint256, uint256, uint256, uint256) {
        return (0, 0, 0, 7_500, 0, healthFactor);
    }

    function FLASHLOAN_PREMIUM_TOTAL() external pure returns (uint256) {
        return 9;
    }

    function getReserveData(address) external view returns (ILendingPool.ReserveData memory data) {
        data.aTokenAddress = aToken;
        data.variableDebtTokenAddress = debtToken;
    }
}

/// @notice FlashExecutor stand-in that records exactly what the vault asked for, pulls the aTokens it was given allowance for (and tries
///         one unit more), and optionally fails after doing so.
contract SymFlashExecutor {
    address public immutable vault;
    address public immutable pool;
    SymAToken public immutable aToken;
    bool public immutable failAfter;

    uint256 public calls;
    address public lastCollateral;
    address public lastDebt;
    uint256 public lastAmount;
    uint256 public lastCollateralAmount;
    address public lastVia;
    uint256 public lastMinOut;
    uint256 public lastMinHealthFactor;
    uint256 public pulled;
    bool public pulledMore;

    constructor(address vault_, address pool_, SymAToken aToken_, bool failAfter_) {
        vault = vault_;
        pool = pool_;
        aToken = aToken_;
        failAfter = failAfter_;
    }

    function LENDING_POOL() external view returns (address) {
        return pool;
    }

    function deleverage(IFlashExecutor.DeleverageParams calldata p) external {
        calls++;
        lastCollateral = p.collateral;
        lastDebt = p.debt;
        lastAmount = p.amount;
        lastCollateralAmount = p.collateralAmount;
        lastVia = p.route.via;
        lastMinOut = p.route.minOut;
        lastMinHealthFactor = p.minHealthFactor;
        aToken.transferFrom(msg.sender, address(this), p.collateralAmount);
        pulled = p.collateralAmount;
        (bool more,) = address(aToken).call(abi.encodeWithSignature("transferFrom(address,address,uint256)", msg.sender, address(this), 1));
        pulledMore = more;
        if (failAfter) revert("flash failed");
    }
}

/// @notice Rule module whose `check()` result and reason are chosen by the prover. Storage only (no immutables), so the code hash is shared.
contract SymHealthRule is IRuleModule {
    bytes32 public takeId;
    bool public triggered;
    uint8 public reason;

    constructor(bytes32 takeId_, bool triggered_, uint8 reason_) {
        takeId = takeId_;
        triggered = triggered_;
        reason = reason_;
    }

    function check() external view returns (bool, uint8) {
        return (triggered, reason);
    }

    function poke() external {}
}
