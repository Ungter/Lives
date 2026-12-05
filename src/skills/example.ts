// The PROPOSAL 6.6 example macro: "wrap HBAR -> stake HBARX -> LP HBARX/HBAR". Half of `amount` is wrapped to WHBAR (the pair's HBAR side),
// half is staked with Stader for HBARX, and the HBARX received (quoted minimum) is added as liquidity against the wrapped HBAR.
// Stader is mainnet-only (src/config/networks.ts), so the macro expands on mainnet and is refused on testnet ("unavailable").
import { MacroDefinitionSchema, type MacroDefinition } from "./schema.js";

export const WRAP_STAKE_LP_MACRO: MacroDefinition = MacroDefinitionSchema.parse({
  version: 1,
  name: "wrap HBAR -> stake HBARX -> LP HBARX/HBAR",
  description: "Wrap half of the HBAR, stake the other half for HBARX with Stader, and provide HBARX/HBAR liquidity on SaucerSwap V2.",
  parameters: [
    { name: "amount", type: "amount", description: "HBAR to put to work, in tinybars", min: "100000000" },
    { name: "slippageBps", type: "bps", description: "maximum slippage per step", default: 50, max: 300 },
  ],
  steps: [
    {
      key: "wrap",
      venue: "saucerswap_v2",
      action: "swap",
      assetIn: "HBAR",
      assetOut: "WHBAR",
      amountIn: { $param: "amount", bps: 5000 },
      slippageBps: { $param: "slippageBps" },
      usdShareBps: 5000,
      compensation: { action: "unwind", description: "unwrap the WHBAR back to HBAR" },
    },
    {
      key: "stake",
      venue: "stader",
      action: "stake",
      dependsOn: ["wrap"],
      assetIn: "HBAR",
      assetOut: "HBARX",
      amountIn: { $param: "amount", bps: 5000 },
      usdShareBps: 5000,
      compensation: { action: "unwind", description: "unstake the HBARX (about one day of unbonding)" },
    },
    {
      key: "lp",
      venue: "saucerswap_v2",
      action: "addLiquidity",
      dependsOn: ["stake"],
      assetIn: "HBARX",
      assetOut: "WHBAR",
      amountIn: { $stepOut: "stake" },
      slippageBps: { $param: "slippageBps" },
      usdShareBps: 5000,
      compensation: { action: "unwind", description: "remove the HBARX/HBAR liquidity" },
    },
  ],
});
