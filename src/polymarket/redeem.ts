// Redemption after UMA resolution (POLY_REDEEM): which outcome won, and the Polygon call that turns winning tokens back into pUSD.
// The call is encoded here (pure) and handed to a RedeemPort; the Session Key cannot withdraw, and the token holder is the owner's Deposit
// Wallet, so the default runtime has no port and a live redemption parks until the owner (or a relayer) sends it [verify].
import { encodeFunctionData, parseAbi } from "viem";
import type { PolyOutcome, PolyPositionRow } from "./types.js";

/** From `@polymarket/clob-client-v2` config for Polygon (chain 137), CLOB V2. [verify] after any exchange migration. */
export const POLYGON_CONTRACTS = {
  conditionalTokens: "0x4D97DCd97eC945f40cF65F87097ACe5EA0476045",
  negRiskAdapter: "0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296",
  collateral: "0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB",
} as const;

const ctfAbi = parseAbi(["function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets)"]);
const negRiskAbi = parseAbi(["function redeemPositions(bytes32 conditionId, uint256[] amounts)"]);

export interface RedeemCall {
  target: string;
  calldata: `0x${string}`;
  description: string;
}

/** Index sets: 1 = outcome 0 (Yes), 2 = outcome 1 (No). Binary markets redeem both; losing tokens simply pay 0. */
export function buildRedeemCall(position: Pick<PolyPositionRow, "conditionId" | "negRisk" | "outcome" | "shares">): RedeemCall {
  const conditionId = position.conditionId as `0x${string}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(conditionId)) throw new Error("invalid condition id");
  if (position.negRisk) {
    // The adapter takes amounts per outcome (6 dp): [yes, no].
    const amount = BigInt(Math.floor(position.shares * 1e6));
    const amounts = position.outcome === "yes" ? [amount, 0n] : [0n, amount];
    return { target: POLYGON_CONTRACTS.negRiskAdapter, calldata: encodeFunctionData({ abi: negRiskAbi, functionName: "redeemPositions", args: [conditionId, amounts] }), description: `NegRiskAdapter.redeemPositions(${conditionId})` };
  }
  const zero = `0x${"0".repeat(64)}` as `0x${string}`;
  return {
    target: POLYGON_CONTRACTS.conditionalTokens,
    calldata: encodeFunctionData({ abi: ctfAbi, functionName: "redeemPositions", args: [POLYGON_CONTRACTS.collateral, zero, conditionId, [1n, 2n]] }),
    description: `ConditionalTokens.redeemPositions(${conditionId})`,
  };
}

/** Sends a redemption from the wallet that holds the tokens. Absent in the default runtime. */
export interface RedeemPort {
  redeem(call: RedeemCall): Promise<{ txHash: string }>;
}

export interface Resolution {
  resolved: boolean;
  /** Winning outcome when resolved with a clear winner. */
  winner?: PolyOutcome;
  detail: string;
}

/** Reads Gamma's raw market: resolved = closed, UMA status "resolved", and outcomePrices at (1,0) or (0,1). Anything else is "not resolved yet". */
export function readResolution(raw: Record<string, unknown> | undefined): Resolution {
  if (!raw) return { resolved: false, detail: "market not found" };
  const closed = raw.closed === true;
  const uma = typeof raw.umaResolutionStatus === "string" ? raw.umaResolutionStatus.toLowerCase() : undefined;
  if (!closed) return { resolved: false, detail: "market is still open" };
  if (uma !== undefined && uma !== "resolved") return { resolved: false, detail: `UMA status ${uma}` };
  let prices: unknown = raw.outcomePrices;
  if (typeof prices === "string") {
    try {
      prices = JSON.parse(prices);
    } catch {
      prices = undefined;
    }
  }
  let outcomes: unknown = raw.outcomes;
  if (typeof outcomes === "string") {
    try {
      outcomes = JSON.parse(outcomes);
    } catch {
      outcomes = undefined;
    }
  }
  if (!Array.isArray(prices) || !Array.isArray(outcomes) || prices.length !== 2 || outcomes.length !== 2) return { resolved: false, detail: "no final prices" };
  const p = prices.map(Number);
  const names = outcomes.map((o) => String(o).toLowerCase());
  const idx = p[0] === 1 && p[1] === 0 ? 0 : p[1] === 1 && p[0] === 0 ? 1 : -1;
  if (idx < 0) return { resolved: false, detail: "outcome prices are not final (1/0)" };
  const winner = names[idx] === "yes" ? "yes" : names[idx] === "no" ? "no" : undefined;
  return winner ? { resolved: true, winner, detail: "resolved" } : { resolved: false, detail: "unrecognized outcome names" };
}
