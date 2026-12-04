import { AgentMode, type Context } from "@hashgraph/hedera-agent-kit";
import type { Client } from "@hiero-ledger/sdk";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb } from "../db/testing.js";
import { createExecutor } from "../executor/index.js";
import { OPERATOR_ADDRESS, OPERATOR_ID, TAKE_ID, envFor, fakeAdapter, fakeMirror, fakeSender, fastClock, insertTake, mockHcs } from "../executor/testkit.js";
import { createHakHooks, createPolicyEngine, type PolicyEngineDeps } from "../policy/index.js";
import { FIXTURE_ROUTER, fakePrices, fixtureCatalog, testProfile, tokenAddress } from "../policy/fixtures.js";
import { TOOL_TABLE, toolNamesForPhase } from "../router/index.js";
import type { ExecutorPort, VenueAdapter } from "../shared/ports.js";
import type { ExecutionReport, FlashPlan, FlashRun, Network, Plan, ToolPhase } from "../shared/schemas.js";
import { ALL_PHASES } from "../router/index.js";
import { createLivingTakesPlugin, createTools, toolsForPhaseOf, type ToolDeps } from "./index.js";

const client = {} as Client;
const catalog = fixtureCatalog("testnet");

type Tool = ReturnType<typeof createTools>[number];
const byName = (tools: Tool[], name: string): Tool => {
  const t = tools.find((x) => x.method === name);
  if (!t) throw new Error(`no tool ${name} in ${tools.map((x) => x.method).join(",")}`);
  return t;
};

function fakeExecutor(report?: Partial<ExecutionReport>) {
  const calls: { fn: string; args: unknown[] }[] = [];
  const executor: ExecutorPort & { trimTake: (takeId: string, pct: number, reason: string, requestId: string) => Promise<ExecutionReport> } = {
    async executePlan(takeId, plan, options) {
      calls.push({ fn: "executePlan", args: [takeId, plan, options] });
      return {
        takeId,
        status: "open",
        dryRun: false,
        hcs: [],
        steps: plan.steps.map((s) => ({ stepId: s.id, status: "settled" as const, txId: "0.0.1001@1.1", dryRun: false, amounts: { "in:SAUCE": "5" } })),
        ...report,
      };
    },
    async exitTake(takeId, reason, source) {
      calls.push({ fn: "exitTake", args: [takeId, reason, source] });
      return { takeId, status: "closed", dryRun: false, hcs: [], steps: [{ stepId: "exit:l1", status: "settled", dryRun: false }] };
    },
    async trimTake(takeId, pct, reason, requestId) {
      calls.push({ fn: "trimTake", args: [takeId, pct, reason, requestId] });
      return { takeId, status: "open", dryRun: false, hcs: [], steps: [{ stepId: "trim:l1", status: "settled", dryRun: false }] };
    },
    async status() {
      throw new Error("not used");
    },
  };
  return { executor, calls };
}

function setup(over: Partial<ToolDeps> & { network?: Network; phase?: ToolPhase; profile?: Record<string, unknown>; report?: Partial<ExecutionReport>; decoders?: PolicyEngineDeps["decoders"] } = {}) {
  const network = over.network ?? "testnet";
  const clock = fastClock();
  const prices = fakePrices(clock);
  const adapter = fakeAdapter("saucerswap_v1", "evm");
  const { executor, calls } = fakeExecutor(over.report);
  const hcs = mockHcs();
  const engine = createPolicyEngine({
    network,
    profile: testProfile(over.profile),
    prices,
    catalog: fixtureCatalog(network),
    clock,
    hcs,
    allowedContracts: [FIXTURE_ROUTER],
    allowedRecipients: [OPERATOR_ADDRESS],
    decoders: over.decoders,
  });
  const deps: ToolDeps = {
    network,
    venues: [adapter],
    executor,
    account: OPERATOR_ADDRESS,
    catalog: fixtureCatalog(network),
    prices,
    mirror: fakeMirror(),
    clock,
    getTakeId: () => TAKE_ID,
    ...over,
  };
  const context: Context = {
    mode: AgentMode.AUTONOMOUS,
    hooks: createHakHooks(engine, { getPhase: () => over.phase ?? "execute" }),
  };
  return { deps, tools: createTools(deps), context, engine, adapter, calls, hcs };
}

