// planFlash: reserve data + router quotes + premium -> calldata for FlashExecutor, with minOut, target HF and expected profit.
// Reads and simulates only (eth_call / mirror contracts/call); never sends.
import { encodeFunctionData, getAddress, type Address } from "viem";
import { toEvmAddress } from "../lib/rpc.js";
import { EvmAddressSchema, FlashRequestSchema, type FlashPlan, type FlashRequest } from "../shared/schemas.js";
import { flashExecutorAbi } from "./abis.js";
import {
  findReserve,
  readAssetPrices,
  readBonzoMarket,
  readTokenBalance,
  readUserAccountData,
  resolveAccountAddress,
  type BonzoMarket,
  type BonzoReserve,
  type UserAccountData,
} from "./bonzo.js";
import type { FlashDeps } from "./deps.js";
import {
  decimalToWadCeil,
  grossUpForSlippage,
  liquidationProfit,
  maxLiquidatable,
  premiumFloor,
  projectHealthFactor,
  collateralSeized,
  repayAmount,
  swapMinOut,
  toBaseValue,
  wadToDecimal,
  WAD,
  type CollateralDelta,
} from "./math.js";
import { quoteExactIn, quoteExactOut } from "./quote.js";

/** A request that cannot be planned (unknown asset, no route, healthy borrower, unprofitable). Nothing was sent. */
export class FlashPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FlashPlanError";
  }
}

/** FlashRequest plus the liquidation target. (FlashRequestSchema has no borrower field; see "Needs from others".) */
export type FlashPlanRequest = FlashRequest & { borrower?: string };

const DEFAULT_TARGET_HF = 1.1;
const DEFAULT_MAX_LEVERAGE = 3;
const DEFAULT_SLIPPAGE_BPS = 100;
const DEFAULT_MIN_PROFIT = 1n;
const SIMULATION_GAS_CAP = 15_000_000n;

interface Assets {
  first: BonzoReserve;
  second: BonzoReserve;
}

interface Built {
  functionName: "leverageLoop" | "deleverage" | "collateralSwap" | "liquidate";
  struct: Record<string, unknown>;
  flashAmount: bigint;
  minOut: bigint;
  expectedProfit?: bigint;
  hfAfterWad: bigint | undefined | null;
}

interface Ctx {
  deps: FlashDeps;
  request: FlashRequest;
  market: BonzoMarket;
  assets: Assets;
  owner: Address;
  state: UserAccountData;
  slippageBps: number;
  premiumBps: bigint;
  prices: Map<Address, bigint> | undefined;
}

function priceOf(ctx: Ctx, reserve: BonzoReserve): bigint | undefined {
  return ctx.prices?.get(reserve.address);
}

function valueOf(ctx: Ctx, reserve: BonzoReserve, amount: bigint): bigint | undefined {
  const price = priceOf(ctx, reserve);
  return price === undefined ? undefined : toBaseValue(amount, price, reserve.decimals);
}

function accountState(state: UserAccountData) {
  return { collateralBase: state.totalCollateralBase, debtBase: state.totalDebtBase, liquidationThresholdBps: state.liquidationThresholdBps };
}

function requireWadOk(label: string, projected: bigint | undefined | null, minWad: bigint): void {
  if (projected === undefined || projected === null) return;
  if (projected < minWad) {
    throw new FlashPlanError(`${label}: projected health factor ${wadToDecimal(projected)} is below the target ${wadToDecimal(minWad)}`);
  }
}

