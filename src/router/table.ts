// Tool catalogue behind the phase router (PROPOSAL 6.6 "Tool router"). One row per tool name the agent may ever see.
// `networks` is derived from the capability matrix (src/config/networks.ts), never written by hand, so a venue that is
// unavailable on a network drops all of its tools there.
import { venueAvailable } from "../config/networks.js";
import type { Network, ToolDescriptor, ToolPhase, VenueId } from "../shared/schemas.js";

export const ALL_NETWORKS: readonly Network[] = ["testnet", "mainnet"];
export const ALL_PHASES: readonly ToolPhase[] = ["intake", "plan", "execute", "monitor", "factory"];

interface ToolSpec {
  name: string;
  description: string;
  phases: readonly ToolPhase[];
  readOnly: boolean;
  /** Venue whose availability gates the tool; omitted for venue-agnostic tools. */
  venue?: VenueId;
}

const READ = true;
const WRITE = false;

/** Names of HAK v4 core tools we expose (verified against the installed plugin constants in router.test.ts). */
export const CORE_TOOL_NAMES = {
  hbarBalance: "get_hbar_balance_query_tool",
  tokenBalances: "get_account_token_balances_query_tool",
  exchangeRate: "get_exchange_rate_tool",
  transactionRecord: "get_transaction_record_query_tool",
  topicMessages: "get_topic_messages_query_tool",
  contractInfo: "get_contract_info_query_tool",
  transferHbar: "transfer_hbar_tool",
  transferToken: "transfer_fungible_token_tool",
  associateToken: "associate_token_tool",
  submitTopicMessage: "submit_topic_message_tool",
} as const;

/** Names of our custom tools (src/tools). */
export const TOOL_NAMES = {
  catalogSearch: "catalog_search_tool",
  getQuote: "get_quote_tool",
  getPrice: "get_price_tool",
  getLiquidity: "get_liquidity_tool",
  simulateTx: "simulate_tx_tool",
  saucerswapSwap: "saucerswap_swap_tool",
  saucerswapAddLiquidity: "saucerswap_add_liquidity_tool",
  saucerswapRemoveLiquidity: "saucerswap_remove_liquidity_tool",
  staderStake: "stader_stake_tool",
  staderUnstake: "stader_unstake_tool",
  sodaxSwapIntent: "sodax_swap_intent_tool",
  sodaxBridgeIntent: "sodax_bridge_intent_tool",
  bonzoSupply: "bonzo_supply_tool",
  bonzoWithdraw: "bonzo_withdraw_tool",
  bonzoBorrow: "bonzo_borrow_tool",
  bonzoRepay: "bonzo_repay_tool",
  flashStrategy: "flash_strategy_tool",
  vaultTrim: "vault_trim_tool",
  vaultExit: "vault_exit_tool",
  factoryGenerateRule: "factory_generate_rule_tool",
  factoryVerifyRule: "factory_verify_rule_tool",
  factoryDeployRule: "factory_deploy_rule_tool",
  listMacros: "list_macros_tool",
  runMacro: "run_macro_tool",
  layerzeroBridge: "layerzero_bridge_tool",
  ccipBridge: "ccip_bridge_tool",
  axelarBridge: "axelar_bridge_tool",
  bridgeStatus: "bridge_status_tool",
  polymarketSearch: "polymarket_search_tool",
  polymarketOrders: "polymarket_orders_tool",
  polymarketTrade: "polymarket_trade_tool",
  polymarketMoveOrder: "polymarket_move_order_tool",
  polymarketCancelOrder: "polymarket_cancel_order_tool",
} as const;

const C = CORE_TOOL_NAMES;
const T = TOOL_NAMES;

