// Executor vault routing (S1): with a TakeVault configured, plans open the take with its exit routes first, venue legs run through
// `vault.execute`, and a full exit is one `vault.exit`. Mocked mirror, sender and venue; no vault configured is covered by executor.test.ts.
import { decodeFunctionData, getAddress, type Address, type Hex } from "viem";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb } from "../db/testing.js";
import { createPolicyEngine } from "../policy/index.js";
import { FIXTURE_ROUTER, fakePrices, fixtureCatalog, testProfile, tokenAddress } from "../policy/fixtures.js";
import { createTakeVaultDecoder } from "../services/decoders.js";
import { takeVaultAbi, saucerSwapV1AdapterAbi } from "../vault/abis.js";
import { packV1Path } from "../vault/encode.js";
import type { VaultRouting } from "../vault/routing.js";
import type { PolicyEngine } from "../shared/ports.js";
import { createExecutor, type ExecutorDeps } from "./index.js";
import { OPERATOR_ADDRESS, OPERATOR_ID, SAUCE_ID, TAKE_ID, USDC_ID, envFor, fakeAdapter, fakeMirror, fakeSender, fastClock, insertTake, mockHcs, ok, planOf, swapChanges, swapStep } from "./testkit.js";

const db = await createTestDb();
afterAll(() => db?.drop());
beforeEach(async () => {
  await db?.pool.query("TRUNCATE takes CASCADE");
  if (db) await insertTake(db.pool);
});

const VAULT = getAddress("0x00000000000000000000000000000000000000a1");
const ADAPTER = getAddress("0x00000000000000000000000000000000000000c1");
const catalog = fixtureCatalog("testnet");
const usdc = getAddress(tokenAddress(catalog, "USDC"));
const sauce = getAddress(tokenAddress(catalog, "SAUCE"));
const whbar = getAddress(tokenAddress(catalog, "WHBAR"));
const route = { venue: "saucerswap_v1" as const, assets: ["SAUCE", "USDC"], maxSlippageBps: 100, path: packV1Path([sauce, usdc]) };

function build(live: boolean, over: Partial<ExecutorDeps> = {}, vault?: Partial<VaultRouting> | null) {
  const clock = fastClock();
  const mirror = fakeMirror();
  const sender = fakeSender();
  const hcs = mockHcs();
  const adapter = fakeAdapter("saucerswap_v1", "evm");
  const prices = fakePrices(clock);
  const routing: VaultRouting | undefined =
    vault === null ? undefined : { address: VAULT, adapters: { saucerswap_v1: ADAPTER }, ...vault };
  const engine: PolicyEngine = createPolicyEngine({
    network: "testnet",
    profile: testProfile(),
    prices,
    catalog,
    clock,
    allowedContracts: [FIXTURE_ROUTER, VAULT, ADAPTER],
    allowedRecipients: [OPERATOR_ADDRESS],
    decoders: [createTakeVaultDecoder(VAULT, whbar)],
  });
  const executor = createExecutor({
    env: envFor(live),
    network: "testnet",
    db: db!.pool,
    venues: [adapter],
    policy: engine,
    hcs,
    mirror,
    sender,
    clock,
    prices,
    catalog,
    ...(routing ? { vault: routing } : {}),
    ...over,
  });
  return { executor, mirror, sender, hcs, adapter, engine };
}

const leg = (over: Record<string, unknown> = {}) => ({
  id: "leg-s1",
  venue: "saucerswap_v1" as const,
  action: "swap",
  asset: "SAUCE",
  weight: 1,
  reason: "r",
  gainsIfRight: "g",
  stepIds: ["s1"],
  status: "planned" as const,
  exitRoute: route,
  ...over,
});

