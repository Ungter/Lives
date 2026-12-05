// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "./interfaces/IERC20.sol";
import {IFlashLoanReceiver} from "./interfaces/IFlashLoanReceiver.sol";
import {IHederaTokenService} from "./interfaces/IHederaTokenService.sol";
import {ILendingPool} from "./interfaces/ILendingPool.sol";
import {ILendingPoolAddressesProvider} from "./interfaces/ILendingPoolAddressesProvider.sol";
import {IUniswapV2Router02} from "./interfaces/IUniswapV2Router02.sol";
import {FlashMath} from "./libraries/FlashMath.sol";
import {SafeToken} from "./libraries/SafeToken.sol";

/// @title FlashExecutor
/// @notice Runs leverage-loop, deleverage, collateral-swap and liquidation strategies inside one Bonzo Lend (Aave v2) flash
///         loan, swapping on SaucerSwap V1 (Uniswap v2 router interface). Written from scratch (PROPOSAL 6.18).
///
/// Safety model
///  - Entry points are callable only by `operator` or by `vault` (the TakeVault, S7; unset = nobody). `executeOperation` accepts only the pool as caller and only this contract
///    as initiator, and only while an entry point is running (`_lock`).
///  - Every swap has a non-zero `minOut`, checked on the measured balance change (the router's return value is not trusted).
///  - Every strategy ends with an on-chain check (health factor, leverage cap, minProfit) and a repayment-balance check; any
///    failure reverts the whole transaction.
///  - No token stays in the contract: outputs are swept to the caller (operator or vault) after the loan settles.
///  - Step count is fixed per strategy (one flash loan, at most one swap, at most five pool calls, no data-dependent loops).
///
/// Position owner: the position lives on the CALLER (`onBehalfOf = msg.sender`: the operator, or the TakeVault when it calls); outputs
///  return to the caller too, so a vault caller never leaves tokens here. Before calling, the position owner (operator or vault) must
///  - leverageLoop: approve the collateral token to this contract (only when `seed > 0`) and call
///    `variableDebtToken(debt).approveDelegation(executor, >= amount + premium)`.
///  - deleverage / collateralSwap: approve the collateral's aToken to this contract (`>= collateralAmount`).
///  - liquidate: nothing (profit is swept to the operator).
/// Tokens must be HTS-associated to this contract first: run `setup()` once.
contract FlashExecutor is IFlashLoanReceiver {
    using SafeToken for address;

    // ---------------------------------------------------------------------------------------------
    // Types
    // ---------------------------------------------------------------------------------------------

    enum Strategy {
        LeverageLoop,
        Deleverage,
        CollateralSwap,
        Liquidation
    }

    /// @dev Swap path is `tokenIn -> tokenOut` or `tokenIn -> via -> tokenOut` when `via != address(0)`. `minOut` must be > 0.
    struct SwapRoute {
        address via;
        uint256 minOut;
    }

    struct LeverageParams {
        address collateral; // asset supplied (e.g. WHBAR)
        address debt; // flash-borrowed and borrowed asset (e.g. USDC)
        uint256 amount; // flash amount of `debt`
        uint256 seed; // extra collateral pulled from the operator (0 for none)
        SwapRoute route; // debt -> collateral
        uint256 minHealthFactor; // WAD, >= 1e18
        uint256 maxLeverageBps; // collateral / equity in bps (e.g. 30_000 = 3x)
    }

    struct DeleverageParams {
        address collateral;
        address debt; // flash-borrowed asset used to repay the debt
        uint256 amount; // flash amount of `debt` (repay is capped at the outstanding debt)
        uint256 collateralAmount; // aToken amount to pull and withdraw; type(uint256).max = whole balance
        SwapRoute route; // collateral -> debt
        uint256 minHealthFactor; // WAD, >= 1e18; ignored when the debt ends up fully closed
    }

    struct CollateralSwapParams {
        address oldCollateral;
        address newCollateral; // flash-borrowed and supplied
        uint256 amount; // flash amount of `newCollateral`
        uint256 oldAmount; // aToken amount of the old collateral to pull and withdraw; max = whole balance
        SwapRoute route; // old -> new
        uint256 minHealthFactor; // WAD, >= 1e18
    }

    struct LiquidationParams {
        address collateral; // seized asset
        address debt; // flash-borrowed asset
        address user; // underwater borrower
        uint256 debtToCover; // flash amount (Aave caps it at the close factor; the surplus is swept)
        SwapRoute route; // collateral -> debt
        uint256 minProfit; // in `debt` units, after premium and price impact
    }

    // ---------------------------------------------------------------------------------------------
    // Storage
    // ---------------------------------------------------------------------------------------------

    address internal constant HTS = address(0x167);
    int64 internal constant HTS_SUCCESS = 22;
    int64 internal constant HTS_ALREADY_ASSOCIATED = 194;
    uint256 internal constant VARIABLE_RATE = 2;
    uint256 internal constant MIN_HEALTH_FACTOR = 1e18;
    /// @dev Upper bound on reserves associated in one `setup()` call (keeps the loop bounded and under child-record limits).
    uint256 internal constant MAX_RESERVES = 32;
    uint256 internal constant IDLE = 1;
    uint256 internal constant ACTIVE = 2;

    ILendingPoolAddressesProvider public immutable ADDRESSES_PROVIDER;
    ILendingPool public immutable LENDING_POOL;
    IUniswapV2Router02 public immutable ROUTER;

    address public operator;
    /// @notice The TakeVault that may call the strategy entry points besides the operator (S7). One vault per executor; 0 = none.
    address public vault;

    uint256 internal _lock = IDLE;
    /// @dev Position owner for the running strategy (the caller: operator or vault).
    address internal _positionOwner;

    // ---------------------------------------------------------------------------------------------
    // Events and errors
    // ---------------------------------------------------------------------------------------------

    event FlashExecuted(Strategy indexed strategy, address indexed owner, address indexed asset, uint256 amount, uint256 premium);
    event OperatorChanged(address indexed operator);
    event VaultChanged(address indexed vault);
    event Associated(address indexed token, int64 responseCode);

    error NotOperator();
    error NotPool();
    error BadInitiator();
    error NotActive();
    error Reentrant();
    error BadLength();
    error ZeroAddress();
    error ZeroAmount();
    error SameToken();
    error AssetMismatch();
    error ZeroMinOut();
    error MinOutNotMet(uint256 out, uint256 minOut);
    error HealthFactorTooLow(uint256 healthFactor, uint256 minimum);
    error HealthFactorParam(uint256 minimum);
    error LeverageTooHigh(uint256 leverageBps, uint256 maxBps);
    error ProfitTooLow(uint256 profit, uint256 minProfit);
    error NothingSeized();
    error RepayShortfall(uint256 balance, uint256 owed);
    error TooManyReserves(uint256 count);
    error AssociationFailed(address token, int64 responseCode);

    modifier onlyOperator() {
        if (msg.sender != operator) revert NotOperator();
        _;
    }

    /// @dev Strategy entry points: the operator, or the registered vault (never when `vault` is unset).
    modifier onlyOperatorOrVault() {
        if (msg.sender != operator && (vault == address(0) || msg.sender != vault)) revert NotOperator();
        _;
    }

    constructor(ILendingPoolAddressesProvider provider, IUniswapV2Router02 router, address operator_) {
        if (address(provider) == address(0) || address(router) == address(0) || operator_ == address(0)) revert ZeroAddress();
        ADDRESSES_PROVIDER = provider;
        LENDING_POOL = ILendingPool(provider.getLendingPool());
        ROUTER = router;
        operator = operator_;
        emit OperatorChanged(operator_);
    }

    // ---------------------------------------------------------------------------------------------
    // Administration
    // ---------------------------------------------------------------------------------------------

    function setOperator(address newOperator) external onlyOperator {
        if (newOperator == address(0)) revert ZeroAddress();
        operator = newOperator;
        emit OperatorChanged(newOperator);
    }

    /// @notice Registers the TakeVault that may call the strategy entry points (S7). The vault is the position owner when it calls.
    function setVault(address newVault) external onlyOperator {
        vault = newVault;
        emit VaultChanged(newVault);
    }

    /// @notice Associates this contract with every Bonzo reserve token through the HTS precompile (0x167). Idempotent.
    function setup() external onlyOperator {
        address[] memory reserves = LENDING_POOL.getReservesList();
        if (reserves.length > MAX_RESERVES) revert TooManyReserves(reserves.length);
        for (uint256 i = 0; i < reserves.length; i++) {
            _associate(reserves[i]);
        }
    }

    /// @notice Associates one extra token (for example a swap output that is not a Bonzo reserve).
    function associate(address token) external onlyOperator {
        _associate(token);
    }

    /// @notice Sends a stranded token balance to the operator. Strategies never leave balances; this recovers airdrops.
    function sweep(address token) external onlyOperator {
        _sweep(token, operator);
    }

    // ---------------------------------------------------------------------------------------------
    // Strategy entry points (operator or vault)
    // ---------------------------------------------------------------------------------------------

    /// @notice Flash-borrow `debt` -> swap to `collateral` -> supply -> borrow `debt` (amount + premium) -> repay the loan.
    function leverageLoop(LeverageParams calldata p) external onlyOperatorOrVault {
        _requireHealthParam(p.minHealthFactor);
        if (p.collateral == p.debt) revert SameToken();
        if (p.seed > 0) p.collateral.safeTransferFrom(msg.sender, address(this), p.seed);
        _runFlash(Strategy.LeverageLoop, p.debt, p.amount, abi.encode(p));
        _sweep(p.debt, msg.sender);
        _sweep(p.collateral, msg.sender);
    }

    /// @notice Flash-borrow `debt` -> repay Bonzo debt -> withdraw collateral -> swap to `debt` -> repay the loan.
    function deleverage(DeleverageParams calldata p) external onlyOperatorOrVault {
        _requireHealthParam(p.minHealthFactor);
        if (p.collateral == p.debt) revert SameToken();
        _runFlash(Strategy.Deleverage, p.debt, p.amount, abi.encode(p));
        _sweep(p.debt, msg.sender);
        _sweep(p.collateral, msg.sender);
        _sweep(_aToken(p.collateral), msg.sender);
    }

    /// @notice Flash-borrow `newCollateral` -> supply -> withdraw `oldCollateral` -> swap old to new -> repay the loan.
    function collateralSwap(CollateralSwapParams calldata p) external onlyOperatorOrVault {
        _requireHealthParam(p.minHealthFactor);
        if (p.oldCollateral == p.newCollateral) revert SameToken();
        _runFlash(Strategy.CollateralSwap, p.newCollateral, p.amount, abi.encode(p));
        _sweep(p.newCollateral, msg.sender);
        _sweep(p.oldCollateral, msg.sender);
        _sweep(_aToken(p.oldCollateral), msg.sender);
    }

    /// @notice Flash-borrow `debt` -> liquidate `user` -> swap the seized collateral to `debt` -> repay the loan; profit to the operator.
    function liquidate(LiquidationParams calldata p) external onlyOperatorOrVault {
        if (p.collateral == p.debt) revert SameToken();
        _runFlash(Strategy.Liquidation, p.debt, p.debtToCover, abi.encode(p));
        _sweep(p.debt, msg.sender);
        _sweep(p.collateral, msg.sender);
    }

    // ---------------------------------------------------------------------------------------------
    // Flash-loan callback
    // ---------------------------------------------------------------------------------------------

    /// @inheritdoc IFlashLoanReceiver
    function executeOperation(
        address[] calldata assets,
        uint256[] calldata amounts,
        uint256[] calldata premiums,
        address initiator,
        bytes calldata params
    ) external override returns (bool) {
        if (msg.sender != address(LENDING_POOL)) revert NotPool();
        if (initiator != address(this)) revert BadInitiator();
        if (_lock != ACTIVE) revert NotActive();
        if (assets.length != 1 || amounts.length != 1 || premiums.length != 1) revert BadLength();

        address asset = assets[0];
        uint256 amount = amounts[0];
        uint256 premium = premiums[0];
        uint256 owed = FlashMath.repayAmount(amount, premium, LENDING_POOL.FLASHLOAN_PREMIUM_TOTAL());

        (Strategy kind, bytes memory data) = abi.decode(params, (Strategy, bytes));
        if (kind == Strategy.LeverageLoop) {
            _leverage(asset, amount, owed, abi.decode(data, (LeverageParams)));
        } else if (kind == Strategy.Deleverage) {
            _deleverage(asset, amount, abi.decode(data, (DeleverageParams)));
        } else if (kind == Strategy.CollateralSwap) {
            _collateralSwap(asset, amount, abi.decode(data, (CollateralSwapParams)));
        } else {
            _liquidation(asset, amount, owed, abi.decode(data, (LiquidationParams)));
        }

        // Repayment check and approval: the pool pulls amount + premium after this returns.
        uint256 balance = _balance(asset);
        if (balance < owed) revert RepayShortfall(balance, owed);
        asset.safeApprove(address(LENDING_POOL), owed);

        emit FlashExecuted(kind, _positionOwner, asset, amount, premium);
        return true;
    }

    // ---------------------------------------------------------------------------------------------
    // Strategy bodies
    // ---------------------------------------------------------------------------------------------

    function _leverage(address asset, uint256 amount, uint256 owed, LeverageParams memory p) internal {
        if (asset != p.debt) revert AssetMismatch();
        address owner = _positionOwner;

        uint256 out = _swap(p.debt, p.collateral, p.route, amount);
        uint256 supplyAmount = out + p.seed;
        p.collateral.safeApprove(address(LENDING_POOL), supplyAmount);
        LENDING_POOL.deposit(p.collateral, supplyAmount, owner, 0);
        LENDING_POOL.borrow(p.debt, owed, VARIABLE_RATE, 0, owner);

        _enforceHealth(owner, p.minHealthFactor, false);
        _enforceLeverage(owner, p.maxLeverageBps);
    }

    function _deleverage(address asset, uint256 amount, DeleverageParams memory p) internal {
        if (asset != p.debt) revert AssetMismatch();
        address owner = _positionOwner;

        p.debt.safeApprove(address(LENDING_POOL), amount);
        LENDING_POOL.repay(p.debt, amount, VARIABLE_RATE, owner);
        uint256 withdrawn = _pullAndWithdraw(p.collateral, p.collateralAmount, owner);
        _swap(p.collateral, p.debt, p.route, withdrawn);

        _enforceHealth(owner, p.minHealthFactor, true);
    }

    function _collateralSwap(address asset, uint256 amount, CollateralSwapParams memory p) internal {
        if (asset != p.newCollateral) revert AssetMismatch();
        address owner = _positionOwner;

        p.newCollateral.safeApprove(address(LENDING_POOL), amount);
        LENDING_POOL.deposit(p.newCollateral, amount, owner, 0);
        uint256 withdrawn = _pullAndWithdraw(p.oldCollateral, p.oldAmount, owner);
        _swap(p.oldCollateral, p.newCollateral, p.route, withdrawn);

        _enforceHealth(owner, p.minHealthFactor, false);
    }

    function _liquidation(address asset, uint256 amount, uint256 owed, LiquidationParams memory p) internal {
        if (asset != p.debt) revert AssetMismatch();

        p.debt.safeApprove(address(LENDING_POOL), amount);
        LENDING_POOL.liquidationCall(p.collateral, p.debt, p.user, amount, false);
        uint256 seized = _balance(p.collateral);
        if (seized == 0) revert NothingSeized();
        _swap(p.collateral, p.debt, p.route, seized);

        uint256 balance = _balance(p.debt);
        if (balance < owed) revert RepayShortfall(balance, owed);
        _enforceMinProfit(balance - owed, p.minProfit);
    }

    // ---------------------------------------------------------------------------------------------
    // Checks (virtual so the test suite can build deliberately broken variants and prove Halmos catches them)
    // ---------------------------------------------------------------------------------------------

    /// @dev Health factor after the strategy must be >= `minHf`. With `allowClosed`, a fully repaid position also passes.
    function _enforceHealth(address user, uint256 minHf, bool allowClosed) internal view virtual {
        (, uint256 debt,,,, uint256 hf) = LENDING_POOL.getUserAccountData(user);
        if (allowClosed && debt == 0) return;
        if (hf < minHf) revert HealthFactorTooLow(hf, minHf);
    }

    /// @dev Leverage (collateral / equity) must not exceed `maxBps`; a position with no equity fails.
    function _enforceLeverage(address user, uint256 maxBps) internal view virtual {
        (uint256 collateral, uint256 debt,,,,) = LENDING_POOL.getUserAccountData(user);
        if (!FlashMath.leverageWithin(collateral, debt, maxBps)) {
            revert LeverageTooHigh(debt >= collateral ? type(uint256).max : FlashMath.leverageBps(collateral, debt), maxBps);
        }
    }

    function _enforceMinOut(uint256 out, uint256 minOut) internal view virtual {
        if (out < minOut) revert MinOutNotMet(out, minOut);
    }

    function _enforceMinProfit(uint256 profit, uint256 minProfit) internal view virtual {
        if (profit < minProfit) revert ProfitTooLow(profit, minProfit);
    }

    // ---------------------------------------------------------------------------------------------
    // Internals
    // ---------------------------------------------------------------------------------------------

    function _requireHealthParam(uint256 minHf) internal pure {
        if (minHf < MIN_HEALTH_FACTOR) revert HealthFactorParam(minHf);
    }

    function _runFlash(Strategy kind, address asset, uint256 amount, bytes memory data) internal {
        if (_lock != IDLE) revert Reentrant();
        if (amount == 0) revert ZeroAmount();
        _lock = ACTIVE;
        _positionOwner = msg.sender;

        address[] memory assets = new address[](1);
        uint256[] memory amounts = new uint256[](1);
        uint256[] memory modes = new uint256[](1); // 0: no debt opened by the flash loan itself
        assets[0] = asset;
        amounts[0] = amount;
        LENDING_POOL.flashLoan(address(this), assets, amounts, modes, address(this), abi.encode(kind, data), 0);

        _lock = IDLE;
        _positionOwner = address(0);
    }

    /// @dev Swaps all of `amountIn` through the router and returns the measured output. `minOut` is enforced here, on the
    ///      balance change, and must be non-zero.
    function _swap(address tokenIn, address tokenOut, SwapRoute memory route, uint256 amountIn) internal returns (uint256 out) {
        if (route.minOut == 0) revert ZeroMinOut();
        if (amountIn == 0) revert ZeroAmount();
        if (tokenIn == tokenOut) revert SameToken();

        address[] memory path;
        if (route.via == address(0)) {
            path = new address[](2);
            path[0] = tokenIn;
            path[1] = tokenOut;
        } else {
            path = new address[](3);
            path[0] = tokenIn;
            path[1] = route.via;
            path[2] = tokenOut;
        }

        uint256 before = _balance(tokenOut);
        tokenIn.safeApprove(address(ROUTER), amountIn);
        ROUTER.swapExactTokensForTokens(amountIn, route.minOut, path, address(this), block.timestamp);
        out = _balance(tokenOut) - before;
        _enforceMinOut(out, route.minOut);
    }

    /// @dev Pulls `requested` (or the whole balance for max) of the owner's aTokens and withdraws the underlying to this contract.
    function _pullAndWithdraw(address asset, uint256 requested, address owner) internal returns (uint256 withdrawn) {
        address aToken = _aToken(asset);
        withdrawn = requested == type(uint256).max ? IERC20(aToken).balanceOf(owner) : requested;
        if (withdrawn == 0) revert ZeroAmount();
        aToken.safeTransferFrom(owner, address(this), withdrawn);
        LENDING_POOL.withdraw(asset, withdrawn, address(this));
    }

    function _aToken(address asset) internal view returns (address) {
        return LENDING_POOL.getReserveData(asset).aTokenAddress;
    }

    function _balance(address token) internal view returns (uint256) {
        return IERC20(token).balanceOf(address(this));
    }

    function _sweep(address token, address to) internal virtual {
        uint256 balance = _balance(token);
        if (balance > 0) token.safeTransfer(to, balance);
    }

    function _associate(address token) internal {
        if (token == address(0)) revert ZeroAddress();
        int64 code = IHederaTokenService(HTS).associateToken(address(this), token);
        emit Associated(token, code);
        if (code != HTS_SUCCESS && code != HTS_ALREADY_ASSOCIATED) revert AssociationFailed(token, code);
    }
}
