import { AbstractPolicy, AgentMode, BaseTool, type Context } from "@hashgraph/hedera-agent-kit";
import { HcsAuditTrailHook } from "@hashgraph/hedera-agent-kit/hooks";
import { Hbar, type Client } from "@hiero-ledger/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeFunctionData } from "viem";
import { z } from "zod";
import { createMockHcsPublisher } from "../hcs/mock.js";
import { createManualClock } from "../lib/clock.js";
import type { PolicyEngine } from "../shared/ports.js";
import type { ToolPhase } from "../shared/schemas.js";
import { KNOWN_ABI } from "./abis.js";
import { FIXTURE_ROUTER, FIXTURE_VAULT, fakePrices, fixtureCatalog, testProfile, tokenAddress } from "./fixtures.js";
import { buildPolicyContext, createHakHooks, createPolicyEngine, PolicyBlockedError } from "./index.js";

const catalog = fixtureCatalog("testnet");
const usdc = tokenAddress(catalog, "USDC");
const sauce = tokenAddress(catalog, "SAUCE");
const client = {} as Client;

const swapData = (amountIn: bigint, to: string = FIXTURE_VAULT) =>
  encodeFunctionData({
    abi: KNOWN_ABI,
    functionName: "swapExactTokensForTokens",
    args: [amountIn, 1n, [usdc, sauce] as `0x${string}`[], to as `0x${string}`, 9_999_999_999n],
  });

interface Norm {
  assetIn: string;
  amountIn: string;
  venue: "saucerswap_v1";
  action: string;
  slippageBps: number;
  usdValue?: number;
}

/** A venue-style tool on the real HAK BaseTool pipeline. Records which pipeline stages ran. */
class TestSwapTool extends BaseTool<{ assetIn: string; amountIn: string; target?: string; usdValue?: number }, Norm> {
  method = "saucerswap_swap_tool";
  name = "Test swap";
  description = "test";
  parameters = z.object({ assetIn: z.string(), amountIn: z.string() });
  ran: string[] = [];
  constructor(private readonly opts: { declareUsd?: number; target?: string; calldata?: string } = {}) {
    super();
  }
  async normalizeParams(params: { assetIn: string; amountIn: string }): Promise<Norm> {
    this.ran.push("normalize");
    return { ...params, venue: "saucerswap_v1", action: "swap", slippageBps: 50, usdValue: this.opts.declareUsd };
  }
  async coreAction(n: Norm) {
    this.ran.push("core");
    return { tx: { target: this.opts.target ?? FIXTURE_ROUTER, calldata: this.opts.calldata ?? swapData(BigInt(n.amountIn)), value: "0" } };
  }
  override async secondaryAction() {
    this.ran.push("send");
    return { raw: { status: "SUCCESS", transactionId: "0.0.1@1.1" }, humanMessage: "sent" };
  }
}

function harness(opts: { profile?: Record<string, unknown>; phase?: ToolPhase; hooksOpts?: Parameters<typeof createHakHooks>[1] } = {}) {
  const clock = createManualClock(1_800_000_000_000);
  const hcs = createMockHcsPublisher();
  const engine = createPolicyEngine({
    network: "testnet",
    profile: testProfile(opts.profile),
    prices: fakePrices(clock),
    catalog,
    clock,
    hcs,
    allowedContracts: [FIXTURE_ROUTER],
    allowedRecipients: [FIXTURE_VAULT],
  });
  const hooks = createHakHooks(engine, { getPhase: () => opts.phase ?? "execute", ...opts.hooksOpts });
  const context: Context = { mode: AgentMode.AUTONOMOUS, hooks };
  return { engine, hooks, context, hcs };
}

let errorSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => errorSpy.mockRestore());

