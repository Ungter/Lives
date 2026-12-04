// Stader HBARX liquid staking adapter (mainnet only; the testnet deployment is inactive, PROPOSAL 11 [verify] -> false).
// Contracts (hedera-dev/hak-stader-plugin v1.0.1 defaults, verified read-only on 2026-12-04):
//   staking 0.0.1027588  stake() payable, unStake(uint256 hbarx) [needs an HTS allowance of HBARX to the contract], isStakePaused(), isUnstakePaused()
//   undelegation 0.0.1027587  withdraw(uint256 index) after the ~1 day unbonding period
//   HBARX token 0.0.834116, treasury account 0.0.1412503
// The on-chain getExchangeRate() is deprecated (returns 1.0); the real rate is treasury HBAR balance / HBARX supply read from the mirror node.
// Note: docs.stader.gitbook.io lists 0.0.1412503 as the staking contract; the plugin and a live isStakePaused() call confirm 0.0.1027588. [verify] on change.
import { decodeFunctionResult, encodeFunctionData } from "viem";
import { hederaIdToEvmAddress } from "../../lib/rpc.js";
import { mirrorClientFor, type MirrorClient } from "../../lib/mirror.js";
import type { VenueAdapter } from "../../shared/ports.js";
import {
  BuildTxRequestSchema,
  ExitRouteSchema,
  QuoteSchema,
  TxRequestSchema,
  type BuildTxRequest,
  type EvmAddress,
  type ExitRoute,
  type Network,
  type Quote,
  type QuoteRequest,
  type TxRequest,
} from "../../shared/schemas.js";
import { DEFAULT_SLIPPAGE_BPS, QUOTE_TTL_MS, VenueError, VenueUnavailableError, applySlippage, clockOf, createEvmReader, paramBigint } from "../common.js";
import type { EvmReader, VenueDeps } from "../types.js";
import { STADER_MAINNET, staderAbi } from "./abi.js";

export { STADER_MAINNET, staderAbi } from "./abi.js";

const VENUE = "stader" as const;

export const STADER_ACTIONS = ["stake", "unstake", "claim", "quote"] as const;

/** HBAR per HBARX as an exact fraction: treasury tinybars / HBARX supply (both 8 dp). */
export interface StaderRate {
  treasuryTinybar: bigint;
  hbarxSupply: bigint;
}

/** HBARX received for `hbar` tinybars (floor): hbar * supply / treasury. */
export function hbarxForHbar(hbar: bigint, rate: StaderRate): bigint {
  if (rate.treasuryTinybar <= 0n || rate.hbarxSupply <= 0n) throw new VenueError(VENUE, "bad_rate", "treasury or supply is zero");
  return (hbar * rate.hbarxSupply) / rate.treasuryTinybar;
}

/** HBAR received for `hbarx` (floor): hbarx * treasury / supply. */
export function hbarForHbarx(hbarx: bigint, rate: StaderRate): bigint {
  if (rate.treasuryTinybar <= 0n || rate.hbarxSupply <= 0n) throw new VenueError(VENUE, "bad_rate", "treasury or supply is zero");
  return (hbarx * rate.treasuryTinybar) / rate.hbarxSupply;
}

export interface StaderAdapter extends VenueAdapter {
  /** HBAR per HBARX (informational, as a decimal number). */
  exchangeRate(network?: Network): Promise<number>;
  isStakePaused(network?: Network): Promise<boolean>;
}