async function buildLeverage(ctx: Ctx): Promise<Built> {
  const { request, assets } = ctx;
  const debt = assets.first;
  const collateral = assets.second;
  const amount = BigInt(request.amount);
  const quote = await quoteExactIn(ctx.deps, debt.address, collateral.address, amount, whbarOf(ctx.market));
  if (!quote) throw new FlashPlanError(`no SaucerSwap route ${debt.symbol} -> ${collateral.symbol}`);
  const minOut = swapMinOut(quote.amount, ctx.slippageBps);
  const owed = repayAmount(amount, ctx.premiumBps);
  const minHf = decimalToWadCeil(Math.max(request.targetHealthFactor ?? DEFAULT_TARGET_HF, 1));
  const maxLeverageBps = BigInt(Math.round((request.maxLeverage ?? DEFAULT_MAX_LEVERAGE) * 10_000));

  const project = (out: bigint): bigint | undefined | null => {
    const collValue = valueOf(ctx, collateral, out);
    const debtValue = valueOf(ctx, debt, owed);
    if (collValue === undefined || debtValue === undefined) return null;
    return projectHealthFactor(accountState(ctx.state), [{ valueBase: collValue, thresholdBps: collateral.liquidationThresholdBps }], debtValue);
  };
  requireWadOk("leverageLoop", project(minOut), minHf);
  if (!collateral.active || collateral.frozen) throw new FlashPlanError(`${collateral.symbol} reserve is not open for deposits`);
  if (!debt.active || debt.frozen || !debt.borrowingEnabled) throw new FlashPlanError(`${debt.symbol} reserve is not open for borrowing`);

  return {
    functionName: "leverageLoop",
    struct: {
      collateral: collateral.address,
      debt: debt.address,
      amount,
      seed: 0n,
      route: { via: quote.via, minOut },
      minHealthFactor: minHf,
      maxLeverageBps,
    },
    flashAmount: amount,
    minOut,
    hfAfterWad: project(quote.amount),
  };
}

async function buildDeleverage(ctx: Ctx): Promise<Built> {
  const { request, assets, owner } = ctx;
  const debt = assets.first;
  const collateral = assets.second;
  const requested = BigInt(request.amount);
  const userDebt = await readTokenBalance(ctx.deps, debt.variableDebtToken, owner);
  if (userDebt === 0n) throw new FlashPlanError(`no variable ${debt.symbol} debt to repay`);
  const repaid = requested < userDebt ? requested : userDebt;
  const owed = repayAmount(requested, ctx.premiumBps);
  // The flash amount beyond the debt repaid stays in the executor and counts toward the repayment.
  const surplus = requested - repaid;
  const needFromSwap = owed > surplus ? owed - surplus : 1n;

  const needed = await quoteExactOut(ctx.deps, collateral.address, debt.address, needFromSwap, whbarOf(ctx.market));
  if (!needed) throw new FlashPlanError(`no SaucerSwap route ${collateral.symbol} -> ${debt.symbol}`);
  const collateralAmount = grossUpForSlippage(needed.amount, ctx.slippageBps);
  const balance = await readTokenBalance(ctx.deps, collateral.aToken, owner);
  if (collateralAmount > balance) throw new FlashPlanError(`needs ${collateralAmount} ${collateral.symbol} of collateral but the account holds ${balance}`);
  const quote = await quoteExactIn(ctx.deps, collateral.address, debt.address, collateralAmount, whbarOf(ctx.market));
  if (!quote) throw new FlashPlanError(`no SaucerSwap route ${collateral.symbol} -> ${debt.symbol}`);
  if (quote.amount + surplus < owed) throw new FlashPlanError("swap output would not cover the flash repayment");
  const minOut = swapMinOut(quote.amount, ctx.slippageBps, needFromSwap);
  const minHf = decimalToWadCeil(Math.max(request.targetHealthFactor ?? DEFAULT_TARGET_HF, 1));

  const collValue = valueOf(ctx, collateral, collateralAmount);
  const debtValue = valueOf(ctx, debt, repaid);
  const hfAfter =
    collValue === undefined || debtValue === undefined
      ? null
      : projectHealthFactor(accountState(ctx.state), [{ valueBase: -collValue, thresholdBps: collateral.liquidationThresholdBps }], -debtValue);
  requireWadOk("deleverage", hfAfter, minHf);

  return {
    functionName: "deleverage",
    struct: {
      collateral: collateral.address,
      debt: debt.address,
      amount: requested,
      collateralAmount,
      route: { via: quote.via, minOut },
      minHealthFactor: minHf,
    },
    flashAmount: requested,
    minOut,
    hfAfterWad: hfAfter,
  };
}

