import { describe, expect, it } from "vitest";
import * as plugins from "@hashgraph/hedera-agent-kit/plugins";
import { venueAvailable } from "../config/networks.js";
import { ToolDescriptorSchema, type Network, type ToolPhase } from "../shared/schemas.js";
import {
  ALL_NETWORKS,
  ALL_PHASES,
  CORE_TOOL_NAMES,
  TOOL_NAMES as T,
  TOOL_TABLE,
  checkToolAccess,
  phasesForTool,
  toolNameForStep,
  toolNamesForPhase,
  toolsForPhase,
} from "./index.js";

const C = CORE_TOOL_NAMES;

const intake = [T.catalogSearch, T.getQuote, T.getPrice, C.exchangeRate];
const plan = [T.getQuote, T.getPrice, C.exchangeRate, T.getLiquidity, T.simulateTx, C.hbarBalance, C.tokenBalances, C.contractInfo, T.listMacros, T.bridgeStatus];
const executeCommon = [
  C.hbarBalance, C.tokenBalances, C.transactionRecord, T.saucerswapSwap, T.saucerswapAddLiquidity, T.saucerswapRemoveLiquidity,
  C.transferHbar, C.transferToken, C.associateToken, C.submitTopicMessage, T.vaultExit, T.runMacro,
  // additional bridges (N10) exist on both networks: LayerZero, CCIP and Axelar are deployed on Hedera mainnet and testnet
  T.layerzeroBridge, T.ccipBridge, T.axelarBridge, T.bridgeStatus,
];
const bonzoTools = [T.bonzoSupply, T.bonzoWithdraw, T.bonzoBorrow, T.bonzoRepay, T.flashStrategy];
const mainnetTools = [T.staderStake, T.staderUnstake, T.sodaxSwapIntent, T.sodaxBridgeIntent];
const monitorCommon = [
  T.getQuote, T.getPrice, C.exchangeRate, T.getLiquidity, C.hbarBalance, C.tokenBalances, C.transactionRecord, C.topicMessages,
  C.contractInfo, T.saucerswapRemoveLiquidity, T.vaultTrim, T.vaultExit, T.bridgeStatus,
];
const factory = [T.factoryGenerateRule, T.factoryVerifyRule, T.factoryDeployRule];
// Polymarket (N12) is mainnet only: search while planning and monitoring, the trade step at execution, order moves and cancels while monitoring.
const polyPlan = [T.polymarketSearch];
const polyExecute = [T.polymarketTrade];
const polyMonitor = [T.polymarketSearch, T.polymarketOrders, T.polymarketMoveOrder, T.polymarketCancelOrder];

const EXPECTED: Record<ToolPhase, Record<Network, string[]>> = {
  intake: { testnet: intake, mainnet: intake },
  plan: { testnet: plan, mainnet: [...plan, ...polyPlan] },
  execute: { testnet: [...executeCommon, ...bonzoTools], mainnet: [...executeCommon, ...mainnetTools, ...polyExecute] },
  monitor: {
    testnet: [...monitorCommon, T.bonzoWithdraw, T.bonzoRepay],
    mainnet: [...monitorCommon, T.staderUnstake, ...polyMonitor],
  },
  factory: { testnet: factory, mainnet: factory },
};

