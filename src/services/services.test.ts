import { encodeFunctionData, parseAbi } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadGraphState } from "../agent/evidence/index.js";
import { parseEnv } from "../config/env.js";
import { createTestDb, type TestDb } from "../db/testing.js";
import { flashExecutorAbi } from "../flash/abis.js";
import { createMockHcsPublisher } from "../hcs/index.js";
import { createManualClock } from "../lib/clock.js";
import { createMockLlm } from "../llm/index.js";
import { makeTakeId } from "../shared/ids.js";
import type { ExecutorPort, PriceSource } from "../shared/ports.js";
import { defaultProfile, type ExecutionReport, type Plan } from "../shared/schemas.js";
import { createEvidenceAgent, withEvidenceSeeding } from "./agent.js";
import { createFlashExecutorDecoder, createStaderDecoder } from "./decoders.js";
import { createRuntime } from "./runtime.js";
import { toolkitConfiguration } from "./toolkit.js";
import { buildApiDeps } from "./api.js";
import { parseOnly } from "./dev.js";

const OPERATOR_ENV = { HEDERA_TESTNET_OPERATOR_ID: "0.0.1234", HEDERA_TESTNET_OPERATOR_KEY: `0x${"11".repeat(32)}`, FLASH_EXECUTOR_TESTNET: "0.0.7777777" };
const noPrices: PriceSource = {
  latest: () => Promise.reject(new Error("no prices")),
  subscribe: () => () => undefined,
};

describe("decoders", () => {
  const stader = createStaderDecoder();
  const stakingEvm = "0x00000000000000000000000000000000000fae04";

  it("stader: stake spends native value, unStake and withdraw reduce risk, other targets and selectors are not decoded", () => {
    const abi = parseAbi(["function stake() payable", "function unStake(uint256 amount)", "function withdraw(uint256 index)"]);
    expect(stader(stakingEvm, encodeFunctionData({ abi, functionName: "stake" }))).toMatchObject({ functionName: "stake", usesNativeValue: true, riskReducing: false });
    expect(stader(stakingEvm, encodeFunctionData({ abi, functionName: "unStake", args: [5n] }))).toMatchObject({ functionName: "unStake", riskReducing: true });
    expect(stader(stakingEvm, encodeFunctionData({ abi, functionName: "withdraw", args: [0n] }))?.riskReducing).toBe(true);
    expect(stader("0x00000000000000000000000000000000000000aa", encodeFunctionData({ abi, functionName: "stake" }))).toBeUndefined();
    expect(stader(stakingEvm, "0xdeadbeef")).toBeUndefined();
  });

  it("flash executor: strategies decode with tokens and the operator's seed; admin calls stay undecoded", () => {
    const executor = "0x000000000000000000000000000000000076adf1"; // 0.0.7777777
    const decode = createFlashExecutorDecoder("0.0.7777777");
    const abiItem = flashExecutorAbi.find((f) => f.type === "function" && f.name === "leverageLoop") as unknown as { inputs: { components: { name: string; components?: unknown[] }[] }[] };
    const routeComponents = abiItem.inputs[0]!.components.find((c) => c.name === "route");
    expect(routeComponents).toBeDefined();
    const collateral = "0x00000000000000000000000000000000000000c1";
    const debt = "0x00000000000000000000000000000000000000d1";
    const data = encodeFunctionData({
      abi: flashExecutorAbi,
      functionName: "leverageLoop",
      args: [{ collateral, debt, amount: 1_000n, seed: 250n, route: buildRoute(routeComponents!.components as { name: string; type: string }[]), minHealthFactor: 1_300_000_000_000_000_000n, maxLeverageBps: 20_000n }],
    });
    const decoded = decode(executor, data);
    expect(decoded).toMatchObject({ functionName: "leverageLoop", riskReducing: false });
    expect(decoded?.amountsIn).toEqual([{ token: collateral, amount: 250n }]);
    expect(decoded?.tokens).toEqual([collateral, debt]);
    expect(decode(executor, encodeFunctionData({ abi: flashExecutorAbi, functionName: "sweep", args: [collateral] }))).toBeUndefined();
    expect(decode("0x00000000000000000000000000000000000000ff", data)).toBeUndefined();
  });
});