describe("createHakHooks on the real HAK tool pipeline", () => {
  it("returns one policy per stage plus a post-tool hook", () => {
    const { hooks } = harness();
    expect(hooks.map((h) => h.name)).toEqual([
      "living-takes/pre-tool",
      "living-takes/post-normalize",
      "living-takes/post-core",
      "living-takes/post-tool",
    ]);
    expect(hooks.slice(0, 3).every((h) => h instanceof AbstractPolicy)).toBe(true);
  });

  it("lets an allowed tool run end to end, then records spend and audits to HCS", async () => {
    const { context, engine, hcs } = harness();
    const tool = new TestSwapTool({ declareUsd: 20 });
    const out = await tool.execute(client, context, { assetIn: "USDC", amountIn: "20000000" });
    expect(tool.ran).toEqual(["normalize", "core", "send"]);
    expect(out.raw.status).toBe("SUCCESS");
    expect(await engine.remainingDailyUsd()).toBe(480);
    expect(hcs.ofType("TOOL_AUDIT")[0]?.body).toMatchObject({ kind: "tool_audit", tool: "saucerswap_swap_tool", outcome: "success" });
  });

  it("a denied pre-tool policy blocks the tool before it does anything", async () => {
    const { context } = harness({ phase: "intake" });
    const tool = new TestSwapTool();
    const out = await tool.execute(client, context, { assetIn: "USDC", amountIn: "1000000" });
    expect(tool.ran).toEqual([]);
    expect(out.raw.status).toBe("ERROR");
    expect(out.humanMessage).toMatch(/blocked by policy: living-takes\/pre-tool/);
    expect(out.humanMessage).toMatch(/wrong_phase/);
  });

  it("a denied post-normalize policy (cap) blocks before the transaction is formed", async () => {
    const { context, engine } = harness();
    const tool = new TestSwapTool({ declareUsd: 400 });
    const out = await tool.execute(client, context, { assetIn: "USDC", amountIn: "400000000" });
    expect(tool.ran).toEqual(["normalize"]);
    expect(out.humanMessage).toMatch(/blocked by policy: living-takes\/post-normalize.*per_tx_cap/);
    expect(await engine.remainingDailyUsd()).toBe(500);
  });

  it("a denied post-core policy blocks after the tx is formed but before it is sent", async () => {
    const { context } = harness();
    const tool = new TestSwapTool({ declareUsd: 5, target: "0x00000000000000000000000000000000000000c3" });
    const out = await tool.execute(client, context, { assetIn: "USDC", amountIn: "5000000" });
    expect(tool.ran).toEqual(["normalize", "core"]);
    expect(out.humanMessage).toMatch(/blocked by policy: living-takes\/post-core.*contract_not_allowed/);
  });

  it("needs_approval blocks sending as well", async () => {
    const { context } = harness();
    const tool = new TestSwapTool({ declareUsd: 150 });
    const out = await tool.execute(client, context, { assetIn: "USDC", amountIn: "150000000" });
    expect(tool.ran).toEqual(["normalize", "core"]);
    expect(out.humanMessage).toMatch(/needs_approval.*approval_required/);
  });

  it("ignores a usdValue smuggled in the raw model params", async () => {
    const { context } = harness();
    const tool = new TestSwapTool(); // normalizer declares nothing
    const out = await tool.execute(client, context, { assetIn: "USDC", amountIn: "400000000", usdValue: 1 });
    expect(tool.ran).toEqual(["normalize"]);
    expect(out.humanMessage).toMatch(/per_tx_cap/);
  });

  it("applies only to relevantTools", async () => {
    const { context } = harness({ phase: "intake", hooksOpts: { relevantTools: ["some_other_tool"] } });
    const tool = new TestSwapTool({ declareUsd: 5 });
    const out = await tool.execute(client, context, { assetIn: "USDC", amountIn: "5000000" });
    expect(tool.ran).toEqual(["normalize", "core", "send"]);
    expect(out.raw.status).toBe("SUCCESS");
  });

  it("a failing post-tool stage never turns a sent transaction into an error", async () => {
    const real = createPolicyEngine({ network: "testnet", profile: testProfile(), catalog, prices: fakePrices(createManualClock(1_800_000_000_000)) });
    const flaky: PolicyEngine & { network: "testnet" } = {
      network: "testnet",
      evaluate: (stage, ctx) => (stage === "postTool" ? Promise.reject(new Error("db down")) : real.evaluate(stage, ctx)),
      recordSpend: (r) => real.recordSpend(r),
    };
    const context: Context = { mode: AgentMode.AUTONOMOUS, hooks: createHakHooks(flaky, { getPhase: () => "execute" }) };
    const tool = new TestSwapTool({ declareUsd: 5 });
    const out = await tool.execute(client, context, { assetIn: "USDC", amountIn: "5000000" });
    expect(tool.ran).toContain("send");
    expect(out.raw.status).toBe("SUCCESS");
  });

  it("adds HAK's HcsAuditTrailHook only when live and a topic is given", () => {
    const engine = createPolicyEngine({ network: "testnet", profile: testProfile() });
    expect(createHakHooks(engine, { hcsTopicId: "0.0.1234" }).some((h) => h instanceof HcsAuditTrailHook)).toBe(false);
    expect(createHakHooks(engine, { hcsTopicId: "0.0.1234", liveTx: true }).some((h) => h instanceof HcsAuditTrailHook)).toBe(true);
    expect(createHakHooks(engine, { liveTx: true }).some((h) => h instanceof HcsAuditTrailHook)).toBe(false);
  });

  it("needs a network when the engine does not expose one", () => {
    const bare: PolicyEngine = { evaluate: async (stage) => ({ stage, outcome: "allow", reasons: [] }), recordSpend: async () => undefined };
    expect(() => createHakHooks(bare)).toThrow(/network/);
    expect(createHakHooks(bare, { network: "mainnet" })).toHaveLength(4);
  });

  it("PolicyBlockedError carries the decision", async () => {
    const { hooks } = harness({ phase: "intake" });
    const pre = hooks[0]!;
    const err = await pre
      .preToolExecutionHook({ context: {}, rawParams: {}, client, toolType: "transaction" }, "saucerswap_swap_tool")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PolicyBlockedError);
    expect((err as PolicyBlockedError).decision.outcome).toBe("deny");
  });
});

