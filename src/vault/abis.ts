// ABIs of the TakeVault (PROPOSAL 6.7) and its adapters, written to match contracts/src (src/vault/vault.test.ts compares the function
// selectors with the forge artifacts when contracts/out exists).
import { parseAbi } from "viem";

/** `ExitRoute { adapter, path, maxSlippageBps }` is shared by openTake and the route reader. */
const EXIT_ROUTE = "struct ExitRoute { address adapter; bytes path; uint16 maxSlippageBps; }";

/** `DeleverageRoute` (S7): the flash deleverage committed for one take. */
const DELEVERAGE_ROUTE =
  "struct DeleverageRoute { address debtAsset; address collateralAsset; uint256 maxRepay; uint256 targetHealthFactor; uint16 maxSlippageBps; address via; }";

export const takeVaultAbi = parseAbi([
  EXIT_ROUTE,
  DELEVERAGE_ROUTE,
  // owner
  "function owner() view returns (address)",
  "function pendingOwner() view returns (address)",
  "function operator() view returns (address)",
  "function paused() view returns (bool)",
  "function setOperator(address newOperator)",
  "function revokeOperator()",
  "function setLimits(address token, uint256 perTx, uint256 perDay)",
  "function setAdapter(address adapter, bool allowed)",
  "function approveRuleTemplate(bytes32 codehash, bool allowed)",
  "function setFeed(address token, address feed, uint32 maxStaleness)",
  "function setPaused(bool value)",
  "function withdraw(address token, uint256 amount)",
  "function approveBorrowDelegation(address debtToken, address adapter, uint256 amount)",
  "function transferOwnership(address newOwner)",
  "function acceptOwnership()",
  // operator
  "function openTake(bytes32 takeId, ExitRoute[] exits)",
  "function execute(bytes32 takeId, address adapter, bytes data) returns (bytes)",
  "function registerRule(bytes32 takeId, address module)",
  "function associate(address token)",
  // owner, operator or the take's rule module
  "function exit(bytes32 takeId, uint8 reason)",
  // S7 flash deleverage: owner approves the executor and the deleverage-capable rule template, the operator commits the route once per take,
  // the owner, the operator or the take's approved HealthFactorBelow module triggers it
  "function setFlashExecutor(address executor)",
  "function approveDeleverageTemplate(bytes32 codehash, bool allowed)",
  "function setDeleverageRoute(bytes32 takeId, DeleverageRoute route)",
  "function deleverage(bytes32 takeId, uint8 reason)",
  // self-call only (the vault wraps it in try/catch); listed so a demo or a debugger can replay it with `from: vault`
  "function runDeleverage(bytes32 takeId) returns (uint256 repay, uint256 sold, uint256 minOut)",
  "function flashExecutor() view returns (address)",
  "function deleverageTemplateApproved(bytes32 codehash) view returns (bool)",
  "function deleverageOf(bytes32 takeId) view returns (bool set, DeleverageRoute route)",
  "function previewDeleverage(bytes32 takeId) view returns (uint256 repay, uint256 sold, uint256 minOut)",
  "event FlashExecutorSet(address indexed executor)",
  "event DeleverageTemplateSet(bytes32 indexed codehash, bool allowed)",
  "event DeleverageRouteSet(bytes32 indexed takeId, address debtAsset, address collateralAsset, uint256 maxRepay, uint256 targetHealthFactor, uint16 maxSlippageBps, address via)",
  "event Deleveraged(bytes32 indexed takeId, uint8 reason, address indexed caller, uint256 repaid, uint256 collateralSold, uint256 minOut)",
  "event DeleverageFailed(bytes32 indexed takeId, bytes4 reason)",
  "error FlashExecutorMismatch(address executor, address executorVault)",
  "error NoFlashExecutor()",
  "error NoDeleverageRoute(bytes32 takeId)",
  "error DeleverageRouteExists(bytes32 takeId)",
  "error BadDeleverageRoute()",
  "error DeleverageTemplateNotApproved(bytes32 codehash)",
  "error NotHealthTrigger(uint8 reason)",
  "error NothingToRepay()",
  "error SaleBelowRepayment(uint256 minOut, uint256 owed)",
  "error NotEnoughGas(uint256 remaining)",
  // views
  "function adapterAllowed(address adapter) view returns (bool)",
  "function ruleTemplateApproved(bytes32 codehash) view returns (bool)",
  "function held(bytes32 takeId, address token) view returns (uint256)",
  "function limitsOf(address token) view returns (uint256 perTx, uint256 perDay)",
  "function spentToday(address token) view returns (uint256)",
  "function feedOf(address token) view returns (address source, uint32 maxStaleness, uint8 feedDecimals, uint8 tokenDecimals)",
  "function trackedTokens() view returns (address[])",
  "function takeInfo(bytes32 takeId) view returns (uint8 status, address rule, uint64 openedAt, uint256 entryValue, bool entryComplete, uint8 doneMask, uint256 routes)",
  "function routeOf(bytes32 takeId, uint256 index) view returns (address adapter, bytes path, uint16 maxSlippageBps)",
  "function navValue() view returns (uint256 value, bool complete)",
  "function previewMinOut(address tokenIn, address tokenOut, uint256 amountIn, uint16 slippageBps) view returns (uint256)",
  // events
  "event OperatorSet(address indexed operator)",
  "event OperatorRevoked(address indexed operator)",
  "event OwnershipTransferStarted(address indexed owner, address indexed pendingOwner)",
  "event OwnershipTransferred(address indexed previousOwner, address indexed newOwner)",
  "event LimitsSet(address indexed token, uint256 perTx, uint256 perDay)",
  "event AdapterSet(address indexed adapter, bool allowed)",
  "event RuleTemplateSet(bytes32 indexed codehash, bool allowed)",
  "event FeedSet(address indexed token, address indexed source, uint32 maxStaleness, uint8 feedDecimals, uint8 tokenDecimals)",
  "event PausedSet(bool paused)",
  "event Withdrawn(address indexed token, address indexed to, uint256 amount)",
  "event Received(address indexed from, uint256 tinybars)",
  "event Associated(address indexed token, int64 responseCode)",
  "event TakeOpened(bytes32 indexed takeId, uint256 entryValue, bool entryComplete, uint256 routes)",
  "event Executed(bytes32 indexed takeId, address indexed adapter, address tokenIn, uint256 amountIn, uint256 spent, address tokenOut, uint256 received)",
  "event RuleRegistered(bytes32 indexed takeId, address indexed module)",
  "event TakeExited(bytes32 indexed takeId, uint8 reason, address indexed caller, bool complete)",
  "event ExitRouteDone(bytes32 indexed takeId, uint256 indexed index, address tokenIn, uint256 amountIn, address tokenOut, uint256 received)",
  "event ExitRouteFailed(bytes32 indexed takeId, uint256 indexed index, bytes4 reason)",
  // errors (for decodeErrorResult on reverts)
  "error NotOwner()",
  "error NotOperator()",
  "error NotAuthorized()",
  "error NotSelf()",
  "error Reentrant()",
  "error PausedError()",
  "error ZeroAddress()",
  "error ZeroAmount()",
  "error ZeroTakeId()",
  "error ZeroHash()",
  "error NotAContract(address account)",
  "error LimitsInverted(uint256 perTx, uint256 perDay)",
  "error LimitNotSet(address token)",
  "error PerTxLimit(address token, uint256 amount, uint256 perTx)",
  "error PerDayLimit(address token, uint256 spentToday, uint256 perDay)",
  "error AdapterNotAllowed(address adapter)",
  "error BadAdapterData()",
  "error AdapterCallFailed()",
  "error OverSpent(uint256 spent, uint256 amountIn)",
  "error NoOutput(address token)",
  "error TakeExists(bytes32 takeId)",
  "error TakeNotOpen(bytes32 takeId)",
  "error TooManyRoutes(uint256 count)",
  "error BadRoute(uint256 index)",
  "error RuleAlreadyRegistered(bytes32 takeId)",
  "error RuleTemplateNotApproved(bytes32 codehash)",
  "error RuleTakeMismatch(bytes32 expected, bytes32 actual)",
  "error RuleNotTriggered()",
  "error TooManyFeeds()",
  "error BadFeed(address token)",
  "error PriceUnavailable(address token)",
  "error ZeroMinOut()",
  "error ExitBelowMin(uint256 received, uint256 minOut)",
  "error NativeTransferFailed()",
  "error AssociationFailed(address token, int64 responseCode)",
]);