describe("toolsForPhase: phase x network table", () => {
  for (const phase of ALL_PHASES) {
    for (const network of ALL_NETWORKS) {
      it(`${phase} on ${network}`, () => {
        const names = toolsForPhase(phase, network).map((t) => t.name).sort();
        expect(names).toEqual([...EXPECTED[phase][network]].sort());
      });
    }
  }

  it("covers every phase and network (10 cells)", () => {
    expect(Object.keys(EXPECTED).sort()).toEqual([...ALL_PHASES].sort());
    for (const phase of ALL_PHASES) expect(Object.keys(EXPECTED[phase]).sort()).toEqual([...ALL_NETWORKS].sort());
  });

  it("returns valid descriptors that are available on the requested network", () => {
    for (const phase of ALL_PHASES) {
      for (const network of ALL_NETWORKS) {
        for (const tool of toolsForPhase(phase, network)) {
          expect(ToolDescriptorSchema.safeParse(tool).success).toBe(true);
          expect(tool.networks).toContain(network);
          expect(tool.phases).toContain(phase);
        }
      }
    }
  });

  it("only exposes read-only tools in intake and plan", () => {
    for (const phase of ["intake", "plan"] as const) {
      for (const network of ALL_NETWORKS) {
        expect(toolsForPhase(phase, network).every((t) => t.readOnly)).toBe(true);
      }
    }
  });

  it("factory phase exposes factory tools only", () => {
    for (const network of ALL_NETWORKS) {
      expect(toolNamesForPhase("factory", network).every((n) => n.startsWith("factory_"))).toBe(true);
    }
    for (const phase of ["intake", "plan", "execute", "monitor"] as const) {
      expect(toolNamesForPhase(phase, "testnet").some((n) => n.startsWith("factory_"))).toBe(false);
    }
  });

  it("monitor exposes no entry (borrow/stake/swap/supply) tools", () => {
    const entry = [T.saucerswapSwap, T.saucerswapAddLiquidity, T.staderStake, T.bonzoSupply, T.bonzoBorrow, T.sodaxSwapIntent, T.flashStrategy];
    for (const network of ALL_NETWORKS) {
      const names = toolNamesForPhase("monitor", network);
      for (const n of entry) expect(names).not.toContain(n);
    }
  });

  it("network filter follows the capability matrix exactly", () => {
    const gated: [string, "stader" | "sodax" | "bonzo"][] = [
      [T.staderStake, "stader"],
      [T.sodaxSwapIntent, "sodax"],
      [T.bonzoSupply, "bonzo"],
      [T.flashStrategy, "bonzo"],
    ];
    for (const [name, venue] of gated) {
      for (const network of ALL_NETWORKS) {
        expect(toolNamesForPhase("execute", network).includes(name)).toBe(venueAvailable(network, venue));
      }
    }
  });

  it("is a pure function: mutating a result does not change the table", () => {
    const first = toolsForPhase("intake", "testnet");
    first[0]!.phases.push("factory");
    first.pop();
    expect(toolsForPhase("intake", "testnet")).toHaveLength(intake.length);
  });

  it("rejects an invalid phase or network", () => {
    expect(() => toolsForPhase("nope" as ToolPhase, "testnet")).toThrow();
    expect(() => toolsForPhase("intake", "devnet" as Network)).toThrow();
  });
});

describe("table integrity", () => {
  it("has unique names and non-empty phases", () => {
    const names = TOOL_TABLE.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(TOOL_TABLE.every((t) => t.phases.length > 0)).toBe(true);
  });

  it("core tool names exist in the installed HAK plugins", () => {
    const known = new Set<string>();
    for (const [key, value] of Object.entries(plugins)) {
      if (/ToolNames$/.test(key) && typeof value === "object" && value) for (const v of Object.values(value)) known.add(String(v));
    }
    for (const name of Object.values(C)) expect(known.has(name), name).toBe(true);
  });
});

describe("checkToolAccess", () => {
  it("allows a tool in its phase and refuses it elsewhere", () => {
    expect(checkToolAccess(T.saucerswapSwap, "testnet", "execute")).toEqual({ allowed: true, readOnly: false });
    expect(checkToolAccess(T.saucerswapSwap, "testnet", "intake")).toMatchObject({ allowed: false, reason: "wrong_phase" });
  });
  it("refuses tools whose venue is missing on the network", () => {
    expect(checkToolAccess(T.sodaxSwapIntent, "testnet", "execute")).toMatchObject({ allowed: false, reason: "network_unavailable" });
    expect(phasesForTool(T.sodaxSwapIntent, "testnet")).toEqual([]);
  });
  it("refuses unknown mutating tools, allows unknown query tools outside factory", () => {
    expect(checkToolAccess("drain_wallet_tool", "testnet", "execute")).toMatchObject({ allowed: false, reason: "unknown_tool" });
    expect(checkToolAccess("get_token_info_query_tool", "testnet", "plan")).toEqual({ allowed: true, readOnly: true });
    expect(checkToolAccess("get_token_info_query_tool", "testnet", "factory")).toMatchObject({ allowed: false });
  });
  it("fails closed on a missing phase for mutating tools only", () => {
    expect(checkToolAccess(T.saucerswapSwap, "testnet", undefined)).toMatchObject({ allowed: false, reason: "wrong_phase" });
    expect(checkToolAccess(T.getQuote, "testnet", undefined)).toEqual({ allowed: true, readOnly: true });
  });
});

describe("toolNameForStep", () => {
  it("maps venue actions to router tool names that exist", () => {
    expect(toolNameForStep("saucerswap_v2", "swap")).toBe(T.saucerswapSwap);
    expect(toolNameForStep("bonzo", "supply")).toBe(T.bonzoSupply);
    expect(toolNameForStep("stader", "nope")).toBeUndefined();
    for (const [venue, action] of [["sodax", "bridge"], ["stader", "unstake"], ["hedera_core", "associate"]] as const) {
      expect(TOOL_TABLE.some((t) => t.name === toolNameForStep(venue, action))).toBe(true);
    }
  });
});