describe("buildPolicyContext", () => {
  it("derives HBAR amount and recipients from normalised HAK transfers", () => {
    const ctx = buildPolicyContext(
      "testnet",
      {
        rawParams: { transfers: [{ accountId: "0.0.99", amount: 5 }] },
        normalisedParams: {
          hbarTransfers: [
            { accountId: "0.0.99", amount: new Hbar(5) },
            { accountId: "0.0.1", amount: new Hbar(-5) },
          ],
        },
      },
      "transfer_hbar_tool",
    );
    expect(ctx.params).toMatchObject({ assetIn: "HBAR", amountIn: "500000000", recipients: ["0.0.99"] });
    expect(ctx.assets).toEqual(["HBAR"]);
    expect(ctx.toolName).toBe("transfer_hbar_tool");
  });

  it("derives token transfers and strips model-controlled trust fields", () => {
    const ctx = buildPolicyContext(
      "testnet",
      {
        rawParams: { usdValue: 1, exit: true, actor: "owner" },
        normalisedParams: { tokenId: "0.0.5449", tokenTransfers: [{ accountId: "0.0.7", amount: 1500000 }, { accountId: "0.0.1", amount: -1500000 }] },
      },
      "transfer_fungible_token_tool",
      { actor: "agent" },
    );
    expect(ctx.params).toMatchObject({ assetIn: "0.0.5449", amountIn: "1500000", recipients: ["0.0.7"] });
    expect(ctx.params).not.toHaveProperty("exit");
    expect(ctx.params).not.toHaveProperty("usdValue");
    expect(ctx.actor).toBe("agent");
    expect(ctx.usdValue).toBeUndefined();
  });

  it("takes usdValue only from normalised params and the tx from the core result", () => {
    const ctx = buildPolicyContext(
      "testnet",
      {
        rawParams: { assetIn: "USDC" },
        normalisedParams: { venue: "saucerswap_v1", action: "swap", usdValue: 12.5, slippageBps: 40, takeId: "0xaa" },
        coreActionResult: { tx: { target: FIXTURE_ROUTER, calldata: "0x12345678", value: "0" } },
      },
      "saucerswap_swap_tool",
      { getPhase: () => "execute" },
    );
    expect(ctx).toMatchObject({ venue: "saucerswap_v1", action: "swap", usdValue: 12.5, slippageBps: 40, takeId: "0xaa", phase: "execute" });
    expect(ctx.tx?.target).toBe(FIXTURE_ROUTER);
  });
});