const vaultCall = (tx: { target: string; calldata: string }) => {
  expect(tx.target.toLowerCase()).toBe(VAULT.toLowerCase());
  return decodeFunctionData({ abi: takeVaultAbi, data: tx.calldata as Hex });
};
const swapOk = (_tx: unknown, i: number) => ok(`${OPERATOR_ID}@${1_800_000_000 + i}.000000001`, swapChanges({ asset: USDC_ID, amount: "10000000" }, { asset: SAUCE_ID, amount: "200000000" }));
const takeStatus = async () => (await db!.pool.query<{ status: string }>("SELECT status FROM takes WHERE id = $1", [TAKE_ID])).rows[0]!.status;
const rows = async () => (await db!.pool.query<{ step_id: string; status: string; dry_run: boolean }>("SELECT step_id, status, dry_run FROM executions ORDER BY id")).rows;

describe.skipIf(!db)("vault routing: plan", () => {
  it("dry run: openTake with the committed exit routes first, then the swap through vault.execute, sending nothing", async () => {
    const t = build(false);
    await t.executor.upsertLegs(TAKE_ID, [leg()]);
    const report = await t.executor.executePlan(TAKE_ID, planOf([swapStep({ id: "s1" })]));
    expect(report.status).toBe("open");
    expect(t.sender.sends()).toBe(0);
    expect(report.steps.map((s) => [s.stepId, s.status])).toEqual([["vault:open", "simulated"], ["s1", "simulated"]]);

    // The venue transaction was built for the vault (it receives the output), and what is simulated is vault.execute from the operator.
    expect(t.adapter.built[0]?.account.toLowerCase()).toBe(VAULT.toLowerCase());
    expect(t.mirror.calls.map((c) => c.to.toLowerCase())).toEqual([VAULT.toLowerCase(), VAULT.toLowerCase()]);
    expect(t.mirror.calls.every((c) => c.from === OPERATOR_ADDRESS && c.value === 0n)).toBe(true);

    const open = vaultCall({ target: t.mirror.calls[0]!.to, calldata: t.mirror.calls[0]!.data });
    expect(open.functionName).toBe("openTake");
    expect(open.args).toEqual([TAKE_ID, [{ adapter: ADAPTER, path: route.path, maxSlippageBps: 100 }]]);

    const exec = vaultCall({ target: t.mirror.calls[1]!.to, calldata: t.mirror.calls[1]!.data });
    expect(exec.functionName).toBe("execute");
    const [takeId, adapter, data] = exec.args as [Hex, Address, Hex];
    expect(takeId).toBe(TAKE_ID);
    expect(adapter).toBe(ADAPTER);
    const inner = decodeFunctionData({ abi: saucerSwapV1AdapterAbi, data });
    expect(inner.functionName).toBe("swapExactIn");
    expect(inner.args?.slice(0, 3)).toEqual([usdc, 10_000_000n, sauce]);

    expect((await rows()).map((r) => [r.step_id, r.status])).toEqual([["vault:open", "simulated"], ["s1", "simulated"]]);
    expect(await takeStatus()).toBe("armed");
  });

  it("dry run: an unfunded vault is named (insufficient_balance on the vault), not excused as a dependency of vault:open", async () => {
    const t = build(false, { dryRunDependentReverts: true });
    await t.executor.upsertLegs(TAKE_ID, [leg()]);
    const asked: string[] = [];
    t.mirror.simulate = (req) => (req.data.startsWith("0x") && t.mirror.calls.length === 1 ? { ok: true, result: "0x", gasEstimate: 1n } : { ok: false, error: "CONTRACT_REVERT_EXECUTED", detail: "Safe token transfer failed!" });
    t.mirror.getTokenBalance = async (account) => (asked.push(account), 0n);
    const step = swapStep({ id: "s1", preconditions: [{ kind: "balanceAtLeast", description: "needs USDC", params: { asset: "USDC", amount: "10000000" } }] });
    const report = await t.executor.executePlan(TAKE_ID, planOf([step]));
    expect(report.steps.map((s) => [s.stepId, s.status])).toEqual([["vault:open", "simulated"], ["s1", "simulated"]]);
    expect(asked).toEqual([VAULT]);
    expect(String((report.steps[1]?.receipt as { simulationUnverified?: string }).simulationUnverified)).toMatch(new RegExp(`^insufficient_balance: ${VAULT} holds 0 base units of USDC`));
  });

  it("live: sends openTake, then execute, in that order, and opens the take", async () => {
    const t = build(true);
    t.sender.onEvm = swapOk;
    await t.executor.upsertLegs(TAKE_ID, [leg()]);
    const report = await t.executor.executePlan(TAKE_ID, planOf([swapStep({ id: "s1" })]));
    expect(report.status).toBe("open");
    expect(t.sender.evm.map((e) => vaultCall(e.tx).functionName)).toEqual(["openTake", "execute"]);
    expect(t.sender.evm.every((e) => e.tx.value === "0")).toBe(true);
    expect(report.steps.map((s) => s.status)).toEqual(["settled", "settled"]);
    expect(await takeStatus()).toBe("open");
    // A rerun of the same plan sends nothing again: both steps are idempotent by their keys.
    await t.executor.executePlan(TAKE_ID, planOf([swapStep({ id: "s1" })]), { resume: true });
    expect(t.sender.evm).toHaveLength(2);
  });

  it("a denied step blocks the whole plan before the vault is opened", async () => {
    const t = build(true);
    await t.executor.upsertLegs(TAKE_ID, [leg()]);
    // 1,000 USDC = $1,000 is far above the per-tx cap.
    const report = await t.executor.executePlan(TAKE_ID, planOf([swapStep({ id: "s1", amountIn: "1000000000", usd: 1000 })]));
    expect(report.status).toBe("rejected");
    expect(t.sender.sends()).toBe(0);
    expect(report.steps.map((s) => s.status)).toEqual(["skipped", "skipped"]);
  });

  it("a venue without a vault adapter keeps running from the operator account", async () => {
    const t = build(false, {}, { adapters: {} });
    await t.executor.upsertLegs(TAKE_ID, [leg()]);
    await t.executor.executePlan(TAKE_ID, planOf([swapStep({ id: "s1" })]));
    expect(t.adapter.built[0]?.account).toBe(OPERATOR_ADDRESS);
    expect(t.mirror.calls.map((c) => c.to.toLowerCase())).toEqual([VAULT.toLowerCase(), FIXTURE_ROUTER.toLowerCase()]);
  });

  it("no vault configured: no open step, the router is called directly", async () => {
    const t = build(false, {}, null);
    await t.executor.upsertLegs(TAKE_ID, [leg()]);
    const report = await t.executor.executePlan(TAKE_ID, planOf([swapStep({ id: "s1" })]));
    expect(report.steps.map((s) => s.stepId)).toEqual(["s1"]);
    expect(t.mirror.calls.map((c) => c.to.toLowerCase())).toEqual([FIXTURE_ROUTER.toLowerCase()]);
  });

  it("a route the vault cannot execute fails the step with a build error", async () => {
    const t = build(false);
    await t.executor.upsertLegs(TAKE_ID, [leg()]);
    t.adapter.buildTx = async () => ({ target: FIXTURE_ROUTER, calldata: "0xdeadbeef", value: "0" });
    const report = await t.executor.executePlan(TAKE_ID, planOf([swapStep({ id: "s1" })]));
    expect(report.status).toBe("rejected");
    expect(report.steps.find((s) => s.stepId === "s1")?.status).toBe("skipped");
  });
});