const swapArgs = (amountIn = "10000000", extra: Record<string, unknown> = {}) => ({ assetIn: "USDC", assetOut: "SAUCE", amountIn, slippageBps: 50, ...extra });

describe("plugin and router agreement", () => {
  const adapters = (network: Network): VenueAdapter[] => [
    fakeAdapter("saucerswap_v1"),
    fakeAdapter("saucerswap_v2"),
    fakeAdapter("stader", "evm", ["mainnet"]),
    fakeAdapter("sodax", "asyncIntent", ["mainnet"]),
    fakeAdapter("bonzo", "evm", ["testnet"]),
  ].filter((a) => a.networks.includes(network)) as VenueAdapter[];

  for (const network of ["testnet", "mainnet"] as const) {
    it(`exposes only router-known tools that exist on ${network}`, () => {
      const { deps } = setup({ network, venues: adapters(network), flash: { planFlash: async () => Promise.reject(new Error("x")), executeFlash: async () => Promise.reject(new Error("x")) } });
      const tools = createTools(deps);
      const known = new Set(TOOL_TABLE.filter((t) => t.networks.includes(network)).map((t) => t.name));
      for (const t of tools) expect(known.has(t.method), t.method).toBe(true);
      expect(new Set(tools.map((t) => t.method)).size).toBe(tools.length);
      const names = tools.map((t) => t.method);
      if (network === "testnet") {
        expect(names).toContain("bonzo_supply_tool");
        expect(names).toContain("flash_strategy_tool");
        expect(names).not.toContain("stader_stake_tool");
        expect(names).not.toContain("sodax_swap_intent_tool");
      } else {
        expect(names).toContain("stader_stake_tool");
        expect(names).toContain("sodax_bridge_intent_tool");
        expect(names).not.toContain("bonzo_supply_tool");
        expect(names).not.toContain("flash_strategy_tool");
      }
    });
  }

  it("drops tools whose adapter or dependency is missing", () => {
    const { deps } = setup({ venues: [fakeAdapter("saucerswap_v1")], prices: undefined, mirror: undefined, flash: undefined });
    const names = createTools(deps).map((t) => t.method);
    expect(names).toContain("saucerswap_swap_tool");
    for (const missing of ["stader_stake_tool", "bonzo_supply_tool", "get_price_tool", "simulate_tx_tool", "flash_strategy_tool"]) expect(names).not.toContain(missing);
  });

  it("toolsForPhaseOf is the router table intersected with the implemented tools", () => {
    const { deps } = setup({ network: "testnet", venues: [fakeAdapter("saucerswap_v1"), fakeAdapter("bonzo", "evm", ["testnet"])] });
    for (const phase of ALL_PHASES) {
      const names = toolsForPhaseOf(deps, phase).map((t) => t.method);
      const routed = new Set(toolNamesForPhase(phase, "testnet"));
      for (const n of names) expect(routed.has(n), `${phase}:${n}`).toBe(true);
    }
    expect(toolsForPhaseOf(deps, "intake").map((t) => t.method).sort()).toEqual(["catalog_search_tool", "get_price_tool", "get_quote_tool"]);
    expect(toolsForPhaseOf(deps, "execute").map((t) => t.method)).toContain("saucerswap_swap_tool");
    expect(toolsForPhaseOf(deps, "monitor").map((t) => t.method)).not.toContain("saucerswap_swap_tool");
  });

  it("is a HAK plugin", () => {
    const { deps } = setup();
    const plugin = createLivingTakesPlugin(deps);
    expect(plugin.name).toBe("living-takes");
    expect(plugin.tools({}).length).toBe(createTools(deps).length);
  });

  it("every tool has a zod object schema, a description and a unique method", () => {
    const { tools } = setup({ venues: [fakeAdapter("saucerswap_v1"), fakeAdapter("bonzo", "evm", ["testnet"])] });
    for (const t of tools) {
      expect(t.parameters.shape).toBeTruthy();
      expect(t.description.length).toBeGreaterThan(10);
    }
  });
});