/** The exit entry every adapter implements (IVaultAdapter). */
export const adapterExitAbi = parseAbi([
  "function exit(address tokenIn, uint256 amountIn, address tokenOut, uint256 minOut, bytes path) returns (address tokenOutReturned, uint256 amountOut)",
]);

export const saucerSwapV1AdapterAbi = parseAbi([
  "function swapExactIn(address tokenIn, uint256 amountIn, address tokenOut, uint256 minOut, bytes path, uint256 deadline) payable returns (address, uint256)",
  "function exit(address tokenIn, uint256 amountIn, address tokenOut, uint256 minOut, bytes path) returns (address, uint256)",
  "function ROUTER() view returns (address)",
  "function WHBAR() view returns (address)",
]);

export const saucerSwapV2AdapterAbi = parseAbi([
  "function swapExactIn(address tokenIn, uint256 amountIn, address tokenOut, uint256 minOut, bytes path, uint256 deadline) returns (address, uint256)",
  "function exit(address tokenIn, uint256 amountIn, address tokenOut, uint256 minOut, bytes path) returns (address, uint256)",
  "function ROUTER() view returns (address)",
]);

export const staderAdapterAbi = parseAbi([
  "function stake(address tokenIn, uint256 amountIn, address tokenOut, uint256 minOut) payable returns (address, uint256)",
  "function unstake(address tokenIn, uint256 amountIn, address tokenOut) returns (address, uint256)",
  "function claim(address tokenIn, uint256 amountIn, address tokenOut, uint256 index) returns (address, uint256)",
  "function exit(address tokenIn, uint256 amountIn, address tokenOut, uint256 minOut, bytes path) pure returns (address, uint256)",
]);