const SPECS: readonly ToolSpec[] = [
  // intake: catalog search, quotes
  { name: T.catalogSearch, description: "Search the fixed asset catalog by keyword.", phases: ["intake"], readOnly: READ },
  { name: T.getQuote, description: "Quote a swap, stake or lending action on a venue.", phases: ["intake", "plan", "monitor"], readOnly: READ },
  { name: T.getPrice, description: "Latest oracle price for a pair such as HBAR/USD.", phases: ["intake", "plan", "monitor"], readOnly: READ },
  { name: C.exchangeRate, description: "HBAR/USD exchange rate from the network.", phases: ["intake", "plan", "monitor"], readOnly: READ },
  // plan: quotes, liquidity, simulation
  { name: T.getLiquidity, description: "Price impact of a swap at several sizes (liquidity depth).", phases: ["plan", "monitor"], readOnly: READ },
  { name: T.simulateTx, description: "Simulate a venue action through the mirror node without sending it.", phases: ["plan"], readOnly: READ },
  { name: C.hbarBalance, description: "HBAR balance of an account.", phases: ["plan", "execute", "monitor"], readOnly: READ },
  { name: C.tokenBalances, description: "HTS token balances of an account.", phases: ["plan", "execute", "monitor"], readOnly: READ },
  // monitor / execute read-only helpers
  { name: C.transactionRecord, description: "Record of a past transaction.", phases: ["execute", "monitor"], readOnly: READ },
  { name: C.topicMessages, description: "Messages of an HCS topic.", phases: ["monitor"], readOnly: READ },
  { name: C.contractInfo, description: "Contract info from the mirror node.", phases: ["plan", "monitor"], readOnly: READ },
  // execute: venue and vault tools
  { name: T.saucerswapSwap, description: "Swap tokens on SaucerSwap V1 or V2.", phases: ["execute"], readOnly: WRITE, venue: "saucerswap_v2" },
  { name: T.saucerswapAddLiquidity, description: "Add liquidity on SaucerSwap.", phases: ["execute"], readOnly: WRITE, venue: "saucerswap_v2" },
  { name: T.saucerswapRemoveLiquidity, description: "Remove liquidity on SaucerSwap (exit).", phases: ["execute", "monitor"], readOnly: WRITE, venue: "saucerswap_v2" },
  { name: T.staderStake, description: "Stake HBAR for HBARX with Stader.", phases: ["execute"], readOnly: WRITE, venue: "stader" },
  { name: T.staderUnstake, description: "Unstake HBARX with Stader (exit).", phases: ["execute", "monitor"], readOnly: WRITE, venue: "stader" },
  { name: T.sodaxSwapIntent, description: "Submit a SODAX swap intent and track it to settlement.", phases: ["execute"], readOnly: WRITE, venue: "sodax" },
  { name: T.sodaxBridgeIntent, description: "Submit a SODAX bridge intent and track it to settlement.", phases: ["execute"], readOnly: WRITE, venue: "sodax" },
  { name: T.bonzoSupply, description: "Supply an asset to Bonzo Lend.", phases: ["execute"], readOnly: WRITE, venue: "bonzo" },
  { name: T.bonzoWithdraw, description: "Withdraw an asset from Bonzo Lend (exit).", phases: ["execute", "monitor"], readOnly: WRITE, venue: "bonzo" },
  { name: T.bonzoBorrow, description: "Borrow an asset from Bonzo Lend.", phases: ["execute"], readOnly: WRITE, venue: "bonzo" },
  { name: T.bonzoRepay, description: "Repay a Bonzo Lend debt (exit).", phases: ["execute", "monitor"], readOnly: WRITE, venue: "bonzo" },
  { name: T.flashStrategy, description: "Plan and run a flash-loan strategy on Bonzo (testnet).", phases: ["execute"], readOnly: WRITE, venue: "bonzo" },
  { name: C.transferHbar, description: "Transfer HBAR.", phases: ["execute"], readOnly: WRITE },
  { name: C.transferToken, description: "Transfer a fungible HTS token.", phases: ["execute"], readOnly: WRITE },
  { name: C.associateToken, description: "Associate an HTS token with an account.", phases: ["execute"], readOnly: WRITE },
  { name: C.submitTopicMessage, description: "Submit an HCS message.", phases: ["execute"], readOnly: WRITE },
  // monitor: trim / exit
  { name: T.vaultTrim, description: "Trim every open leg of a take by a percentage.", phases: ["monitor"], readOnly: WRITE, venue: "vault" },
  { name: T.vaultExit, description: "Exit a take through its committed exit routes.", phases: ["execute", "monitor"], readOnly: WRITE, venue: "vault" },
  // macro skills (N9): listing is read-only; running goes through the executor, which gates every expanded step with the policy engine
  { name: T.listMacros, description: "List the user's saved macro skills and their parameters.", phases: ["plan"], readOnly: READ },
  { name: T.runMacro, description: "Run a saved macro skill; every step still passes the policy engine.", phases: ["execute"], readOnly: WRITE },
  // additional bridges (N10): explicit bridge requests only; tracking is read-only and works after the send
  { name: T.layerzeroBridge, description: "Bridge a token out of Hedera with LayerZero (OFT) to an address we own on the destination chain.", phases: ["execute"], readOnly: WRITE, venue: "layerzero" },
  { name: T.ccipBridge, description: "Bridge a token out of Hedera with Chainlink CCIP to an address we own on the destination chain.", phases: ["execute"], readOnly: WRITE, venue: "ccip" },
  { name: T.axelarBridge, description: "Bridge a token out of Hedera with Axelar ITS to an address we own on the destination chain.", phases: ["execute"], readOnly: WRITE, venue: "axelar" },
  { name: T.bridgeStatus, description: "Status of a LayerZero, CCIP or Axelar bridge message by transaction hash or message ID.", phases: ["plan", "execute", "monitor"], readOnly: READ },
  // Polymarket (N12, mainnet): market search is read-only; the plan step runs the policy-gated trade module; order moves and cancels are monitor-phase
  { name: T.polymarketSearch, description: "Search Polymarket for markets matching an event (liquidity, spread and resolution filters applied; no prices).", phases: ["plan", "monitor"], readOnly: READ, venue: "polymarket" },
  { name: T.polymarketOrders, description: "Open Polymarket orders and positions of a take.", phases: ["monitor"], readOnly: READ, venue: "polymarket" },
  { name: T.polymarketTrade, description: "Forecast an event market independently and place a limit order only where the edge beats the price.", phases: ["execute"], readOnly: WRITE, venue: "polymarket" },
  { name: T.polymarketMoveOrder, description: "Move a resting Polymarket limit order to a new price (cancel and replace).", phases: ["monitor"], readOnly: WRITE, venue: "polymarket" },
  { name: T.polymarketCancelOrder, description: "Cancel a resting Polymarket limit order (risk-reducing).", phases: ["monitor"], readOnly: WRITE, venue: "polymarket" },
  // factory
  { name: T.factoryGenerateRule, description: "Generate a rule module from a kill condition.", phases: ["factory"], readOnly: WRITE },
  { name: T.factoryVerifyRule, description: "Run Halmos and static analysis on a generated rule module.", phases: ["factory"], readOnly: READ },
  { name: T.factoryDeployRule, description: "Deploy a verified rule module (needs owner approval of the code hash).", phases: ["factory"], readOnly: WRITE },
];

function networksFor(venue: VenueId | undefined): Network[] {
  return ALL_NETWORKS.filter((n) => (venue === undefined ? true : venueAvailable(n, venue)));
}

/** Every known tool with its phases and the networks where it exists. */
export const TOOL_TABLE: readonly ToolDescriptor[] = Object.freeze(
  SPECS.map((s) =>
    Object.freeze({
      name: s.name,
      description: s.description,
      phases: [...s.phases],
      networks: networksFor(s.venue),
      readOnly: s.readOnly,
    }),
  ),
);

const BY_NAME = new Map(TOOL_TABLE.map((t) => [t.name, t]));
const VENUE_BY_NAME = new Map(SPECS.map((s) => [s.name, s.venue]));

export function getToolDescriptor(name: string): ToolDescriptor | undefined {
  return BY_NAME.get(name);
}

/** Venue whose availability gates a tool, if any. */
export function venueOfTool(name: string): VenueId | undefined {
  return VENUE_BY_NAME.get(name);
}

/** HAK query tools we did not list explicitly are still read-only (suffix convention of the installed plugins). */
export function looksReadOnly(name: string): boolean {
  return /_query_tool$/.test(name) || /^get_[a-z_]+_tool$/.test(name);
}