async function buildCollateralSwap(ctx: Ctx): Promise<Built> {
  const { request, assets, owner } = ctx;
  const oldCollateral = assets.first;
  const newCollateral = assets.second;
  const amount = BigInt(request.amount);
  const owed = repayAmount(amount, ctx.premiumBps);
  const needed = await quoteExactOut(ctx.deps, oldCollateral.address, newCollateral.address, owed, whbarOf(ctx.market));
  if (!needed) throw new FlashPlanError(`no SaucerSwap route ${oldCollateral.symbol} -> ${newCollateral.symbol}`);
  const oldAmount = grossUpForSlippage(needed.amount, ctx.slippageBps);
  const balance = await readTokenBalance(ctx.deps, oldCollateral.aToken, owner);
  if (oldAmount > balance) throw new FlashPlanError(`needs ${oldAmount} ${oldCollateral.symbol} of collateral but the account holds ${balance}`);
  const quote = await quoteExactIn(ctx.deps, oldCollateral.address, newCollateral.address, oldAmount, whbarOf(ctx.market));
  if (!quote || quote.amount < owed) throw new FlashPlanError("swap output would not cover the flash repayment");
  const minOut = swapMinOut(quote.amount, ctx.slippageBps, owed);
  const minHf = decimalToWadCeil(Math.max(request.targetHealthFactor ?? DEFAULT_TARGET_HF, 1));

  // Net collateral change: +amount of new (supplied), -oldAmount of old (withdrawn); the swap output repays the loan.
  const added = valueOf(ctx, newCollateral, amount);
  const removed = valueOf(ctx, oldCollateral, oldAmount);
  const deltas: CollateralDelta[] | undefined =
    added === undefined || removed === undefined
      ? undefined
      : [
          { valueBase: added, thresholdBps: newCollateral.liquidationThresholdBps },
          { valueBase: -removed, thresholdBps: oldCollateral.liquidationThresholdBps },
        ];
  const hfAfter = deltas ? projectHealthFactor(accountState(ctx.state), deltas, 0n) : null;
  requireWadOk("collateralSwap", hfAfter, minHf);

  return {
    functionName: "collateralSwap",
    struct: {
      oldCollateral: oldCollateral.address,
      newCollateral: newCollateral.address,
      amount,
      oldAmount,
      route: { via: quote.via, minOut },
      minHealthFactor: minHf,
    },
    flashAmount: amount,
    minOut,
    hfAfterWad: hfAfter,
  };
}

async function buildLiquidation(ctx: Ctx, borrower: Address): Promise<Built> {
  const { request, assets } = ctx;
  const debt = assets.first;
  const collateral = assets.second;
  const userState = await readUserAccountData(ctx.deps, borrower);
  if (userState.healthFactor >= WAD) throw new FlashPlanError(`borrower is healthy (health factor ${wadToDecimal(userState.healthFactor)})`);
  const userDebt = await readTokenBalance(ctx.deps, debt.variableDebtToken, borrower);
  if (userDebt === 0n) throw new FlashPlanError(`borrower has no variable ${debt.symbol} debt`);
  const requested = BigInt(request.amount);
  const cap = maxLiquidatable(userDebt);
  const debtToCover = requested < cap ? requested : cap;
  if (debtToCover === 0n) throw new FlashPlanError("nothing to liquidate");
  if (!ctx.prices) throw new FlashPlanError("oracle prices unavailable: cannot size the seized collateral");
  const debtPrice = priceOf(ctx, debt);
  const collPrice = priceOf(ctx, collateral);
  if (debtPrice === undefined || collPrice === undefined || collPrice === 0n) throw new FlashPlanError("oracle price missing for the liquidation pair");
  const seized = collateralSeized({
    debtToCover,
    debtPrice,
    collateralPrice: collPrice,
    debtDecimals: debt.decimals,
    collateralDecimals: collateral.decimals,
    liquidationBonusBps: collateral.liquidationBonusBps,
  });
  if (seized === 0n) throw new FlashPlanError("seized collateral rounds to zero");
  const quote = await quoteExactIn(ctx.deps, collateral.address, debt.address, seized, whbarOf(ctx.market));
  if (!quote) throw new FlashPlanError(`no SaucerSwap route ${collateral.symbol} -> ${debt.symbol}`);
  const minOut = swapMinOut(quote.amount, ctx.slippageBps);
  const minProfit = request.minProfit !== undefined ? BigInt(request.minProfit) : DEFAULT_MIN_PROFIT;
  const expectedProfit = liquidationProfit(quote.amount, debtToCover, ctx.premiumBps);
  if (expectedProfit < minProfit) {
    throw new FlashPlanError(`expected profit ${expectedProfit} ${debt.symbol} is below minProfit ${minProfit}`);
  }
  return {
    functionName: "liquidate",
    struct: {
      collateral: collateral.address,
      debt: debt.address,
      user: borrower,
      debtToCover,
      route: { via: quote.via, minOut },
      minProfit,
    },
    flashAmount: debtToCover,
    minOut,
    expectedProfit,
    hfAfterWad: null,
  };
}