/** Zero-ish values for the tuple components of an ABI `route` struct. */
function buildRoute(components: { name: string; type: string }[]): Record<string, unknown> {
  const zero = (type: string): unknown => {
    if (type.endsWith("[]")) return [];
    if (type === "address") return "0x0000000000000000000000000000000000000001";
    if (type === "bool") return false;
    if (type.startsWith("bytes")) return "0x";
    return 0n;
  };
  return Object.fromEntries(components.map((c) => [c.name, zero(c.type)]));
}

describe("dev entry", () => {
  it("parses --only", () => {
    expect(parseOnly([])).toBe("all");
    expect(parseOnly(["--only=api"])).toBe("api");
    expect(parseOnly(["--only=watcher"])).toBe("watcher");
    expect(() => parseOnly(["--only=web"])).toThrow();
  });
});

const db: TestDb | undefined = await createTestDb();

describe.skipIf(!db)("runtime wiring and evidence agent (postgres)", () => {
  const hcs = createMockHcsPublisher();
  beforeAll(async () => {
    await db!.pool.query("INSERT INTO users (id, autonomy_level) VALUES ('default', 'auto')");
    await db!.pool.query("INSERT INTO profiles (user_id) VALUES ('default')");
  });
  afterAll(() => db?.drop());

  async function openTake(): Promise<string> {
    const id = makeTakeId(`svc-${Math.random()}`);
    await db!.pool.query("INSERT INTO takes (id, user_id, text, network, amount_usd, status) VALUES ($1, 'default', 'HBAR is going to the moon', 'testnet', 40, 'open')", [id]);
    const thesis = {
      direction: "long",
      exposures: [{ factor: "HBAR price", sign: 1, assets: ["HBAR"] }],
      horizonDays: 14,
      confidence: 0.6,
      assumptions: ["HBAR holds $0.04", "ETF inflows continue"],
      killConditions: [{ kind: "drawdownBelow", bps: 2000 }],
    };
    await db!.pool.query("INSERT INTO theses (take_id, json, hash) VALUES ($1, $2::jsonb, $3)", [id, JSON.stringify(thesis), `h-${id}`]);
    return id;
  }

  const stubExecutor = () => {
    const calls: { fn: string; args: unknown[] }[] = [];
    const report = (status: ExecutionReport["status"]): ExecutionReport => ({ takeId: "x", status, dryRun: true, steps: [] } as unknown as ExecutionReport);
    return {
      calls,
      exitTake: async (...args: unknown[]) => (calls.push({ fn: "exitTake", args }), report("closed")),
      trimTake: async (...args: unknown[]) => (calls.push({ fn: "trimTake", args }), report("open")),
    };
  };

  it("createRuntime wires planner<->policy, venues, decoders, flash and the HAK toolkit configuration", async () => {
    const rt = await createRuntime({ env: parseEnv(OPERATOR_ENV), db: db!.pool, hcs, prices: noPrices, llm: createMockLlm(), pgEvents: false });
    expect(rt.network).toBe("testnet");
    expect(rt.venues.map((v) => v.id)).toEqual(expect.arrayContaining(["saucerswap_v1", "saucerswap_v2", "bonzo"]));
    expect(rt.account).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(rt.decoders).toHaveLength(6); // stader + SaucerSwap position manager + flash executor (FLASH_EXECUTOR_TESTNET set) + LayerZero/CCIP/Axelar bridges (N10)
    expect(rt.flash).toBeDefined();
    expect(rt.flashDeps?.executorAddress).toBe("0.0.7777777");
    expect(await rt.policy.currentParams()).toBeDefined();

    const apiDeps = buildApiDeps(rt);
    expect(apiDeps.executor).toBe(rt.executor);
    expect(typeof apiDeps.planBasket).toBe("function");

    const config = toolkitConfiguration(rt, { getPhase: () => "plan" });
    expect(config.plugins).toHaveLength(1);
    expect(config.context?.hooks?.map((h) => h.name)).toEqual(expect.arrayContaining(["living-takes/pre-tool", "living-takes/post-normalize", "living-takes/post-core"]));
    await rt.close();
  });

  it("seeds the graph once the take is open: goal + one hypothesis per assumption, conviction event", async () => {
    const id = await openTake();
    const agent = createEvidenceAgent({ db: db!.pool, llm: createMockLlm(), executor: stubExecutor(), getProfile: async () => defaultProfile(), clock: createManualClock(1_800_000_000_000) });
    expect(await agent.seedTake(id)).toBe(true);
    expect(await agent.seedTake(id)).toBe(false);
    const state = await loadGraphState(db!.pool, id);
    expect(Object.values(state.nodes).map((n) => n.type).sort()).toEqual(["goal", "hypothesis", "hypothesis"]);
    expect(state.conviction).toBe(0.5);

    // executePlan wrapper seeds a fresh take
    const other = await openTake();
    const inner: ExecutorPort = {
      executePlan: async () => ({ takeId: other, status: "open", dryRun: true, steps: [] }) as unknown as ExecutionReport,
      exitTake: async () => ({}) as ExecutionReport,
      status: async () => ({}) as never,
    };
    await withEvidenceSeeding(inner, agent).executePlan(other, {} as Plan);
    expect(Object.keys((await loadGraphState(db!.pool, other)).nodes)).toHaveLength(3);
  });

  it("strongly negative findings drop conviction below tauExit, record EVIDENCE + CONVICTION, and exit through the executor", async () => {
    const id = await openTake();
    const exec = stubExecutor();
    const llm = createMockLlm({ objects: [{ polarity: -1, strength: 1, bearsOn: ["h1"], rationale: "r" }, { polarity: -1, strength: 1, bearsOn: ["h2"], rationale: "r" }, { polarity: -1, strength: 1, bearsOn: [], rationale: "r" }] });
    const publisher = createMockHcsPublisher();
    const agent = createEvidenceAgent({ db: db!.pool, llm, hcs: publisher, executor: exec, getProfile: async () => defaultProfile(), k: 0.5 });
    const outcome = await agent.ingest(id, [
      { content: "HBAR foundation announces a large token unlock", sourceType: "news", sourceRef: "https://example.test/a" },
      { content: "Spot ETF filing withdrawn", sourceType: "news" },
      { content: "Oracle marks the basket -9%", sourceType: "oracle", sourceRef: "pyth" },
    ]);
    expect(outcome?.decision.action).toBe("exit");
    expect(outcome?.acted).toBe("exit");
    expect(exec.calls.map((c) => c.fn)).toEqual(["exitTake"]);
    expect(exec.calls[0]!.args[2]).toBe("agent");
    expect(publisher.ofType("EVIDENCE")).toHaveLength(1);
    expect(publisher.ofType("CONVICTION")).toHaveLength(1);
    expect(publisher.ofType("CONVICTION")[0]?.hashes?.graph).toMatch(/^sha256:/);
  });

  it("a decision that needs owner approval is parked, then approve() runs it exactly once", async () => {
    await db!.pool.query("UPDATE users SET autonomy_level = 'ask' WHERE id = 'default'");
    const id = await openTake();
    const exec = stubExecutor();
    const llm = createMockLlm({ objects: [{ polarity: -1, strength: 1, bearsOn: [], rationale: "r" }] });
    const agent = createEvidenceAgent({ db: db!.pool, llm, executor: exec, getProfile: async () => defaultProfile(), k: 5 });
    const outcome = await agent.ingest(id, [{ content: "Critical exploit in the venue", sourceType: "onchain" }]);
    expect(outcome?.acted).toBe("awaiting_approval");
    expect(exec.calls).toHaveLength(0);
    expect((await agent.pending(id))?.action).toBe("exit");
    await agent.approve(id);
    expect(exec.calls.map((c) => c.fn)).toEqual(["exitTake"]);
    expect(await agent.pending(id)).toBeUndefined();
    expect(await agent.approve(id)).toBeUndefined();
  });

  it("ignores evidence for takes that are not open", async () => {
    const id = makeTakeId("svc-closed");
    await db!.pool.query("INSERT INTO takes (id, user_id, text, network, amount_usd, status) VALUES ($1, 'default', 't', 'testnet', 40, 'closed')", [id]);
    const agent = createEvidenceAgent({ db: db!.pool, llm: createMockLlm(), executor: stubExecutor(), getProfile: async () => defaultProfile() });
    expect(await agent.ingest(id, [{ content: "x", sourceType: "news" }])).toBeUndefined();
  });
});
