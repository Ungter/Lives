// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {FlashExecutor} from "../../src/FlashExecutor.sol";
import {ILendingPool} from "../../src/interfaces/ILendingPool.sol";
import {IFlashLoanReceiver} from "../../src/interfaces/IFlashLoanReceiver.sol";
import {ILendingPoolAddressesProvider} from "../../src/interfaces/ILendingPoolAddressesProvider.sol";
import {IUniswapV2Router02} from "../../src/interfaces/IUniswapV2Router02.sol";

/// @notice Minimal ERC-20 for symbolic runs: checked arithmetic, open mint/burn, no events.
contract SymToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function burn(address from, uint256 amount) external {
        balanceOf[from] -= amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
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

contract SymProvider {
    address public pool;

    constructor(address pool_) {
        pool = pool_;
    }

    function getLendingPool() external view returns (address) {
        return pool;
    }
}

/// @notice Pool with symbolic behaviour: every number it reports or applies is chosen by the prover.
///         Flash loans mint the loan, charge 9 bps rounded down (Aave v2) and pull amount + premium back.
contract SymPool {
    SymToken public immutable tA;
    SymToken public immutable tB;
    SymToken public immutable aA;
    SymToken public immutable aB;

    // Reported by getUserAccountData (prover-chosen).
    uint256 public immutable coll;
    uint256 public immutable debt;
    uint256 public immutable hf;
    // Applied by repay / liquidationCall (prover-chosen caps).
    uint256 public immutable repayCap;
    uint256 public immutable liqCap;
    uint256 public immutable liqSeized;

    // Observations of the last flash-loan settlement.
    uint256 public lastAllowance;
    uint256 public lastPulled;
    uint256 public lastAmount;
    uint256 public lastPremium;
    bool public settled;

    constructor(
        SymToken tA_,
        SymToken tB_,
        SymToken aA_,
        SymToken aB_,
        uint256 coll_,
        uint256 debt_,
        uint256 hf_,
        uint256 repayCap_,
        uint256 liqCap_,
        uint256 liqSeized_
    ) {
        tA = tA_;
        tB = tB_;
        aA = aA_;
        aB = aB_;
        coll = coll_;
        debt = debt_;
        hf = hf_;
        repayCap = repayCap_;
        liqCap = liqCap_;
        liqSeized = liqSeized_;
    }

    function FLASHLOAN_PREMIUM_TOTAL() external pure returns (uint256) {
        return 9;
    }

    function getUserAccountData(address) external view returns (uint256, uint256, uint256, uint256, uint256, uint256) {
        return (coll, debt, 0, 0, 0, hf);
    }

    function getReserveData(address asset) external view returns (ILendingPool.ReserveData memory data) {
        data.aTokenAddress = asset == address(tA) ? address(aA) : address(aB);
    }

    function deposit(address asset, uint256 amount, address, uint16) external {
        SymToken(asset).transferFrom(msg.sender, address(this), amount);
    }

    function withdraw(address asset, uint256 amount, address to) external returns (uint256) {
        (asset == address(tA) ? aA : aB).burn(msg.sender, amount);
        SymToken(asset).mint(to, amount);
        return amount;
    }

    function borrow(address asset, uint256 amount, uint256, uint16, address) external {
        SymToken(asset).mint(msg.sender, amount);
    }

    function repay(address asset, uint256 amount, uint256, address) external returns (uint256 paid) {
        paid = amount < repayCap ? amount : repayCap;
        SymToken(asset).transferFrom(msg.sender, address(this), paid);
    }

    function liquidationCall(address collateralAsset, address debtAsset, address, uint256 debtToCover, bool) external {
        uint256 taken = debtToCover < liqCap ? debtToCover : liqCap;
        SymToken(debtAsset).transferFrom(msg.sender, address(this), taken);
        SymToken(collateralAsset).mint(msg.sender, liqSeized);
    }

    function flashLoan(
        address receiver,
        address[] calldata assets,
        uint256[] calldata amounts,
        uint256[] calldata,
        address,
        bytes calldata params,
        uint16
    ) external {
        uint256[] memory premiums = new uint256[](1);
        premiums[0] = (amounts[0] * 9) / 10_000;
        SymToken(assets[0]).mint(receiver, amounts[0]);
        IFlashLoanReceiver(receiver).executeOperation(assets, amounts, premiums, msg.sender, params);
        lastAllowance = SymToken(assets[0]).allowance(receiver, address(this));
        lastAmount = amounts[0];
        lastPremium = premiums[0];
        lastPulled = amounts[0] + premiums[0];
        SymToken(assets[0]).transferFrom(receiver, address(this), lastPulled);
        settled = true;
    }
}

/// @notice Worst-case router: ignores amountOutMin and pays out a prover-chosen amount.
contract SymRouter {
    uint256 public immutable nextOut;
    uint256 public lastOut;
    bool public swapped;

    constructor(uint256 nextOut_) {
        nextOut = nextOut_;
    }

    function swapExactTokensForTokens(uint256 amountIn, uint256, address[] calldata path, address to, uint256)
        external
        returns (uint256[] memory amounts)
    {
        SymToken(path[0]).transferFrom(msg.sender, address(this), amountIn);
        SymToken(path[path.length - 1]).mint(to, nextOut);
        lastOut = nextOut;
        swapped = true;
        amounts = new uint256[](path.length);
        amounts[path.length - 1] = nextOut;
    }
}

/// @notice Lets a test put the executor in the "flash loan running" state without going through an entry point.
contract ExecutorHarness is FlashExecutor {
    constructor(ILendingPoolAddressesProvider p, IUniswapV2Router02 r, address op) FlashExecutor(p, r, op) {}

    function forceActive() external {
        _lock = ACTIVE;
    }
}

// ---------------------------------------------------------------------------------------------
// Deliberately broken variants (template-strength check: Halmos must find a counterexample for each)
// ---------------------------------------------------------------------------------------------

/// @dev Skips the health-factor check.
contract BrokenNoHealthCheck is FlashExecutor {
    constructor(ILendingPoolAddressesProvider p, IUniswapV2Router02 r, address op) FlashExecutor(p, r, op) {}

    function _enforceHealth(address, uint256, bool) internal view override {}
}

/// @dev Skips the leverage cap.
contract BrokenNoLeverageCheck is FlashExecutor {
    constructor(ILendingPoolAddressesProvider p, IUniswapV2Router02 r, address op) FlashExecutor(p, r, op) {}

    function _enforceLeverage(address, uint256) internal view override {}
}

/// @dev Skips the executor-side minOut check (the router mock never enforces it).
contract BrokenNoMinOutCheck is FlashExecutor {
    constructor(ILendingPoolAddressesProvider p, IUniswapV2Router02 r, address op) FlashExecutor(p, r, op) {}

    function _enforceMinOut(uint256, uint256) internal view override {}
}

/// @dev Skips the minProfit check.
contract BrokenNoProfitCheck is FlashExecutor {
    constructor(ILendingPoolAddressesProvider p, IUniswapV2Router02 r, address op) FlashExecutor(p, r, op) {}

    function _enforceMinProfit(uint256, uint256) internal view override {}
}

/// @dev Never sweeps: surplus balances stay in the contract after the strategy.
contract BrokenNoSweep is FlashExecutor {
    constructor(ILendingPoolAddressesProvider p, IUniswapV2Router02 r, address op) FlashExecutor(p, r, op) {}

    function _sweep(address, address) internal override {}
}