export const bonzoAdapterAbi = parseAbi([
  "function deposit(address asset, uint256 amount, address aToken) returns (address, uint256)",
  "function withdraw(address aToken, uint256 amount, address asset, uint256 minOut) returns (address, uint256)",
  "function repay(address asset, uint256 amount, address tokenOut) returns (address, uint256)",
  "function borrow(address tokenIn, uint256 amountIn, address asset, uint256 amount) returns (address, uint256)",
  "function exit(address tokenIn, uint256 amountIn, address tokenOut, uint256 minOut, bytes path) returns (address, uint256)",
]);

/** Aave v2 pool functions the Bonzo translation and the reserve lookup read. */
export const bonzoPoolAbi = parseAbi([
  "function getReserveData(address asset) view returns ((uint256 configuration,uint128 liquidityIndex,uint128 variableBorrowIndex,uint128 currentLiquidityRate,uint128 currentVariableBorrowRate,uint128 currentStableBorrowRate,uint40 lastUpdateTimestamp,address aTokenAddress,address stableDebtTokenAddress,address variableDebtTokenAddress,address interestRateStrategyAddress,uint8 id))",
]);

/** Debt-token credit delegation: the owner calls it through `approveBorrowDelegation`. */
export const debtTokenAbi = parseAbi(["function approveDelegation(address delegatee, uint256 amount)"]);

export const aggregatorAbi = parseAbi([
  "function decimals() view returns (uint8)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);