export function createStaderAdapter(deps: VenueDeps): StaderAdapter {
  const clock = clockOf(deps);
  let mirror: MirrorClient | undefined = deps.mirror;
  let reader: EvmReader | undefined;
  const staking = hederaIdToEvmAddress(STADER_MAINNET.stakingContractId);
  const undelegation = hederaIdToEvmAddress(STADER_MAINNET.undelegationContractId);

  const assertNetwork = (network: Network): void => {
    if (network !== "mainnet") throw new VenueUnavailableError(VENUE, network, "Stader HBARX has no active deployment");
  };

  async function readRate(): Promise<StaderRate> {
    mirror ??= mirrorClientFor(deps.env, "mainnet");
    const [account, token] = await Promise.all([mirror.getAccount(STADER_MAINNET.treasuryAccountId), mirror.getToken(STADER_MAINNET.hbarxTokenId)]);
    return { treasuryTinybar: BigInt(account.balance.balance), hbarxSupply: BigInt(token.total_supply ?? "0") };
  }

  async function paused(fn: "isStakePaused" | "isUnstakePaused"): Promise<boolean> {
    reader ??= createEvmReader("mainnet", deps);
    const raw = await reader(staking, encodeFunctionData({ abi: staderAbi, functionName: fn }));
    return decodeFunctionResult({ abi: staderAbi, functionName: fn, data: raw });
  }

  return {
    id: VENUE,
    networks: ["mainnet"],
    actions: STADER_ACTIONS,
    executionKind: "evm",

    async exchangeRate(network = "mainnet") {
      assertNetwork(network);
      const rate = await readRate();
      return Number(rate.treasuryTinybar) / Number(rate.hbarxSupply);
    },

    async isStakePaused(network = "mainnet") {
      assertNetwork(network);
      return paused("isStakePaused");
    },

    async quote(request: QuoteRequest): Promise<Quote> {
      assertNetwork(request.network);
      const amountIn = BigInt(request.amountIn);
      if (amountIn <= 0n) throw new VenueError(VENUE, "bad_request", "amountIn must be positive");
      const action = request.action === "quote" ? (request.assetIn === "HBAR" ? "stake" : "unstake") : request.action;
      if (action !== "stake" && action !== "unstake") throw new VenueError(VENUE, "unsupported_action", `action ${request.action} cannot be quoted (stake | unstake)`);
      const slippage = request.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
      const rate = await readRate();
      let assetIn: string;
      let assetOut: string;
      let amountOut: bigint;
      if (action === "stake") {
        if (request.assetIn !== "HBAR") throw new VenueError(VENUE, "bad_request", "stake takes HBAR");
        assetIn = "HBAR";
        assetOut = "HBARX";
        amountOut = hbarxForHbar(amountIn, rate);
      } else {
        if (request.assetIn !== "HBARX") throw new VenueError(VENUE, "bad_request", "unstake takes HBARX");
        assetIn = "HBARX";
        assetOut = "HBAR";
        amountOut = hbarForHbarx(amountIn, rate);
      }
      return QuoteSchema.parse({
        venue: VENUE,
        action,
        assetIn,
        assetOut,
        amountIn: amountIn.toString(),
        amountOut: amountOut.toString(),
        minAmountOut: applySlippage(amountOut, slippage).toString(),
        // Protocol mint/redeem at the treasury rate: no pool, so no price impact (the rate can move before the tx, covered by minAmountOut).
        priceImpactBps: 0,
        route: [assetIn, assetOut],
        expiresAt: clock.now() + QUOTE_TTL_MS,
        details: {
          treasuryTinybar: rate.treasuryTinybar.toString(),
          hbarxSupply: rate.hbarxSupply.toString(),
          hbarPerHbarx: Number(rate.treasuryTinybar) / Number(rate.hbarxSupply),
          stakingContract: staking,
          // unStake burns HBARX now but the HBAR is claimable only after the unbonding period (~1 day).
          unbondingSeconds: action === "unstake" ? 86_400 : 0,
          requiresHbarxAllowance: action === "unstake",
          slippageBps: slippage,
        },
      });
    },

    async buildTx(request: BuildTxRequest): Promise<TxRequest> {
      const req = BuildTxRequestSchema.parse(request);
      assertNetwork(req.network);
      switch (req.action) {
        case "stake": {
          const amount = req.quote ? BigInt(req.quote.amountIn) : paramBigint(req.params, "amount");
          if (amount === undefined || amount <= 0n) throw new VenueError(VENUE, "bad_request", "stake needs a quote or params.amount (tinybars)");
          // stake() is payable: msg.value in tinybars.
          return TxRequestSchema.parse({ target: staking, calldata: encodeFunctionData({ abi: staderAbi, functionName: "stake" }), value: amount.toString() });
        }
        case "unstake": {
          const amount = req.quote ? BigInt(req.quote.amountIn) : paramBigint(req.params, "amount");
          if (amount === undefined || amount <= 0n) throw new VenueError(VENUE, "bad_request", "unstake needs a quote or params.amount (HBARX base units)");
          return TxRequestSchema.parse({ target: staking, calldata: encodeFunctionData({ abi: staderAbi, functionName: "unStake", args: [amount] }), value: "0" });
        }
        case "claim": {
          const index = paramBigint(req.params, "index");
          if (index === undefined) throw new VenueError(VENUE, "bad_request", "claim needs params.index (withdrawal index)");
          return TxRequestSchema.parse({ target: undelegation, calldata: encodeFunctionData({ abi: staderAbi, functionName: "withdraw", args: [index] }), value: "0" });
        }
        default:
          throw new VenueError(VENUE, "unsupported_action", `action ${req.action} is not supported`);
      }
    },

    async exitRoute(leg, network): Promise<ExitRoute> {
      assertNetwork(network);
      // The unwind is unStake -> wait ~1 day -> withdraw(index). It is not instant: callers needing an instant exit should route HBARX -> HBAR
      // through SaucerSwap (the planner records both options).
      return ExitRouteSchema.parse({
        venue: VENUE,
        adapter: staking as EvmAddress,
        assets: leg.asset === "HBARX" ? ["HBARX", "HBAR"] : [leg.asset],
        maxSlippageBps: DEFAULT_SLIPPAGE_BPS,
      });
    },
  };
}
