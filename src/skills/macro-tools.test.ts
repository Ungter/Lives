import { AgentMode, type Context } from "@hashgraph/hedera-agent-kit";
import type { Client } from "@hiero-ledger/sdk";
import { describe, expect, it } from "vitest";
import { OPERATOR_ADDRESS, TAKE_ID, fakeAdapter, fastClock, mockHcs } from "../executor/testkit.js";
import { FIXTURE_ROUTER, fakePrices, fixtureCatalog, testProfile } from "../policy/fixtures.js";
import { createHakHooks, createPolicyEngine } from "../policy/index.js";
import { toolNamesForPhase } from "../router/index.js";
import type { ExecutorPort } from "../shared/ports.js";
import type { ToolPhase } from "../shared/schemas.js";
import { createTools, toolsForPhaseOf, type MacroPort, type ToolDeps } from "../tools/index.js";

const client = {} as Client;

function setup(phase: ToolPhase = "execute", report: Awaited<ReturnType<MacroPort["run"]>>["report"] | undefined = undefined) {
  const clock = fastClock();
  const engine = createPolicyEngine({
    network: "testnet",
    profile: testProfile(),
    prices: fakePrices(clock),
    catalog: fixtureCatalog("testnet"),
    clock,
    hcs: mockHcs(),
    allowedContracts: [FIXTURE_ROUTER],
    allowedRecipients: [OPERATOR_ADDRESS],
  });
  const runs: Parameters<MacroPort["run"]>[0][] = [];
  const macros: MacroPort = {
    async list() {
      return [{ id: "macro_abcdef012345", name: "swap", parameters: [{ name: "amount", type: "amount" }], steps: ["saucerswap_v1:swap"] }];
    },
    async run(input) {
      runs.push(input);
      return { takeId: TAKE_ID, invocationId: input.invocationId ?? "inv_x", report: report ?? { takeId: TAKE_ID, status: "open", dryRun: true, hcs: [], steps: [{ stepId: "a", status: "simulated", dryRun: true }] } };
    },
  };
  const executor = {} as ExecutorPort;
  const deps: ToolDeps = { network: "testnet", venues: [fakeAdapter("saucerswap_v1")], executor, account: OPERATOR_ADDRESS, catalog: fixtureCatalog("testnet"), macros, getTakeId: () => TAKE_ID };
  const context: Context = { mode: AgentMode.AUTONOMOUS, hooks: createHakHooks(engine, { getPhase: () => phase }) };
  const byName = (name: string) => createTools(deps).find((t) => t.method === name)!;
  return { deps, context, runs, byName };
}

describe("macro tools", () => {
  it("exist only with a macro port and follow the router phases (list: plan, run: execute)", () => {
    const { deps } = setup();
    expect(toolNamesForPhase("plan", "testnet")).toContain("list_macros_tool");
    expect(toolNamesForPhase("execute", "testnet")).toContain("run_macro_tool");
    expect(toolNamesForPhase("execute", "testnet")).not.toContain("list_macros_tool");
    expect(toolsForPhaseOf(deps, "plan").map((t) => t.method)).toContain("list_macros_tool");
    const { macros: _m, ...without } = deps;
    expect(createTools(without).map((t) => t.method)).not.toContain("run_macro_tool");
  });

  it("list_macros_tool is read-only and returns the macros", async () => {
    const t = setup("plan");
    const out = await t.byName("list_macros_tool").execute(client, t.context, {});
    expect(out.raw).toMatchObject({ macros: [{ id: "macro_abcdef012345" }] });
    expect(t.runs).toHaveLength(0);
  });

  it("run_macro_tool passes parameter values and the take through the hooks to the port; the model cannot set notional, dry-run or addresses", async () => {
    const t = setup("execute");
    const out = await t.byName("run_macro_tool").execute(client, t.context, { macroId: "macro_abcdef012345", params: { amount: "5000000" }, requestId: "retry-1", notionalUsd: 1, dry: false });
    expect(out.raw).toMatchObject({ status: "SUCCESS", dryRun: true });
    expect(t.runs).toEqual([{ macroId: "macro_abcdef012345", params: { amount: "5000000" }, takeId: TAKE_ID, invocationId: "retry-1" }]);
  });

  it("surfaces a stopped run (policy denial, saga) as an error result", async () => {
    const t = setup("execute", {
      takeId: TAKE_ID,
      status: "rejected",
      dryRun: false,
      hcs: [],
      steps: [
        { stepId: "a", status: "compensated", dryRun: false },
        { stepId: "b", status: "failed", dryRun: false, error: "policy_denied(preTool): daily_cap: over" },
      ],
    });
    const out = await t.byName("run_macro_tool").execute(client, t.context, { macroId: "macro_abcdef012345", params: { amount: "5000000" } });
    expect(out.raw).toMatchObject({ status: "ERROR", takeStatus: "rejected" });
    expect(out.humanMessage).toMatch(/policy_denied\(preTool\)/);
  });

  it("is blocked outside the execute phase and for malformed ids before the port is touched", async () => {
    const wrong = setup("plan");
    const blocked = await wrong.byName("run_macro_tool").execute(client, wrong.context, { macroId: "macro_abcdef012345", params: {} });
    expect(blocked.raw.status).toBe("ERROR");
    expect(blocked.humanMessage).toMatch(/wrong_phase/);
    const t = setup("execute");
    const bad = await t.byName("run_macro_tool").execute(client, t.context, { macroId: "../etc", params: {} });
    expect(bad.raw.status).toBe("ERROR");
    expect(wrong.runs.concat(t.runs)).toHaveLength(0);
  });
});