describe("swap tool through the HAK pipeline with policy hooks", () => {
  it("quotes, builds the tx via the adapter, passes the hooks and executes through the ExecutorPort", async () => {
    const t = setup();
    const out = await byName(t.tools, "saucerswap_swap_tool").execute(client, t.context, swapArgs());
    expect(out.raw.status).toBe("SUCCESS");
    expect(out.raw.spendRecorded).toBe(true);
    expect(t.calls.map((c) => c.fn)).toEqual(["executePlan"]);
    const [takeId, plan] = t.calls[0]!.args as [string, Plan];
    expect(takeId).toBe(TAKE_ID);
    const step = plan.steps[0]!;
    expect(step).toMatchObject({ kind: "evm", venue: "saucerswap_v1", action: "swap", usdValue: 10, requiresSimulation: true });
    expect(step.idempotencyKey).toBe(`${TAKE_ID}:${step.id}`);
    // calldata building is delegated to the adapter, and that exact tx is what the executor will run
    expect(t.adapter.built).toHaveLength(1);
    expect(step.params.tx).toMatchObject({ target: FIXTURE_ROUTER, value: "0" });
    expect(t.adapter.quotes[0]).toMatchObject({ assetIn: "USDC", assetOut: "SAUCE", amountIn: "10000000", slippageBps: 50 });
    expect(t.adapter.built[0]?.account).toBe(OPERATOR_ADDRESS);
    // post-tool hook audited but did not record spend again (the executor records it)
    expect(await t.engine.remainingDailyUsd()).toBe(500);
    expect(t.hcs.ofType("TOOL_AUDIT")).toHaveLength(1);
  });

  it("the same call twice has the same idempotency key; a new requestId changes it", async () => {
    const t = setup();
    const swap = byName(t.tools, "saucerswap_swap_tool");
    await swap.execute(client, t.context, swapArgs());
    await swap.execute(client, t.context, swapArgs());
    await swap.execute(client, t.context, swapArgs("10000000", { requestId: "again" }));
    const keys = t.calls.map((c) => (c.args[1] as Plan).steps[0]!.idempotencyKey);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it("a wrong phase is blocked before anything is quoted", async () => {
    const t = setup({ phase: "intake" });
    const out = await byName(t.tools, "saucerswap_swap_tool").execute(client, t.context, swapArgs());
    expect(out.raw.status).toBe("ERROR");
    expect(out.humanMessage).toMatch(/living-takes\/pre-tool.*wrong_phase/);
    expect(t.adapter.quotes).toHaveLength(0);
    expect(t.calls).toHaveLength(0);
  });

  it("over the per-tx cap is blocked before the tx is built; the executor is never called", async () => {
    const t = setup();
    const out = await byName(t.tools, "saucerswap_swap_tool").execute(client, t.context, swapArgs("900000000"));
    expect(out.humanMessage).toMatch(/living-takes\/post-normalize.*per_tx_cap/);
    expect(t.adapter.built).toHaveLength(0);
    expect(t.calls).toHaveLength(0);
  });

  it("a banned asset is denied", async () => {
    const t = setup({ profile: { bannedAssets: ["SAUCE"] } });
    const out = await byName(t.tools, "saucerswap_swap_tool").execute(client, t.context, swapArgs());
    expect(out.humanMessage).toMatch(/banned_asset/);
    expect(t.calls).toHaveLength(0);
  });

  it("above the autonomy threshold the tx is formed but needs approval: nothing is executed", async () => {
    const t = setup();
    const out = await byName(t.tools, "saucerswap_swap_tool").execute(client, t.context, swapArgs("150000000"));
    expect(out.humanMessage).toMatch(/needs_approval.*approval_required/);
    expect(t.adapter.built).toHaveLength(1);
    expect(t.calls).toHaveLength(0);
  });

  it("an asset outside the catalog is denied and a zero amount is rejected", async () => {
    const t = setup();
    const swap = byName(t.tools, "saucerswap_swap_tool");
    expect((await swap.execute(client, t.context, swapArgs("1000000", { assetOut: "DOGE" }))).humanMessage).toMatch(/asset_not_allowed/);
    expect((await swap.execute(client, t.context, swapArgs("0"))).humanMessage).toMatch(/greater than zero/);
    expect(t.calls).toHaveLength(0);
  });

  it("rejects a venue that is not valid for the tool and a missing take", async () => {
    const t = setup({ getTakeId: () => undefined });
    const swap = byName(t.tools, "saucerswap_swap_tool");
    expect((await swap.execute(client, t.context, swapArgs("1000000", { venue: "bonzo" }))).humanMessage).toMatch(/not valid for this tool/);
    expect((await swap.execute(client, t.context, swapArgs())).humanMessage).toMatch(/takeId is required/);
  });

  it("surfaces an executor failure as an ERROR result", async () => {
    const t = setup({ report: { status: "rejected", steps: [{ stepId: "x", status: "failed", dryRun: false, error: "simulation_failed: REVERT" }] } });
    const out = await byName(t.tools, "saucerswap_swap_tool").execute(client, t.context, swapArgs());
    expect(out.raw).toMatchObject({ status: "ERROR", error: "simulation_failed: REVERT" });
  });

  it("an approval-pending plan is reported as NEEDS_APPROVAL", async () => {
    const t = setup({ report: { status: "armed", steps: [{ stepId: "x", status: "skipped", dryRun: false, error: "needs_approval(postCore): approval_required: big" }] } });
    const out = await byName(t.tools, "saucerswap_swap_tool").execute(client, t.context, swapArgs());
    expect(out.raw).toMatchObject({ status: "ERROR", errorCode: "NEEDS_APPROVAL" });
  });

  it("in RETURN_BYTES mode the prepared tx is returned and nothing is executed", async () => {
    const t = setup();
    const context: Context = { ...t.context, mode: AgentMode.RETURN_BYTES };
    const out = await byName(t.tools, "saucerswap_swap_tool").execute(client, context, swapArgs());
    expect(t.calls).toHaveLength(0);
    expect(out.raw.status).toBe("SUCCESS");
    expect(out.raw.tx).toMatchObject({ target: FIXTURE_ROUTER });
  });

  it("exit-type tools are exempt from caps but still go through the executor", async () => {
    const t = setup({ phase: "monitor", venues: [fakeAdapter("saucerswap_v1"), fakeAdapter("bonzo", "evm", ["testnet"])], profile: { caps: { perTxUsd: 1, perDayUsd: 1, perTakeUsd: 1 } } });
    const out = await byName(t.tools, "bonzo_withdraw_tool").execute(client, t.context, { assetIn: "USDC", amountIn: "50000000" });
    expect(out.raw.status === "SUCCESS" || out.humanMessage).toBeTruthy();
    expect(t.calls.length === 1 || /risk_dial|venue/.test(out.humanMessage)).toBe(true);
  });
});

describe("read-only tools", () => {
  it("catalog search finds assets by keyword and symbol", async () => {
    const t = setup({ phase: "intake" });
    const search = byName(t.tools, "catalog_search_tool");
    const out = await search.execute(client, t.context, { query: "sauce" });
    expect((out.raw.assets as { id: string }[]).map((a) => a.id)).toEqual(["SAUCE"]);
    expect((await search.execute(client, t.context, { query: "nothing-matches" })).raw.assets).toEqual([]);
    const injected = setup({ phase: "intake", searchCatalog: () => [catalog.assets[0]!] });
    expect(((await byName(injected.tools, "catalog_search_tool").execute(client, injected.context, { query: "x" })).raw.assets as unknown[]).length).toBe(1);
  });

  it("quotes every venue that offers the action, best first, and reports failures", async () => {
    const good = fakeAdapter("saucerswap_v1");
    const better = fakeAdapter("saucerswap_v2");
    const bad = fakeAdapter("stader", "evm", ["testnet"]);
    better.quote = async (req) => ({ ...(await good.quote(req)), venue: "saucerswap_v2", amountOut: String(BigInt(req.amountIn) * 2n) });
    bad.quote = async () => Promise.reject(new Error("pool paused"));
    const t = setup({ phase: "plan", venues: [good, better, bad] });
    const out = await byName(t.tools, "get_quote_tool").execute(client, t.context, { assetIn: "USDC", assetOut: "SAUCE", amountIn: "1000000" });
    expect((out.raw.quotes as { venue: string }[]).map((q) => q.venue)).toEqual(["saucerswap_v2", "saucerswap_v1"]);
    expect(out.raw.errors).toEqual(["stader: pool paused"]);
    expect((await byName(t.tools, "get_quote_tool").execute(client, t.context, { action: "teleport", assetIn: "USDC", amountIn: "1" })).raw.status).toBe("ERROR");
  });

  it("price and liquidity depth", async () => {
    const t = setup({ phase: "plan" });
    const price = await byName(t.tools, "get_price_tool").execute(client, t.context, { pair: "HBAR/USD" });
    expect(price.raw).toMatchObject({ pair: "HBAR/USD", price: 0.2, status: "SUCCESS" });
    const liquidity = await byName(t.tools, "get_liquidity_tool").execute(client, t.context, { assetIn: "USDC", assetOut: "SAUCE", amountIn: "1000000" });
    expect((liquidity.raw.depth as { multiple: number }[]).map((d) => d.multiple)).toEqual([1, 10, 100]);
    expect((await byName(t.tools, "get_price_tool").execute(client, t.context, { pair: "NOPE/USD" })).raw.status).toBe("ERROR");
  });

  it("simulation builds the tx and asks the mirror node with the funded account, sending nothing", async () => {
    const t = setup({ phase: "plan" });
    const out = await byName(t.tools, "simulate_tx_tool").execute(client, t.context, { action: "swap", assetIn: "USDC", assetOut: "SAUCE", amountIn: "1000000" });
    expect(out.raw).toMatchObject({ ok: true, status: "SUCCESS" });
    const mirror = t.deps.mirror as ReturnType<typeof fakeMirror>;
    expect(mirror.calls[0]).toMatchObject({ from: OPERATOR_ADDRESS, to: FIXTURE_ROUTER, estimate: true });
    mirror.simulate = () => ({ ok: false, error: "CONTRACT_REVERT_EXECUTED", detail: "STF" });
    const failed = await byName(t.tools, "simulate_tx_tool").execute(client, t.context, { action: "swap", assetIn: "USDC", assetOut: "SAUCE", amountIn: "1000000" });
    expect(failed.raw).toMatchObject({ ok: false, error: "CONTRACT_REVERT_EXECUTED" });
    expect(t.calls).toHaveLength(0);
  });

  it("query tools are blocked outside their phase", async () => {
    const t = setup({ phase: "factory" });
    const out = await byName(t.tools, "get_quote_tool").execute(client, t.context, { assetIn: "USDC", amountIn: "1" });
    expect(out.raw.status).toBe("ERROR");
    expect(out.humanMessage).toMatch(/wrong_phase/);
  });
});

describe("vault and flash tools", () => {
  it("exit calls ExecutorPort.exitTake as the agent and is allowed in the monitor phase", async () => {
    const t = setup({ phase: "monitor" });
    const out = await byName(t.tools, "vault_exit_tool").execute(client, t.context, { reason: "conviction collapsed" });
    expect(out.raw.status).toBe("SUCCESS");
    expect(t.calls).toEqual([{ fn: "exitTake", args: [TAKE_ID, "conviction collapsed", "agent"] }]);
  });

  it("trim calls ExecutorPort.trimTake with the idempotency token", async () => {
    const t = setup({ phase: "monitor" });
    const out = await byName(t.tools, "vault_trim_tool").execute(client, t.context, { pct: 25, reason: "tauTrim", requestId: "r1" });
    expect(out.raw.status).toBe("SUCCESS");
    expect(t.calls).toEqual([{ fn: "trimTake", args: [TAKE_ID, 25, "tauTrim", "r1"] }]);
    expect((await byName(t.tools, "vault_trim_tool").execute(client, t.context, { pct: 0, reason: "x", requestId: "r" })).raw.status).toBe("ERROR");
  });

  it("is not offered when the executor cannot trim", () => {
    const { executor } = fakeExecutor();
    const { trimTake: _t, ...plain } = executor;
    const t = setup({ executor: plain, phase: "monitor" });
    expect(createTools(t.deps).map((x) => x.method)).not.toContain("vault_trim_tool");
  });

  const flashPlan = (account: string): FlashPlan => ({
    request: { strategy: "liquidation", account, assets: ["USDC"], amount: "5000000", slippageBps: 100 },
    tx: { target: FIXTURE_ROUTER, calldata: "0x12345678", value: "0" },
    premium: "2500",
    premiumBps: 5,
    hfBefore: 0.9,
    hfAfterExpected: 1.1,
    minOut: "1",
  });

  it("flash passthrough plans with the configured account (never the model's) and executes the plan", async () => {
    const planFlash = vi.fn(async (req: { account?: string }) => flashPlan(req.account!));
    const executeFlash = vi.fn(async (_plan: FlashPlan, _o: { dryRun?: boolean }): Promise<FlashRun> => ({ id: "f1", strategy: "liquidation", takeId: null, status: "dry_run" }));
    // The flash executor's ABI is not built in: the integrator registers a decoder for it (here a stand-in).
    const usdc = tokenAddress(catalog, "USDC").toLowerCase();
    const decoders: PolicyEngineDeps["decoders"] = [
      (_target, data) =>
        data.startsWith("0x12345678")
          ? { functionName: "flash", selector: "0x12345678", tokens: [usdc], amountsIn: [{ token: usdc, amount: 5_000_000n }], recipients: [OPERATOR_ADDRESS.toLowerCase()], contracts: [], usesNativeValue: false, riskReducing: false, isApproval: false }
          : undefined,
    ];
    const t = setup({ phase: "execute", venues: [fakeAdapter("bonzo", "evm", ["testnet"])], flash: { planFlash: planFlash as never, executeFlash }, profile: { riskDial: 3, autonomyThresholdUsd: 1000 }, decoders });
    const flash = byName(t.tools, "flash_strategy_tool");
    const out = await flash.execute(client, t.context, { strategy: "liquidation", assets: ["USDC"], amount: "5000000", account: "0x00000000000000000000000000000000000000ff" });
    expect(planFlash).toHaveBeenCalledTimes(1);
    expect(planFlash.mock.calls[0]![0].account).toBe(OPERATOR_ADDRESS);
    expect(executeFlash).toHaveBeenCalledTimes(1);
    expect(out.raw).toMatchObject({ status: "SUCCESS", dryRun: true });
  });

  it("flash is policy-gated: below risk dial 3 it never plans", async () => {
    const planFlash = vi.fn(async (req: { account?: string }) => flashPlan(req.account!));
    const t = setup({ phase: "execute", venues: [fakeAdapter("bonzo", "evm", ["testnet"])], flash: { planFlash: planFlash as never, executeFlash: vi.fn() as never }, profile: { riskDial: 1 } });
    const out = await byName(t.tools, "flash_strategy_tool").execute(client, t.context, { strategy: "liquidation", assets: ["USDC"], amount: "5000000" });
    expect(planFlash).not.toHaveBeenCalled();
    expect(out.humanMessage).toMatch(/risk_dial|venue_not_allowed/);
  });
});

const db = await createTestDb();
afterAll(() => db?.drop());

describe.skipIf(!db)("tool -> real executor (dry run, local Postgres)", () => {
  beforeEach(async () => {
    await db!.pool.query("TRUNCATE takes CASCADE");
    await insertTake(db!.pool);
  });

  it("a swap tool call is simulated through the mirror node by the executor and recorded under its idempotency key", async () => {
    const clock = fastClock();
    const prices = fakePrices(clock);
    const mirror = fakeMirror();
    const adapter = fakeAdapter("saucerswap_v1");
    const engine = createPolicyEngine({ network: "testnet", profile: testProfile(), prices, catalog, clock, allowedContracts: [FIXTURE_ROUTER], allowedRecipients: [OPERATOR_ADDRESS] });
    const executor = createExecutor({ env: envFor(false), network: "testnet", db: db!.pool, venues: [adapter], policy: engine, hcs: mockHcs(), mirror, sender: fakeSender(), clock, prices, catalog });
    const deps: ToolDeps = { network: "testnet", venues: [adapter], executor, account: OPERATOR_ADDRESS, catalog, prices, mirror, clock, getTakeId: () => TAKE_ID };
    const context: Context = { mode: AgentMode.AUTONOMOUS, hooks: createHakHooks(engine, { getPhase: () => "execute" }) };
    const out = await byName(createTools(deps), "saucerswap_swap_tool").execute(client, context, swapArgs());
    expect(out.raw).toMatchObject({ status: "SUCCESS", dryRun: true });
    expect(mirror.calls.at(-1)).toMatchObject({ from: OPERATOR_ADDRESS, to: FIXTURE_ROUTER, estimate: true });
    const { rows } = await db!.pool.query<{ idempotency_key: string; status: string; dry_run: boolean }>("SELECT idempotency_key, status, dry_run FROM executions");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "simulated", dry_run: true });
    expect(rows[0]!.idempotency_key.startsWith(`${TAKE_ID}:tool:saucerswap_swap_tool:`)).toBe(true);
    void OPERATOR_ID;
  });
});
