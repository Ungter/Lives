// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IAggregatorV3} from "./interfaces/IAggregatorV3.sol";
import {IERC20} from "./interfaces/IERC20.sol";
import {IERC20Decimals} from "./interfaces/IERC20Decimals.sol";
import {IHederaTokenService} from "./interfaces/IHederaTokenService.sol";
import {IRuleModule} from "./interfaces/IRuleModule.sol";
import {ITakeVault, ExitRoute, DeleverageRoute} from "./interfaces/ITakeVault.sol";
import {IVaultAdapter} from "./interfaces/IVaultAdapter.sol";
import {IFlashExecutor} from "./interfaces/IFlashExecutor.sol";
import {ILendingPool} from "./interfaces/ILendingPool.sol";
import {ExitMath} from "./libraries/ExitMath.sol";
import {FlashMath} from "./libraries/FlashMath.sol";
import {SafeToken} from "./libraries/SafeToken.sol";
import {RuleReasons} from "./rules/RuleTypes.sol";

/// @dev Variable debt token credit delegation (Aave v2 / Bonzo): lets an adapter borrow on behalf of the vault.
interface ICreditDelegation {
    function approveDelegation(address delegatee, uint256 amount) external;
}

/// @title TakeVault
/// @notice Holds a user's funds for Living Takes. The agent (operator) can only trade through owner-allowlisted adapters, inside
///         per-token per-tx and per-day limits, and every take unwinds through exit routes committed when it was opened, with a
///         `minOut` computed on-chain from a Chainlink price. PROPOSAL 6.7; verified with Halmos and Foundry invariants (6.20).
///
/// Roles
///  - owner: the user (may be a threshold-key account). Sets the operator, limits, adapters, feeds and rule templates; withdraws to
///    itself; pauses. Ownership moves in two steps. Nothing the operator or a rule module does can stop `withdraw`, `revokeOperator`
///    or `setPaused`.
///  - operator: the agent. `openTake`, `execute`, `registerRule`, `exit`, `associate`.
///  - rule module: the one module registered for a take (its codehash approved by the owner) may call `exit` for that take, and only
///    while its `check()` returns triggered.
///
/// Units: native HBAR is handled in tinybars (8 decimals) as `address(0)`; `msg.value` and `address(this).balance` are tinybars inside
/// the EVM (the JSON-RPC relay uses weibar, 18 decimals). WHBAR and most HTS tokens use their own decimals, read at `setFeed`.
///
/// Limits: `perTx` caps one `execute`; `perDay` caps the sum of `amountIn` per token per UTC day (`block.timestamp / 1 days`, a fixed
/// window, so up to 2x `perDay` can move across a midnight boundary). A token with `perTx == 0` cannot be spent. `exit` is exempt: it
/// only reduces risk, uses committed routes and is bounded by the oracle `minOut`.
///
/// Association: the vault associates each token of a committed route and each declared `tokenOut` through the HTS precompile (0x167),
/// best effort; `associate` does it explicitly and reverts on failure.
contract TakeVault is ITakeVault {
    using SafeToken for address;

    // ---------------------------------------------------------------------------------------------
    // Types and constants
    // ---------------------------------------------------------------------------------------------

    enum TakeStatus {
        None,
        Open,
        Exited
    }

    struct Limit {
        uint256 perTx;
        uint256 perDay;
    }

    struct Feed {
        address source;
        uint32 maxStaleness;
        uint8 feedDecimals;
        uint8 tokenDecimals;
    }

    struct Take {
        TakeStatus status;
        /// @dev Bit i set once exit route i has been executed (or had nothing to sell).
        uint8 doneMask;
        uint64 openedAt;
        /// @dev False when a priced token had no valid oracle answer at open (then `entryValue` is a lower bound).
        bool entryComplete;
        address rule;
        /// @dev Vault value (USD, 1e18) at `openTake`, from the owner-set feeds. S2's DrawdownBelow compares against it.
        uint256 entryValue;
        ExitRoute[] exits;
        /// @dev S7: the committed flash deleverage (set once by the operator, `deleverageSet`).
        bool deleverageSet;
        DeleverageRoute deleverage;
    }

    /// @dev The three-word prefix of an adapter call plus the vault's balances before it.
    struct Spend {
        address tokenIn;
        uint256 amountIn;
        address tokenOut;
        uint256 inBefore;
        uint256 outBefore;
    }

    address internal constant HTS = address(0x167);
    int64 internal constant HTS_SUCCESS = 22;
    int64 internal constant HTS_ALREADY_ASSOCIATED = 194;
    uint256 internal constant MAX_EXIT_ROUTES = 8;
    uint256 internal constant MAX_TRACKED_TOKENS = 16;
    uint256 internal constant MAX_SLIPPAGE_BPS = 10_000;
    uint256 internal constant DAY = 1 days;
    /// @dev `execute` calldata starts with the selector and the three-word adapter prefix (tokenIn, amountIn, tokenOut).
    uint256 internal constant PREFIX_END = 4 + 3 * 32;
    uint256 internal constant IDLE = 1;
    uint256 internal constant BUSY = 2;
    /// @dev Gas that must remain after a failed deleverage for the full-exit fallback to run. Without it a caller could starve the flash
    ///      call of gas on purpose and push the take into the fallback; the whole transaction reverts instead (and is simply retried).
    uint256 internal constant FALLBACK_GAS = 500_000;
    /// @dev Extra repayment on top of the exact need (interest accrued before the swap, rounding), in bps of it.
    uint256 internal constant DELEVERAGE_MARGIN_BPS = 500;
    /// @dev Upper bound of a committed target health factor (10.0): keeps the sizing arithmetic far from overflow.
    uint256 internal constant MAX_TARGET_HF = 10e18;

    // ---------------------------------------------------------------------------------------------
    // Storage
    // ---------------------------------------------------------------------------------------------

    address public owner;
    address public pendingOwner;
    address public operator;
    bool public paused;

    mapping(address token => Limit) internal _limits;
    mapping(address token => mapping(uint256 day => uint256 amount)) internal _spent;
    mapping(address adapter => bool) public adapterAllowed;
    mapping(bytes32 codehash => bool) public ruleTemplateApproved;
    mapping(address token => Feed) internal _feeds;
    address[] internal _tracked;

    mapping(bytes32 takeId => Take) internal _takes;
    /// @notice Tokens a take currently holds inside the vault, from verified balance deltas (the exit sells at most this).
    mapping(bytes32 takeId => mapping(address token => uint256 amount)) public held;

    uint256 internal _lock = IDLE;

    /// @notice S7: the owner-approved FlashExecutor whose `vault()` is this vault (0 = flash deleverage off).
    address public flashExecutor;
    /// @notice S7: rule-module code hashes (a subset of `ruleTemplateApproved`) whose registered module may call `deleverage`.
    mapping(bytes32 codehash => bool) public deleverageTemplateApproved;

    // ---------------------------------------------------------------------------------------------
    // Events and errors
    // ---------------------------------------------------------------------------------------------

    event OperatorSet(address indexed operator);
    event OperatorRevoked(address indexed operator);
    event OwnershipTransferStarted(address indexed owner, address indexed pendingOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event LimitsSet(address indexed token, uint256 perTx, uint256 perDay);
    event AdapterSet(address indexed adapter, bool allowed);
    event RuleTemplateSet(bytes32 indexed codehash, bool allowed);
    event FeedSet(address indexed token, address indexed source, uint32 maxStaleness, uint8 feedDecimals, uint8 tokenDecimals);
    event PausedSet(bool paused);
    event CreditDelegated(address indexed debtToken, address indexed adapter, uint256 amount);
    event Withdrawn(address indexed token, address indexed to, uint256 amount);
    event Received(address indexed from, uint256 tinybars);
    event Associated(address indexed token, int64 responseCode);
    event TakeOpened(bytes32 indexed takeId, uint256 entryValue, bool entryComplete, uint256 routes);
    event Executed(
        bytes32 indexed takeId, address indexed adapter, address tokenIn, uint256 amountIn, uint256 spent, address tokenOut, uint256 received
    );
    event RuleRegistered(bytes32 indexed takeId, address indexed module);
    event TakeExited(bytes32 indexed takeId, uint8 reason, address indexed caller, bool complete);
    event ExitRouteDone(bytes32 indexed takeId, uint256 indexed index, address tokenIn, uint256 amountIn, address tokenOut, uint256 received);
    event ExitRouteFailed(bytes32 indexed takeId, uint256 indexed index, bytes4 reason);
    event FlashExecutorSet(address indexed executor);
    event DeleverageTemplateSet(bytes32 indexed codehash, bool allowed);
    event DeleverageRouteSet(
        bytes32 indexed takeId, address debtAsset, address collateralAsset, uint256 maxRepay, uint256 targetHealthFactor, uint16 maxSlippageBps, address via
    );
    /// @dev `repaid` is in debt-asset units, `collateralSold` in collateral units, `minOut` the on-chain floor of the sale (debt units).
    event Deleveraged(bytes32 indexed takeId, uint8 reason, address indexed caller, uint256 repaid, uint256 collateralSold, uint256 minOut);
    /// @dev The flash deleverage reverted (`reason` = the first four bytes of its revert data); the take is being exited in full instead.
    event DeleverageFailed(bytes32 indexed takeId, bytes4 reason);

    error NotOwner();
    error NotOperator();
    error NotAuthorized();
    error NotSelf();
    error Reentrant();
    error PausedError();
    error ZeroAddress();
    error ZeroAmount();
    error ZeroTakeId();
    error ZeroHash();
    error NotAContract(address account);
    error LimitsInverted(uint256 perTx, uint256 perDay);
    error LimitNotSet(address token);
    error PerTxLimit(address token, uint256 amount, uint256 perTx);
    error PerDayLimit(address token, uint256 spentToday, uint256 perDay);
    error AdapterNotAllowed(address adapter);
    error BadAdapterData();
    error AdapterCallFailed();
    error OverSpent(uint256 spent, uint256 amountIn);
    error NoOutput(address token);
    error TakeExists(bytes32 takeId);
    error TakeNotOpen(bytes32 takeId);
    error TooManyRoutes(uint256 count);
    error BadRoute(uint256 index);
    error RuleAlreadyRegistered(bytes32 takeId);
    error RuleTemplateNotApproved(bytes32 codehash);
    error RuleTakeMismatch(bytes32 expected, bytes32 actual);
    error RuleNotTriggered();
    error TooManyFeeds();
    error BadFeed(address token);
    error PriceUnavailable(address token);
    error ZeroMinOut();
    error ExitBelowMin(uint256 received, uint256 minOut);
    error NativeTransferFailed();
    error AssociationFailed(address token, int64 responseCode);
    error FlashExecutorMismatch(address executor, address executorVault);
    error NoFlashExecutor();
    error NoDeleverageRoute(bytes32 takeId);
    error DeleverageRouteExists(bytes32 takeId);
    error BadDeleverageRoute();
    error DeleverageTemplateNotApproved(bytes32 codehash);
    error NotHealthTrigger(uint8 reason);
    error NothingToRepay();
    error AlreadyAboveTarget(uint256 healthFactor, uint256 target);
    error TargetUnreachable(uint256 target, uint256 costWad);
    error SaleBelowRepayment(uint256 minOut, uint256 owed);
    error NotEnoughGas(uint256 remaining);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyOperator() {
        if (msg.sender != operator || msg.sender == address(0)) revert NotOperator();
        _;
    }

    modifier whenNotPaused() {
        if (paused) revert PausedError();
        _;
    }

    modifier nonReentrant() {
        if (_lock != IDLE) revert Reentrant();
        _lock = BUSY;
        _;
        _lock = IDLE;
    }

    constructor(address owner_, address operator_) {
        if (owner_ == address(0)) revert ZeroAddress();
        owner = owner_;
        emit OwnershipTransferred(address(0), owner_);
        if (operator_ != address(0)) {
            operator = operator_;
            emit OperatorSet(operator_);
        }
    }

    /// @notice Small HBAR reserve for HSS scheduled-call execution and gas (tinybars).
    receive() external payable {
        emit Received(msg.sender, msg.value);
    }

    // ---------------------------------------------------------------------------------------------
    // Owner
    // ---------------------------------------------------------------------------------------------

    function setOperator(address newOperator) external onlyOwner {
        if (newOperator == address(0)) revert ZeroAddress();
        operator = newOperator;
        emit OperatorSet(newOperator);
    }

    /// @notice Removes the agent. Works while paused. Open takes can still be exited by the owner.
    function revokeOperator() external onlyOwner {
        emit OperatorRevoked(operator);
        operator = address(0);
    }

    function setLimits(address token, uint256 perTx, uint256 perDay) external onlyOwner {
        if (perTx > perDay) revert LimitsInverted(perTx, perDay);
        _limits[token] = Limit(perTx, perDay);
        emit LimitsSet(token, perTx, perDay);
    }

    function setAdapter(address adapter, bool allowed) external onlyOwner {
        if (adapter == address(0)) revert ZeroAddress();
        if (allowed && adapter.code.length == 0) revert NotAContract(adapter);
        adapterAllowed[adapter] = allowed;
        emit AdapterSet(adapter, allowed);
    }

    function approveRuleTemplate(bytes32 codehash, bool allowed) external onlyOwner {
        if (codehash == bytes32(0)) revert ZeroHash();
        ruleTemplateApproved[codehash] = allowed;
        emit RuleTemplateSet(codehash, allowed);
    }

    /// @notice Sets the Chainlink feed used to price `token` (USD). `token == address(0)` is native HBAR (8 decimals). `feed == address(0)`
    ///         removes it. `maxStaleness` is in seconds; set it above the feed's heartbeat. Reads the token's and the feed's decimals.
    function setFeed(address token, address feed, uint32 maxStaleness) external onlyOwner {
        Feed storage f = _feeds[token];
        if (feed == address(0)) {
            if (f.source != address(0)) _untrack(token);
            delete _feeds[token];
            emit FeedSet(token, address(0), 0, 0, 0);
            return;
        }
        if (maxStaleness == 0 || feed.code.length == 0) revert BadFeed(token);
        uint8 feedDecimals = IAggregatorV3(feed).decimals();
        uint8 tokenDecimals = token == address(0) ? 8 : IERC20Decimals(token).decimals();
        if (feedDecimals > 18 || tokenDecimals > 18) revert BadFeed(token);
        if (f.source == address(0)) {
            if (_tracked.length >= MAX_TRACKED_TOKENS) revert TooManyFeeds();
            _tracked.push(token);
        }
        _feeds[token] = Feed(feed, maxStaleness, feedDecimals, tokenDecimals);
        emit FeedSet(token, feed, maxStaleness, feedDecimals, tokenDecimals);
    }

    /// @notice Stops the agent: `openTake`, `execute` and `registerRule` revert. `exit`, `withdraw`, `revokeOperator` and ownership
    ///         changes keep working.
    function setPaused(bool value) external onlyOwner {
        paused = value;
        emit PausedSet(value);
    }

    /// @notice Always to the owner. `token == address(0)` withdraws HBAR (tinybars). Never blocked by pause, limits or the operator.
    function withdraw(address token, uint256 amount) external onlyOwner {
        if (amount == 0) revert ZeroAmount();
        address to = owner;
        if (token == address(0)) {
            (bool ok,) = to.call{value: amount}("");
            if (!ok) revert NativeTransferFailed();
        } else {
            token.safeTransfer(to, amount);
        }
        emit Withdrawn(token, to, amount);
    }

    /// @notice Lets an allowlisted adapter borrow on the vault's behalf (Aave v2 credit delegation on a variable debt token).
    function approveBorrowDelegation(address debtToken, address adapter, uint256 amount) external onlyOwner {
        if (!adapterAllowed[adapter]) revert AdapterNotAllowed(adapter);
        ICreditDelegation(debtToken).approveDelegation(adapter, amount);
        emit CreditDelegated(debtToken, adapter, amount);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner || msg.sender == address(0)) revert NotAuthorized();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    // ---------------------------------------------------------------------------------------------
    // Operator
    // ---------------------------------------------------------------------------------------------

    /// @notice Opens a take and commits its exit routes. Records the vault value (USD, 1e18) as the take's entry value.
    function openTake(bytes32 takeId, ExitRoute[] calldata exits) external onlyOperator whenNotPaused {
        if (takeId == bytes32(0)) revert ZeroTakeId();
        Take storage t = _takes[takeId];
        if (t.status != TakeStatus.None) revert TakeExists(takeId);
        if (exits.length > MAX_EXIT_ROUTES) revert TooManyRoutes(exits.length);

        for (uint256 i = 0; i < exits.length; i++) {
            ExitRoute calldata e = exits[i];
            if (!adapterAllowed[e.adapter] || e.maxSlippageBps > MAX_SLIPPAGE_BPS || e.path.length < 40) revert BadRoute(i);
            bytes memory path = e.path;
            address tokenIn = _firstAddress(path);
            address tokenOut = _lastAddress(path);
            if (tokenIn == address(0) || tokenOut == address(0) || tokenIn == tokenOut) revert BadRoute(i);
            ExitRoute storage r = t.exits.push();
            r.adapter = e.adapter;
            r.path = e.path;
            r.maxSlippageBps = e.maxSlippageBps;
            _associate(tokenIn);
            _associate(tokenOut);
        }

        (uint256 value, bool complete) = navValue();
        t.status = TakeStatus.Open;
        t.openedAt = uint64(block.timestamp);
        t.entryValue = value;
        t.entryComplete = complete;
        emit TakeOpened(takeId, value, complete, exits.length);
    }

    /// @notice Runs one adapter call for an open take. `data` is `adapter.fn(tokenIn, amountIn, tokenOut, ...)` (see IVaultAdapter).
    ///         The vault approves exactly `amountIn` of `tokenIn` (or sends it as native value), checks the limits, and afterwards
    ///         verifies on its own balances that no more than `amountIn` left and that `tokenOut` arrived (when one is declared).
    function execute(bytes32 takeId, address adapter, bytes calldata data)
        external
        onlyOperator
        whenNotPaused
        nonReentrant
        returns (bytes memory ret)
    {
        if (_takes[takeId].status != TakeStatus.Open) revert TakeNotOpen(takeId);
        if (!adapterAllowed[adapter]) revert AdapterNotAllowed(adapter);
        if (data.length < PREFIX_END) revert BadAdapterData();
        Spend memory s;
        (s.tokenIn, s.amountIn, s.tokenOut) = abi.decode(data[4:PREFIX_END], (address, uint256, address));

        if (s.amountIn == 0) {
            if (s.tokenIn != address(0)) revert ZeroAmount();
        } else {
            _consume(s.tokenIn, s.amountIn);
        }
        if (s.tokenOut != address(0)) _associate(s.tokenOut);

        s.inBefore = _balance(s.tokenIn);
        s.outBefore = _balance(s.tokenOut);
        if (s.tokenIn != address(0)) s.tokenIn.safeApprove(adapter, s.amountIn);
        bool ok;
        (ok, ret) = adapter.call{value: s.tokenIn == address(0) ? s.amountIn : 0}(data);
        if (!ok) _bubble(ret);
        if (s.tokenIn != address(0)) s.tokenIn.safeApprove(adapter, 0);

        (uint256 spent, uint256 received) = _measure(s);
        _credit(takeId, s.tokenIn, spent, s.tokenOut, received);
        emit Executed(takeId, adapter, s.tokenIn, s.amountIn, spent, s.tokenOut, received);
    }

    /// @notice Registers the take's rule module. Its code hash must be owner-approved and the module must report this take.
    function registerRule(bytes32 takeId, address module) external onlyOperator whenNotPaused {
        Take storage t = _takes[takeId];
        if (t.status != TakeStatus.Open) revert TakeNotOpen(takeId);
        if (t.rule != address(0)) revert RuleAlreadyRegistered(takeId);
        if (module.code.length == 0) revert NotAContract(module);
        bytes32 codehash = module.codehash;
        if (!ruleTemplateApproved[codehash]) revert RuleTemplateNotApproved(codehash);
        bytes32 reported = IRuleModule(module).takeId();
        if (reported != takeId) revert RuleTakeMismatch(takeId, reported);
        // A deleverage-capable module is only useful with a committed route: commit it first (`setDeleverageRoute`).
        if (deleverageTemplateApproved[codehash] && !t.deleverageSet) revert NoDeleverageRoute(takeId);
        t.rule = module;
        emit RuleRegistered(takeId, module);
    }

    /// @notice Associates the vault with an HTS token. Operator or owner.
    function associate(address token) external {
        if (msg.sender != owner && msg.sender != operator) revert NotAuthorized();
        if (token == address(0)) revert ZeroAddress();
        (bool ok, int64 code) = _tryAssociate(token);
        emit Associated(token, code);
        if (!ok) revert AssociationFailed(token, code);
    }

    // ---------------------------------------------------------------------------------------------
    // Exit
    // ---------------------------------------------------------------------------------------------

    /// @notice Unwinds the take through the routes committed at `openTake`. Callable by the owner, the operator, or the take's own
    ///         registered rule module while `check()` is triggered. Works while paused and is exempt from the spend limits. Each route
    ///         is independent: one that fails (stale oracle, adapter revert, `minOut` not met) emits `ExitRouteFailed` and the take stays
    ///         open so the exit can be retried; the take is marked exited once every route is done.
    function exit(bytes32 takeId, uint8 reason) external nonReentrant {
        Take storage t = _takes[takeId];
        if (t.status != TakeStatus.Open) revert TakeNotOpen(takeId);
        if (msg.sender != owner && msg.sender != operator) {
            address rule = t.rule;
            if (rule == address(0) || msg.sender != rule) revert NotAuthorized();
            (bool triggered,) = IRuleModule(rule).check();
            if (!triggered) revert RuleNotTriggered();
        }
        _unwind(takeId, reason);
    }

    /// @dev The exit body, shared by `exit` and the full-exit fallback of a failed `deleverage`. Callers have authorized and hold the lock.
    function _unwind(bytes32 takeId, uint8 reason) internal {
        Take storage t = _takes[takeId];
        uint256 n = t.exits.length;
        for (uint256 i = 0; i < n; i++) {
            if (t.doneMask & uint8(uint256(1) << i) != 0) continue;
            try this.exitRoute(takeId, i) {}
            catch (bytes memory reasonData) {
                emit ExitRouteFailed(takeId, i, reasonData.length >= 4 ? bytes4(reasonData) : bytes4(0));
            }
        }
        bool complete = uint256(t.doneMask) == (uint256(1) << n) - 1;
        if (complete) t.status = TakeStatus.Exited;
        emit TakeExited(takeId, reason, msg.sender, complete);
    }

    /// @dev Self-call wrapper so one failing route reverts only itself. Not callable from outside.
    function exitRoute(bytes32 takeId, uint256 index) external {
        if (msg.sender != address(this)) revert NotSelf();
        Take storage t = _takes[takeId];
        ExitRoute storage r = t.exits[index];
        bytes memory path = r.path;
        Spend memory s;
        s.tokenIn = _firstAddress(path);
        s.tokenOut = _lastAddress(path);

        uint256 balance = _balance(s.tokenIn);
        uint256 h = held[takeId][s.tokenIn];
        s.amountIn = h < balance ? h : balance;
        uint8 bit = uint8(uint256(1) << index);
        if (s.amountIn == 0) {
            t.doneMask |= bit;
            emit ExitRouteDone(takeId, index, s.tokenIn, 0, s.tokenOut, 0);
            return;
        }
        uint256 minOut = _exitMinOut(s.tokenIn, s.tokenOut, s.amountIn, r.maxSlippageBps);
        (uint256 spent, uint256 received) = _runExit(r.adapter, s, minOut, path);
        _credit(takeId, s.tokenIn, spent, s.tokenOut, received);
        t.doneMask |= bit;
        emit ExitRouteDone(takeId, index, s.tokenIn, spent, s.tokenOut, received);
    }

    // ---------------------------------------------------------------------------------------------
    // Flash deleverage (S7, PROPOSAL 6.8 / 6.18)
    // ---------------------------------------------------------------------------------------------

    /// @notice Owner. Approves the FlashExecutor this vault uses (0 turns the feature off). The executor must already list this vault as its
    ///         `vault()`, so the vault is the position owner of everything the executor does for it.
    function setFlashExecutor(address executor) external onlyOwner {
        if (executor != address(0)) {
            if (executor.code.length == 0) revert NotAContract(executor);
            address registered = IFlashExecutor(executor).vault();
            if (registered != address(this)) revert FlashExecutorMismatch(executor, registered);
        }
        flashExecutor = executor;
        emit FlashExecutorSet(executor);
    }

    /// @notice Owner. Marks a rule-module code hash as deleverage-capable: its registered module may call `deleverage` for its own take
    ///         while its `check()` reports the HealthFactorBelow reason. The hash must also be approved with `approveRuleTemplate`.
    function approveDeleverageTemplate(bytes32 codehash, bool allowed) external onlyOwner {
        if (codehash == bytes32(0)) revert ZeroHash();
        deleverageTemplateApproved[codehash] = allowed;
        emit DeleverageTemplateSet(codehash, allowed);
    }

    /// @notice Operator, once per open take (and before a deleverage-capable module is registered): commits the flash deleverage. Nobody can
    ///         change or choose any of it afterwards; a rule module only decides WHEN. Needs a feed for both assets (the sale's `minOut` and
    ///         the amount of collateral sold come from the Chainlink prices) and a FlashExecutor.
    function setDeleverageRoute(bytes32 takeId, DeleverageRoute calldata route) external onlyOperator whenNotPaused {
        Take storage t = _takes[takeId];
        if (t.status != TakeStatus.Open) revert TakeNotOpen(takeId);
        if (t.deleverageSet) revert DeleverageRouteExists(takeId);
        if (flashExecutor == address(0)) revert NoFlashExecutor();
        if (
            route.debtAsset == address(0) || route.collateralAsset == address(0) || route.debtAsset == route.collateralAsset
                || route.maxRepay == 0 || route.targetHealthFactor < 1e18 || route.targetHealthFactor > MAX_TARGET_HF
                || route.maxSlippageBps >= MAX_SLIPPAGE_BPS
        ) revert BadDeleverageRoute();
        if (_feeds[route.debtAsset].source == address(0)) revert BadFeed(route.debtAsset);
        if (_feeds[route.collateralAsset].source == address(0)) revert BadFeed(route.collateralAsset);
        t.deleverageSet = true;
        t.deleverage = route;
        _associate(route.debtAsset);
        _associate(route.collateralAsset);
        emit DeleverageRouteSet(
            takeId, route.debtAsset, route.collateralAsset, route.maxRepay, route.targetHealthFactor, route.maxSlippageBps, route.via
        );
    }

    /// @notice Cuts the take's Bonzo risk with a flash deleverage instead of a full exit. Callable by the owner, the operator, or the take's
    ///         registered rule module when (a) its code hash is an approved deleverage template, (b) its own `check()` is triggered and (c)
    ///         the reason is HealthFactorBelow: a module of another take, or one with no health rule, cannot reach it. Works while paused.
    ///
    ///         The vault, not the caller, fixes every number. It repays what the position needs to get back to the committed target health
    ///         factor, computed from the pool's own health factor and liquidation threshold right now (`_repayNeeded`), at most the committed
    ///         `maxRepay` and its variable debt; sells exactly the collateral whose Chainlink value covers the repayment plus the flash
    ///         premium grossed up by `maxSlippageBps`; sets the sale's `minOut` from the same prices; and the executor reverts unless the
    ///         health factor ends at or above the target (or the debt is closed). Aave v2: the executor pulls the vault's aTokens, so the
    ///         vault approves the collateral aToken for exactly the amount sold and resets it afterwards; repaying and withdrawing need no
    ///         credit delegation (that is only for borrowing).
    ///
    ///         If the flash deleverage reverts for any reason (a stale or missing price, thin liquidity so the swap misses `minOut`, a cap
    ///         too small for the target, the flash pool lacking funds, ...): when the CALLER IS THE RULE MODULE (nobody is watching) the
    ///         vault emits `DeleverageFailed` and unwinds the take through its committed exit routes in the same transaction (exactly what
    ///         `exit` does), so the gentler path failing never leaves the take unprotected; only when too little gas is left to run that
    ///         fallback does the call revert. When the owner or the operator calls, the failure is returned (the call reverts with the
    ///         reason, nothing changed) and they decide. NOTE the fallback only moves what the committed routes can move: a Bonzo position
    ///         with debt outstanding cannot be withdrawn, so for such a take the full exit leaves the collateral supplied and the failure is
    ///         visible in `DeleverageFailed` / `ExitRouteFailed` for the off-chain monitor (liquidation guardian) to act on.
    ///         A deleverage that works leaves the take Open; `held` is credited with the leftover tokens the executor returns.
    function deleverage(bytes32 takeId, uint8 reason) external nonReentrant {
        Take storage t = _takes[takeId];
        if (t.status != TakeStatus.Open) revert TakeNotOpen(takeId);
        if (msg.sender != owner && msg.sender != operator) {
            address rule = t.rule;
            if (rule == address(0) || msg.sender != rule) revert NotAuthorized();
            bytes32 hash = rule.codehash;
            if (!deleverageTemplateApproved[hash]) revert DeleverageTemplateNotApproved(hash);
            (bool triggered, uint8 why) = IRuleModule(rule).check();
            if (!triggered) revert RuleNotTriggered();
            _requireHealthTrigger(why);
        }
        if (!t.deleverageSet) revert NoDeleverageRoute(takeId);

        try this.runDeleverage(takeId) returns (uint256 repaid, uint256 sold, uint256 minOut) {
            emit Deleveraged(takeId, reason, msg.sender, repaid, sold, minOut);
        } catch (bytes memory data) {
            // The owner and the operator asked for a deleverage and get the failure back, with nothing changed (they can `exit`).
            if (msg.sender == owner || msg.sender == operator) _bubble(data);
            // The rule module acts unattended: a failed deleverage becomes the committed full exit instead.
            emit DeleverageFailed(takeId, data.length >= 4 ? bytes4(data) : bytes4(0));
            if (gasleft() < FALLBACK_GAS) revert NotEnoughGas(gasleft());
            _unwind(takeId, reason);
        }
    }

    /// @dev Self-call wrapper so a failing deleverage reverts all its own effects (approvals, partial pool calls) and `deleverage` can fall
    ///      back. Not callable from outside.
    function runDeleverage(bytes32 takeId) external returns (uint256 repay, uint256 sold, uint256 minOut) {
        if (msg.sender != address(this)) revert NotSelf();
        DeleverageRoute memory r = _takes[takeId].deleverage;
        IFlashExecutor executor = IFlashExecutor(flashExecutor);
        if (address(executor) == address(0)) revert NoFlashExecutor();
        ILendingPool pool = ILendingPool(executor.LENDING_POOL());

        // Size: repay what the debt allows under the cap, and sell the collateral that covers it with the premium and the slippage.
        (repay, sold, minOut) = _sizeDeleverage(r, pool);

        address aToken = pool.getReserveData(r.collateralAsset).aTokenAddress;
        uint256 debtBefore = _balance(r.debtAsset);
        uint256 collateralBefore = _balance(r.collateralAsset);
        aToken.safeApprove(address(executor), sold);
        executor.deleverage(
            IFlashExecutor.DeleverageParams({
                collateral: r.collateralAsset,
                debt: r.debtAsset,
                amount: repay,
                collateralAmount: sold,
                route: IFlashExecutor.SwapRoute({via: r.via, minOut: minOut}),
                minHealthFactor: r.targetHealthFactor
            })
        );
        aToken.safeApprove(address(executor), 0);

        // The aTokens that left are no longer the take's; what the executor swept back (debt surplus, collateral dust) is.
        uint256 aHeld = held[takeId][aToken];
        held[takeId][aToken] = aHeld > sold ? aHeld - sold : 0;
        uint256 debtAfter = _balance(r.debtAsset);
        uint256 collateralAfter = _balance(r.collateralAsset);
        if (debtAfter > debtBefore) held[takeId][r.debtAsset] += debtAfter - debtBefore;
        if (collateralAfter > collateralBefore) held[takeId][r.collateralAsset] += collateralAfter - collateralBefore;
    }

    /// @dev A module may deleverage only because its HealthFactorBelow rule fired. `virtual` only so the Halmos suite can build a
    ///      deliberately broken vault and prove its properties catch it.
    function _requireHealthTrigger(uint8 why) internal pure virtual {
        if (why != RuleReasons.HEALTH) revert NotHealthTrigger(why);
    }

    /// @dev Repay what the position needs to get back to the committed target (`_repayNeeded`, from the pool's own health factor right now),
    ///      never more than the committed cap or the vault's variable debt, and sell the collateral that covers it plus the flash premium.
    function _sizeDeleverage(DeleverageRoute memory r, ILendingPool pool) internal view virtual returns (uint256 repay, uint256 sold, uint256 minOut) {
        uint256 debt = IERC20(pool.getReserveData(r.debtAsset).variableDebtTokenAddress).balanceOf(address(this));
        if (debt == 0) revert NothingToRepay();
        repay = _repayNeeded(r, pool, debt);
        if (repay > r.maxRepay) repay = r.maxRepay;
        if (repay > debt) repay = debt;
        if (repay == 0) revert NothingToRepay();
        (sold, minOut) = _saleFor(r, repay + FlashMath.premiumCeil(repay, pool.FLASHLOAN_PREMIUM_TOTAL()));
    }

    /// @dev Debt units to repay so the health factor reaches the target. Repaying a fraction f of the debt D frees collateral worth
    ///      c*f*D to sell (c = (1 + flash premium) / (1 - slippage)), so HF' = (HF*D - c*LT*f*D) / (D - f*D) >= T gives
    ///      f = (T - HF) / (T - c*LT). Everything is a ratio (the pool's health factor and weighted liquidation threshold), so the Aave base
    ///      currency does not matter. A 5% margin covers interest accrued and rounding; the executor's own health-factor check is the proof.
    function _repayNeeded(DeleverageRoute memory r, ILendingPool pool, uint256 debt) internal view returns (uint256) {
        (,,, uint256 thresholdBps,, uint256 hf) = pool.getUserAccountData(address(this));
        uint256 target = r.targetHealthFactor;
        if (hf >= target) revert AlreadyAboveTarget(hf, target);
        uint256 costWad = ((10_000 + pool.FLASHLOAN_PREMIUM_TOTAL()) * thresholdBps * 1e18) / ((10_000 - uint256(r.maxSlippageBps)) * 10_000);
        if (target <= costWad) revert TargetUnreachable(target, costWad);
        uint256 fractionWad = FlashMath.ceilDiv((target - hf) * 1e18, target - costWad);
        uint256 exact = FlashMath.ceilDiv(debt * fractionWad, 1e18);
        return FlashMath.ceilDiv(exact * (10_000 + DELEVERAGE_MARGIN_BPS), 10_000);
    }

    /// @dev Collateral to sell and its `minOut` (debt units) so that the sale covers `owed`: sold = fairIn(grossUp(owed, slippage)),
    ///      minOut = floor of the fair value of `sold` less the slippage. `ExitMath` guarantees minOut >= owed; the check is defensive.
    function _saleFor(DeleverageRoute memory r, uint256 owed) internal view virtual returns (uint256 sold, uint256 minOut) {
        (bool okD, uint256 priceD) = _price(r.debtAsset);
        if (!okD) revert PriceUnavailable(r.debtAsset);
        (bool okC, uint256 priceC) = _price(r.collateralAsset);
        if (!okC) revert PriceUnavailable(r.collateralAsset);
        Feed storage fd = _feeds[r.debtAsset];
        Feed storage fc = _feeds[r.collateralAsset];
        sold = ExitMath.fairIn(ExitMath.grossUp(owed, r.maxSlippageBps), priceD, fd.feedDecimals, fd.tokenDecimals, priceC, fc.feedDecimals, fc.tokenDecimals);
        uint256 fair = ExitMath.fairOut(sold, priceC, fc.feedDecimals, fc.tokenDecimals, priceD, fd.feedDecimals, fd.tokenDecimals);
        minOut = ExitMath.minOut(fair, r.maxSlippageBps);
        if (minOut < owed) revert SaleBelowRepayment(minOut, owed);
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    function limitsOf(address token) external view returns (uint256 perTx, uint256 perDay) {
        Limit storage l = _limits[token];
        return (l.perTx, l.perDay);
    }

    /// @notice Amount counted against `perDay` today (UTC day).
    function spentToday(address token) external view returns (uint256) {
        return _spent[token][block.timestamp / DAY];
    }

    function feedOf(address token) external view returns (address source, uint32 maxStaleness, uint8 feedDecimals, uint8 tokenDecimals) {
        Feed storage f = _feeds[token];
        return (f.source, f.maxStaleness, f.feedDecimals, f.tokenDecimals);
    }

    function trackedTokens() external view returns (address[] memory) {
        return _tracked;
    }

    function takeInfo(bytes32 takeId)
        external
        view
        returns (TakeStatus status, address rule, uint64 openedAt, uint256 entryValue, bool entryComplete, uint8 doneMask, uint256 routes)
    {
        Take storage t = _takes[takeId];
        return (t.status, t.rule, t.openedAt, t.entryValue, t.entryComplete, t.doneMask, t.exits.length);
    }

    function routeOf(bytes32 takeId, uint256 index) external view returns (address adapter, bytes memory path, uint16 maxSlippageBps) {
        ExitRoute storage r = _takes[takeId].exits[index];
        return (r.adapter, r.path, r.maxSlippageBps);
    }

    /// @notice The committed flash deleverage of a take (`set` is false until `setDeleverageRoute`).
    function deleverageOf(bytes32 takeId) external view returns (bool set, DeleverageRoute memory route) {
        Take storage t = _takes[takeId];
        return (t.deleverageSet, t.deleverage);
    }

    /// @notice What `deleverage` would repay, sell and require right now (reverts like the real call would on a missing price/route).
    function previewDeleverage(bytes32 takeId) external view returns (uint256 repay, uint256 sold, uint256 minOut) {
        Take storage t = _takes[takeId];
        if (!t.deleverageSet) revert NoDeleverageRoute(takeId);
        if (flashExecutor == address(0)) revert NoFlashExecutor();
        return _sizeDeleverage(t.deleverage, ILendingPool(IFlashExecutor(flashExecutor).LENDING_POOL()));
    }

    /// @notice Value of the tokens that have a valid feed, in USD scaled 1e18. `complete` is false when a held token has no valid price.
    function navValue() public view returns (uint256 value, bool complete) {
        complete = true;
        uint256 n = _tracked.length;
        for (uint256 i = 0; i < n; i++) {
            address token = _tracked[i];
            uint256 balance = _balance(token);
            if (balance == 0) continue;
            (bool ok, uint256 price) = _price(token);
            if (!ok) {
                complete = false;
                continue;
            }
            Feed storage f = _feeds[token];
            value += ExitMath.usdValue(balance, price, f.feedDecimals, f.tokenDecimals);
        }
    }

    /// @notice What the exit would require as `minOut` for `amountIn` of `tokenIn` into `tokenOut`. Reverts with PriceUnavailable.
    function previewMinOut(address tokenIn, address tokenOut, uint256 amountIn, uint16 slippageBps) external view returns (uint256) {
        return _exitMinOut(tokenIn, tokenOut, amountIn, slippageBps);
    }

    // ---------------------------------------------------------------------------------------------
    // Internals
    // ---------------------------------------------------------------------------------------------

    /// @dev The limit check is `virtual` only so the Halmos suite can build deliberately broken vaults and prove its properties catch them.
    function _consume(address token, uint256 amount) internal virtual {
        Limit storage l = _limits[token];
        uint256 perTx = l.perTx;
        if (perTx == 0) revert LimitNotSet(token);
        if (amount > perTx) revert PerTxLimit(token, amount, perTx);
        uint256 day = block.timestamp / DAY;
        uint256 used = _spent[token][day] + amount;
        if (used > l.perDay) revert PerDayLimit(token, used, l.perDay);
        _spent[token][day] = used;
    }

    /// @dev Approves exactly `s.amountIn`, calls the committed adapter's `exit` and checks the balance deltas against the on-chain `minOut`.
    function _runExit(address adapter, Spend memory s, uint256 minOut, bytes memory path) internal returns (uint256 spent, uint256 received) {
        if (!adapterAllowed[adapter]) revert AdapterNotAllowed(adapter);
        _associate(s.tokenOut);
        s.inBefore = _balance(s.tokenIn);
        s.outBefore = _balance(s.tokenOut);
        s.tokenIn.safeApprove(adapter, s.amountIn);
        (bool ok, bytes memory ret) = adapter.call(abi.encodeCall(IVaultAdapter.exit, (s.tokenIn, s.amountIn, s.tokenOut, minOut, path)));
        if (!ok) _bubble(ret);
        s.tokenIn.safeApprove(adapter, 0);
        uint256 inAfter = _balance(s.tokenIn);
        spent = s.inBefore > inAfter ? s.inBefore - inAfter : 0;
        if (spent > s.amountIn) revert OverSpent(spent, s.amountIn);
        uint256 outAfter = _balance(s.tokenOut);
        received = outAfter > s.outBefore ? outAfter - s.outBefore : 0;
        if (received < minOut) revert ExitBelowMin(received, minOut);
    }

    /// @dev Balance-delta checks after an adapter call: at most `amountIn` left the vault, and the declared output token arrived.
    function _measure(Spend memory s) internal view virtual returns (uint256 spent, uint256 received) {
        uint256 inAfter = _balance(s.tokenIn);
        spent = s.inBefore > inAfter ? s.inBefore - inAfter : 0;
        if (spent > s.amountIn) revert OverSpent(spent, s.amountIn);
        // `tokenOut == tokenIn` declares that no new token is required (repay, unstake); `address(0)` as output means native HBAR.
        if (s.tokenOut != s.tokenIn) {
            uint256 outAfter = _balance(s.tokenOut);
            received = outAfter > s.outBefore ? outAfter - s.outBefore : 0;
            if (received == 0) revert NoOutput(s.tokenOut);
        }
    }

    function _credit(bytes32 takeId, address tokenIn, uint256 spent, address tokenOut, uint256 received) internal {
        if (spent > 0) {
            uint256 h = held[takeId][tokenIn];
            held[takeId][tokenIn] = h > spent ? h - spent : 0;
        }
        if (received > 0) held[takeId][tokenOut] += received;
    }

    /// @dev Valid price of `token` from its feed, or (false, 0) when there is no feed or the answer fails the consumer-side checks.
    function _price(address token) internal view returns (bool ok, uint256 price) {
        Feed storage f = _feeds[token];
        if (f.source == address(0)) return (false, 0);
        try IAggregatorV3(f.source).latestRoundData() returns (uint80 roundId, int256 answer, uint256, uint256 updatedAt, uint80 answeredInRound) {
            if (!ExitMath.priceValid(answer, updatedAt, roundId, answeredInRound, block.timestamp, f.maxStaleness)) return (false, 0);
            return (true, uint256(answer));
        } catch {
            return (false, 0);
        }
    }

    function _exitMinOut(address tokenIn, address tokenOut, uint256 amountIn, uint256 slippageBps) internal view virtual returns (uint256 minOut) {
        (bool okIn, uint256 priceIn) = _price(tokenIn);
        if (!okIn) revert PriceUnavailable(tokenIn);
        (bool okOut, uint256 priceOut) = _price(tokenOut);
        if (!okOut) revert PriceUnavailable(tokenOut);
        Feed storage fi = _feeds[tokenIn];
        Feed storage fo = _feeds[tokenOut];
        uint256 fair = ExitMath.fairOut(amountIn, priceIn, fi.feedDecimals, fi.tokenDecimals, priceOut, fo.feedDecimals, fo.tokenDecimals);
        minOut = ExitMath.minOut(fair, slippageBps);
        if (minOut == 0) revert ZeroMinOut();
    }

    function _untrack(address token) internal {
        uint256 n = _tracked.length;
        for (uint256 i = 0; i < n; i++) {
            if (_tracked[i] == token) {
                _tracked[i] = _tracked[n - 1];
                _tracked.pop();
                return;
            }
        }
    }

    function _balance(address token) internal view returns (uint256) {
        return token == address(0) ? address(this).balance : IERC20(token).balanceOf(address(this));
    }

    function _tryAssociate(address token) internal returns (bool ok, int64 code) {
        (bool called, bytes memory ret) = HTS.call(abi.encodeCall(IHederaTokenService.associateToken, (address(this), token)));
        if (!called || ret.length < 32) return (false, 0);
        int256 raw = abi.decode(ret, (int256));
        if (raw > type(int64).max || raw < type(int64).min) return (false, 0);
        code = int64(raw);
        ok = code == HTS_SUCCESS || code == HTS_ALREADY_ASSOCIATED;
    }

    /// @dev Best effort: a token that is not HTS (an Aave aToken) or an environment without the precompile is not an error.
    function _associate(address token) internal {
        if (token == address(0)) return;
        (, int64 code) = _tryAssociate(token);
        emit Associated(token, code);
    }

    function _firstAddress(bytes memory path) private pure returns (address a) {
        assembly {
            a := shr(96, mload(add(path, 0x20)))
        }
    }

    function _lastAddress(bytes memory path) private pure returns (address a) {
        assembly {
            a := and(mload(add(path, mload(path))), 0xffffffffffffffffffffffffffffffffffffffff)
        }
    }

    function _bubble(bytes memory ret) private pure {
        if (ret.length == 0) revert AdapterCallFailed();
        assembly {
            revert(add(ret, 0x20), mload(ret))
        }
    }
}