function whbarOf(market: BonzoMarket): Address | undefined {
  return market.reserves.find((r) => r.symbol.toUpperCase() === "WHBAR")?.address;
}

export async function resolveOperator(deps: FlashDeps, request: FlashRequest): Promise<Address> {
  if (deps.operatorAddress) return resolveAccountAddress(deps, deps.operatorAddress);
  if (request.account) return resolveAccountAddress(deps, request.account);
  const id = deps.env.HEDERA_TESTNET_OPERATOR_ID;
  if (!id) throw new FlashPlanError("no operator: set HEDERA_TESTNET_OPERATOR_ID, deps.operatorAddress or request.account");
  return resolveAccountAddress(deps, id);
}

/** Computes parameters off-chain (reserve data, router quotes, FLASHLOAN_PREMIUM_TOTAL) and simulates via mirror /contracts/call. */
export async function planFlash(deps: FlashDeps, requestInput: FlashPlanRequest): Promise<FlashPlan> {
  const { borrower: borrowerInput, ...rest } = requestInput;
  const request = FlashRequestSchema.parse(rest);
  if (deps.env.NETWORK !== "testnet") throw new FlashPlanError("flash strategies run on testnet only (Bonzo mainnet is paused)");
  if (!deps.executorAddress) throw new FlashPlanError("FlashExecutor address is not configured (deps.executorAddress)");
  const executor = getAddress(toEvmAddress(deps.executorAddress));
  if (request.assets.length < 2) throw new FlashPlanError("a flash strategy needs two assets");
  if (BigInt(request.amount) === 0n) throw new FlashPlanError("amount must be positive");

  const market = await readBonzoMarket(deps);
  if (market.paused) throw new FlashPlanError("the Bonzo pool is paused");
  const first = findReserve(market, request.assets[0]!);
  const second = findReserve(market, request.assets[1]!);
  if (!first || !second) throw new FlashPlanError(`asset not found among Bonzo reserves: ${request.assets.join(", ")}`);
  if (first.address === second.address) throw new FlashPlanError("the two assets must differ");

  const owner = await resolveOperator(deps, request);
  const state = await readUserAccountData(deps, owner);
  const prices = await readAssetPrices(deps, [first.address, second.address]).catch((err) => {
    deps.logger?.warn("flash: oracle prices unavailable", { err: String(err) });
    return undefined;
  });
  const ctx: Ctx = {
    deps,
    request,
    market,
    assets: { first, second },
    owner,
    state,
    slippageBps: request.slippageBps ?? DEFAULT_SLIPPAGE_BPS,
    premiumBps: market.premiumBps,
    prices,
  };

  let built: Built;
  switch (request.strategy) {
    case "leverageLoop":
      built = await buildLeverage(ctx);
      break;
    case "deleverage":
      built = await buildDeleverage(ctx);
      break;
    case "collateralSwap":
      built = await buildCollateralSwap(ctx);
      break;
    case "liquidation": {
      const target = borrowerInput ? EvmAddressSchema.safeParse(borrowerInput).success ? getAddress(borrowerInput) : await resolveAccountAddress(deps, borrowerInput) : undefined;
      if (!target) throw new FlashPlanError("liquidation needs a borrower");
      built = await buildLiquidation(ctx, target);
      break;
    }
  }

  const calldata = encodeFunctionData({ abi: flashExecutorAbi, functionName: built.functionName, args: [built.struct] });
  const tx = { target: executor, calldata, value: "0" };
  const simulation = await deps.mirror.callContract({ from: owner, to: executor, data: calldata, estimate: true, gas: Number(SIMULATION_GAS_CAP) });

  const plan: FlashPlan = {
    request,
    tx,
    premium: premiumFloor(built.flashAmount, ctx.premiumBps).toString(),
    premiumBps: Number(ctx.premiumBps),
    expectedProfit: built.expectedProfit?.toString(),
    hfBefore: wadToDecimal(state.healthFactor),
    hfAfterExpected: built.hfAfterWad === undefined || built.hfAfterWad === null ? null : wadToDecimal(built.hfAfterWad),
    minOut: built.minOut.toString(),
    simulationOk: simulation.ok,
  };
  if (!simulation.ok) deps.logger?.warn("flash: simulation failed", { error: simulation.error, detail: simulation.detail });
  return plan;
}