describe.skipIf(!db)("vault routing: exit", () => {
  const opened = async (t: ReturnType<typeof build>) => {
    t.sender.onEvm = swapOk;
    await t.executor.upsertLegs(TAKE_ID, [leg()]);
    await t.executor.executePlan(TAKE_ID, planOf([swapStep({ id: "s1" })]));
    t.sender.evm.length = 0;
  };

  it("a full exit is one vault.exit call; legs are marked exited and the take closes", async () => {
    let state: "open" | "exited" = "exited";
    const t = build(true, {}, { takeState: async () => state });
    await opened(t);
    t.sender.onEvm = (_tx, i) => ok(`${OPERATOR_ID}@${1_800_000_100 + i}.000000001`, [{ account: OPERATOR_ID, asset: USDC_ID, amount: "9900000" }]);
    const report = await t.executor.exitTake(TAKE_ID, "kill condition", "rule");
    expect(report.status).toBe("closed");
    expect(t.sender.evm).toHaveLength(1);
    const call = vaultCall(t.sender.evm[0]!.tx);
    expect(call.functionName).toBe("exit");
    expect(call.args).toEqual([TAKE_ID, 3]);
    expect(report.steps).toHaveLength(1);
    expect(await takeStatus()).toBe("closed");
    const legs = (await db!.pool.query<{ status: string }>("SELECT status FROM legs WHERE take_id = $1", [TAKE_ID])).rows;
    expect(legs.map((l) => l.status)).toEqual(["exited"]);
    // Idempotent: the take is closed, a second exit sends nothing.
    await t.executor.exitTake(TAKE_ID, "again", "owner");
    expect(t.sender.evm).toHaveLength(1);
    state = "exited";
  });

  it("a partial vault exit (a route failed, the take is still open on-chain) leaves the take partial; the retry sends a fresh transaction", async () => {
    let state: "open" | "exited" = "open";
    const t = build(true, {}, { takeState: async () => state });
    await opened(t);
    const first = await t.executor.exitTake(TAKE_ID, "kill", "agent");
    expect(first.status).toBe("partial");
    expect(first.steps[0]?.status).toBe("failed");
    expect(first.steps[0]?.error).toMatch(/still open on-chain/);
    expect(await takeStatus()).toBe("partial");
    expect(t.sender.evm).toHaveLength(1);

    t.sender.onEvm = (_tx, i) => {
      state = "exited"; // the retry's routes succeed on-chain
      return ok(`${OPERATOR_ID}@${1_800_000_300 + i}.000000001`);
    };
    const second = await t.executor.exitTake(TAKE_ID, "retry", "agent");
    expect(second.status).toBe("closed");
    expect(t.sender.evm).toHaveLength(2);
    expect(vaultCall(t.sender.evm[1]!.tx).functionName).toBe("exit");
  });

  it("dry run: the exit is simulated against the vault and sends nothing", async () => {
    const t = build(false);
    await t.executor.upsertLegs(TAKE_ID, [leg({ status: "open", entryAmounts: { "in:SAUCE": "200000000", costUsdMicros: "10000000" } })]);
    await t.executor.executePlan(TAKE_ID, planOf([swapStep({ id: "s1" })]));
    t.mirror.calls.length = 0;
    const report = await t.executor.exitTake(TAKE_ID, "kill", "owner");
    expect(report.dryRun).toBe(true);
    expect(report.steps[0]?.status).toBe("simulated");
    expect(vaultCall({ target: t.mirror.calls[0]!.to, calldata: t.mirror.calls[0]!.data }).functionName).toBe("exit");
    expect(t.sender.sends()).toBe(0);
  });

  it("a take that never opened on the vault unwinds leg by leg as before", async () => {
    const t = build(true, {}, { takeState: async () => "exited" });
    await db!.pool.query("UPDATE takes SET status = 'open' WHERE id = $1", [TAKE_ID]);
    await t.executor.upsertLegs(TAKE_ID, [leg({ status: "open", entryAmounts: { "in:SAUCE": "200000000", "out:USDC": "10000000", costUsdMicros: "10000000" } })]);
    t.sender.onEvm = (_tx, i) => ok(`${OPERATOR_ID}@${1_800_000_200 + i}.000000001`, swapChanges({ asset: SAUCE_ID, amount: "200000000" }, { asset: USDC_ID, amount: "9900000" }));
    const report = await t.executor.exitTake(TAKE_ID, "kill", "agent");
    expect(report.status).toBe("closed");
    // Routed through vault.execute (the venue has a vault adapter), not vault.exit: the take was never opened on the vault.
    expect(vaultCall(t.sender.evm[0]!.tx).functionName).toBe("execute");
  });
});
