// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "../../src/interfaces/IERC20.sol";
import {IFlashLoanReceiver} from "../../src/interfaces/IFlashLoanReceiver.sol";
import {ILendingPool} from "../../src/interfaces/ILendingPool.sol";
import {MockERC20} from "./MockERC20.sol";
import {MockOracle} from "./MockOracle.sol";

/// @notice Read-only stand-in for a variable debt token: `balanceOf(user)` is the pool's variable debt of `user` in `asset`.
contract MockVariableDebtToken {
    MockLendingPool internal immutable pool;
    address internal immutable asset;

    constructor(MockLendingPool pool_, address asset_) {
        pool = pool_;
        asset = asset_;
    }

    function balanceOf(address user) external view returns (uint256) {
        return pool.debtOf(asset, user);
    }
}

/// @notice Aave v2 LendingPool stand-in with real accounting over a mock oracle: variable debt only, aTokens are MockERC20,
///         credit delegation is on the pool (`approveDelegation`) instead of the debt token. Flash loans charge
///         FLASHLOAN_PREMIUM_TOTAL bps rounded DOWN (as Aave v2 does) and pull amount + premium from the receiver.
contract MockLendingPool {
    struct Reserve {
        address aToken;
        uint16 ltv; // bps
        uint16 liquidationThreshold; // bps
        uint16 liquidationBonus; // bps, 10450 = 4.5% bonus
        uint8 decimals;
    }

    MockOracle public immutable oracle;
    uint256 public FLASHLOAN_PREMIUM_TOTAL = 9;
    address[] internal _list;
    mapping(address => address) public debtTokens; // asset => read-only variable debt token
    mapping(address => Reserve) public reserves;
    mapping(address => mapping(address => uint256)) public debtOf; // asset => user => variable debt
    mapping(address => mapping(address => mapping(address => uint256))) public borrowAllowance; // user => delegatee => asset

    constructor(MockOracle oracle_) {
        oracle = oracle_;
    }

    // ---- setup ----

    function addReserve(address asset, uint16 ltv, uint16 threshold, uint16 bonus) external returns (address aToken) {
        uint8 dec = MockERC20(asset).decimals();
        aToken = address(new MockERC20("aToken", "a", dec));
        reserves[asset] = Reserve(aToken, ltv, threshold, bonus, dec);
        debtTokens[asset] = address(new MockVariableDebtToken(this, asset));
        _list.push(asset);
    }

    function setPremiumBps(uint256 bps) external {
        FLASHLOAN_PREMIUM_TOTAL = bps;
    }

    /// @dev Stand-in for variableDebtToken.approveDelegation(delegatee, amount), called by the borrower.
    function approveDelegation(address asset, address delegatee, uint256 amount) external {
        borrowAllowance[msg.sender][delegatee][asset] = amount;
    }

    // ---- views ----

    function getReservesList() external view returns (address[] memory) {
        return _list;
    }

    function getReserveData(address asset) external view returns (ILendingPool.ReserveData memory data) {
        data.aTokenAddress = reserves[asset].aToken;
        data.variableDebtTokenAddress = debtTokens[asset];
    }

    function getUserAccountData(address user)
        public
        view
        returns (uint256 collateral, uint256 debt, uint256 availableBorrows, uint256 avgThreshold, uint256 avgLtv, uint256 healthFactor)
    {
        uint256[2] memory weighted; // [threshold, ltv] weighted by collateral value
        for (uint256 i = 0; i < _list.length; i++) {
            (uint256 c, uint256 d) = _values(_list[i], user);
            Reserve memory r = reserves[_list[i]];
            collateral += c;
            debt += d;
            weighted[0] += c * r.liquidationThreshold;
            weighted[1] += c * r.ltv;
        }
        if (collateral > 0) {
            avgThreshold = weighted[0] / collateral;
            avgLtv = weighted[1] / collateral;
        }
        uint256 maxBorrow = (collateral * avgLtv) / 10_000;
        availableBorrows = maxBorrow > debt ? maxBorrow - debt : 0;
        healthFactor = debt == 0 ? type(uint256).max : (collateral * avgThreshold * 1e18) / (10_000 * debt);
    }

    function _values(address asset, address user) internal view returns (uint256 collateral, uint256 debt) {
        Reserve memory r = reserves[asset];
        uint256 unit = 10 ** r.decimals;
        collateral = (IERC20(r.aToken).balanceOf(user) * oracle.price(asset)) / unit;
        debt = (debtOf[asset][user] * oracle.price(asset)) / unit;
    }

    // ---- actions ----

    function deposit(address asset, uint256 amount, address onBehalfOf, uint16) external {
        require(reserves[asset].aToken != address(0), "reserve");
        require(IERC20(asset).transferFrom(msg.sender, address(this), amount), "pull");
        MockERC20(reserves[asset].aToken).mint(onBehalfOf, amount);
    }

    function withdraw(address asset, uint256 amount, address to) external returns (uint256) {
        MockERC20 a = MockERC20(reserves[asset].aToken);
        if (amount == type(uint256).max) amount = a.balanceOf(msg.sender);
        a.burn(msg.sender, amount);
        require(IERC20(asset).transfer(to, amount), "send");
        (,,,,, uint256 hf) = getUserAccountData(msg.sender);
        require(hf >= 1e18, "HF_AFTER_WITHDRAW");
        return amount;
    }

    function borrow(address asset, uint256 amount, uint256 mode, uint16, address onBehalfOf) external {
        require(mode == 2, "variable only");
        if (onBehalfOf != msg.sender) {
            uint256 allowed = borrowAllowance[onBehalfOf][msg.sender][asset];
            require(allowed >= amount, "DELEGATION");
            borrowAllowance[onBehalfOf][msg.sender][asset] = allowed - amount;
        }
        debtOf[asset][onBehalfOf] += amount;
        require(IERC20(asset).transfer(msg.sender, amount), "send");
        (uint256 collateral, uint256 debt,,, uint256 ltv,) = getUserAccountData(onBehalfOf);
        require(debt <= (collateral * ltv) / 10_000, "COLLATERAL_CANNOT_COVER");
    }

    function repay(address asset, uint256 amount, uint256 mode, address onBehalfOf) external returns (uint256 paid) {
        require(mode == 2, "variable only");
        uint256 owed = debtOf[asset][onBehalfOf];
        paid = amount > owed ? owed : amount;
        require(IERC20(asset).transferFrom(msg.sender, address(this), paid), "pull");
        debtOf[asset][onBehalfOf] = owed - paid;
    }

    function liquidationCall(address collateralAsset, address debtAsset, address user, uint256 debtToCover, bool receiveAToken) external {
        require(!receiveAToken, "aToken liquidation not mocked");
        (,,,,, uint256 hf) = getUserAccountData(user);
        require(hf < 1e18, "HEALTH_FACTOR_NOT_BELOW_THRESHOLD");
        uint256 maxClose = debtOf[debtAsset][user] / 2;
        uint256 actual = debtToCover > maxClose ? maxClose : debtToCover;
        Reserve memory c = reserves[collateralAsset];
        Reserve memory d = reserves[debtAsset];
        uint256 collateralAmount =
            (actual * oracle.price(debtAsset) * (10 ** c.decimals) * c.liquidationBonus) / (oracle.price(collateralAsset) * (10 ** d.decimals) * 10_000);
        uint256 available = IERC20(c.aToken).balanceOf(user);
        if (collateralAmount > available) {
            // Aave scales the debt down when the collateral is insufficient.
            actual = (actual * available) / collateralAmount;
            collateralAmount = available;
        }
        require(IERC20(debtAsset).transferFrom(msg.sender, address(this), actual), "pull");
        debtOf[debtAsset][user] -= actual;
        MockERC20(c.aToken).burn(user, collateralAmount);
        require(IERC20(collateralAsset).transfer(msg.sender, collateralAmount), "send");
    }

    function flashLoan(
        address receiver,
        address[] calldata assets,
        uint256[] calldata amounts,
        uint256[] calldata modes,
        address,
        bytes calldata params,
        uint16
    ) external {
        require(assets.length == amounts.length && assets.length == modes.length, "lengths");
        uint256[] memory premiums = new uint256[](assets.length);
        for (uint256 i = 0; i < assets.length; i++) {
            require(modes[i] == 0, "debt-mode flash loans not mocked");
            premiums[i] = (amounts[i] * FLASHLOAN_PREMIUM_TOTAL) / 10_000;
            require(IERC20(assets[i]).transfer(receiver, amounts[i]), "send");
        }
        require(IFlashLoanReceiver(receiver).executeOperation(assets, amounts, premiums, msg.sender, params), "INVALID_FLASH_LOAN_EXECUTOR_RETURN");
        for (uint256 i = 0; i < assets.length; i++) {
            require(IERC20(assets[i]).transferFrom(receiver, address(this), amounts[i] + premiums[i]), "repay");
        }
    }
}
