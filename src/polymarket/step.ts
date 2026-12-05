// The Polymarket plan step (light module: the planner imports it without loading the CLOB, viem or the LLM layer).
import { z } from "zod";
import { QuoteSchema, type Quote } from "../shared/schemas.js";

export const POLYMARKET_STEP_ACTION = "trade";

/** Params of a Polymarket plan step: the thesis event, the budget the leg may commit, and a short fenced-later thesis summary. */
export const StepParams = z.object({
  question: z.string().min(1).max(400),
  side: z.enum(["yes", "no"]),
  budgetUsd: z.number().nonnegative(),
  thesisText: z.string().max(1_000).default(""),
});

/** The zero quote the planner embeds: the step moves no Hedera funds (the float funds the order), so it accounts for nothing. */
export function zeroQuote(): Quote {
  return QuoteSchema.parse({ venue: "polymarket", action: POLYMARKET_STEP_ACTION, assetIn: "USDC", assetOut: "USDC", amountIn: "0", amountOut: "0", minAmountOut: "0", priceImpactBps: 0, route: ["USDC"], details: { executionKind: "asyncIntent" } });
}
