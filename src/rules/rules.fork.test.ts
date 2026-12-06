// End to end on a LOCAL anvil chain (no fork, no network): the real TakeVault, adapter, price feeds, RuleModuleFactory and clones, driven by
// the TypeScript stack: compile -> encode -> policy -> sender -> registerRule -> price crosses -> keeper pokes -> the vault exits through its
// committed routes. Skipped when anvil or the forge artifacts (npm run contracts:build) are missing. Nothing touches Hedera.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { createPublicClient, defineChain, encodeFunctionData, getAddress, http, keccak256, parseAbi, type Address, type Hex } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseEnv } from "../config/env.js";
import { createForkSender, createJsonRpc, deployArtifact, readArtifact, sendAs, setNativeBalance, type JsonRpc } from "../fork/index.js";
import { createManualClock } from "../lib/clock.js";
import type { HederaPublicClient } from "../lib/rpc.js";
import { createPolicyEngine } from "../policy/index.js";
import { fakePrices, fixtureCatalog, testProfile } from "../policy/fixtures.js";
import { createTakeVaultDecoder } from "../services/decoders.js";
import type { KillCondition } from "../shared/schemas.js";
import { createVaultClient } from "../vault/client.js";
import { encodeApproveRuleTemplate, encodeExecute, encodeOpenTake, encodeSetAdapter, encodeSetFeed, encodeSetLimits, encodeV1Swap, packV1Path } from "../vault/encode.js";
import { ruleModuleAbi } from "./abis.js";
import { approvedRuleHashes, ruleArtifactsAvailable, verifyRuleFactory } from "./artifacts.js";
import { createRuleFactoryDecoder } from "./decoder.js";
import { createMockHcsPublisher } from "../hcs/mock.js";
import { createScheduleKeeper } from "./schedule.js";
import { createRuleService } from "./service.js";
import { createMemoryRuleStore } from "./store.js";
import { keepRuleModules } from "./wire.js";
import { RULE_REASON, decodeNodes } from "./spec.js";

const ROOT = process.cwd();
const foundryPath = (): string => {
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  const extra = [join(homedir(), ".foundry", "bin")].filter(existsSync);
  return [...extra, process.env[pathKey] ?? ""].join(delimiter);
};
const anvilBinary = (): boolean => {
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  return spawnSync("anvil", ["--version"], { env: { ...process.env, [pathKey]: foundryPath() }, stdio: "ignore" }).status === 0;
};
const ready = anvilBinary() && ruleArtifactsAvailable(ROOT) && ["TakeVault.sol/TakeVault", "MockFeed.sol/MockFeed", "MockRouter.sol/MockRouter", "SaucerSwapV1Adapter.sol/SaucerSwapV1Adapter"].every((p) => existsSync(join(ROOT, "contracts", "out", `${p.split("/")[0]}`, `${p.split("/")[1]}.json`)));

const OWNER = getAddress("0x2222222222222222222222222222222222222222");
const OPERATOR = getAddress("0x3333333333333333333333333333333333333333");
const STRANGER = getAddress("0x4444444444444444444444444444444444444444");
const TAKE_A = `0x${"a1".repeat(32)}` as Hex;
const TAKE_B = `0x${"b2".repeat(32)}` as Hex;
const TAKE_C = `0x${"c3".repeat(32)}` as Hex;
const TAKE_D = `0x${"d4".repeat(32)}` as Hex;
/** The Hedera Schedule Service system contract; the local chain gets contracts/test/mocks/MockScheduleService.sol at this address. */
const HSS = getAddress("0x000000000000000000000000000000000000016b");
const hssAbi = parseAbi([
  "function count() view returns (uint256)",
  "function bookingAt(uint256 index) view returns (address caller, address to, uint256 expirySecond, uint256 gasLimit, uint64 value, bytes callData, bool deleted, bool executed)",
  "function fire(uint256 index) returns (bool ok)",
]);
const hbarFeedAbi = parseAbi(["function push(int256 answer)"]);
const erc20Abi = parseAbi(["function balanceOf(address) view returns (uint256)", "function mint(address to, uint256 amount)"]);
const routerAbi = parseAbi(["function setRate(address tokenIn, address tokenOut, uint256 num, uint256 den)", "function setImpactBps(uint256 bps)"]);

const keeperPass = (keeper: ReturnType<typeof createScheduleKeeper>) => keeper.pass();

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

describe.skipIf(!ready)("rule modules on a local chain (real contracts, real encoders)", () => {
  let anvil: ChildProcess | undefined;
  let rpc: JsonRpc;
  let client: HederaPublicClient;
  const world = {} as {
    vault: Address;
    whbar: Address;
    usdc: Address;
    hbarFeed: Address;
    factory: Address;
    implementation: Address;
    moduleCodehash: Hex;
  };

  const tx = (to: Address, data: Hex) => sendAs(rpc, OWNER, { to, data });
  const asOperator = (to: Address, data: Hex) => sendAs(rpc, OPERATOR, { to, data });

  beforeAll(async () => {
    const port = await freePort();
    const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
    anvil = spawn("anvil", ["--port", String(port), "--chain-id", "296", "--hardfork", "cancun", "--block-base-fee-per-gas", "0", "--gas-price", "0", "--code-size-limit", "100000", "--silent"], {
      env: { ...process.env, [pathKey]: foundryPath() },
      stdio: "ignore",
    });
    const url = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 100; i++) {
      const up = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) })
        .then((r) => r.ok)
        .catch(() => false);
      if (up) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    rpc = createJsonRpc(url);
    client = createPublicClient({ chain: defineChain({ id: 296, name: "local", nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 }, rpcUrls: { default: { http: [url] } } }), transport: http(url) }) as HederaPublicClient;
    for (const who of [OWNER, OPERATOR, STRANGER]) await setNativeBalance(rpc, who, 10n ** 21n);

    const art = (file: string, name: string) => readArtifact(ROOT, file, name);
    world.whbar = await deployArtifact(rpc, OWNER, art("MockERC20.sol", "MockERC20"), ["Wrapped HBAR", "WHBAR", 8]);
    world.usdc = await deployArtifact(rpc, OWNER, art("MockERC20.sol", "MockERC20"), ["USD Coin", "USDC", 6]);
    world.hbarFeed = await deployArtifact(rpc, OWNER, art("MockFeed.sol", "MockFeed"), [8, 10_000_000n]); // $0.10
    const usdcFeed = await deployArtifact(rpc, OWNER, art("MockFeed.sol", "MockFeed"), [8, 100_000_000n]); // $1.00
    const router = await deployArtifact(rpc, OWNER, art("MockRouter.sol", "MockRouter"), []);
    const adapter = await deployArtifact(rpc, OWNER, art("SaucerSwapV1Adapter.sol", "SaucerSwapV1Adapter"), [router, world.whbar]);
    world.vault = await deployArtifact(rpc, OWNER, art("TakeVault.sol", "TakeVault"), [OWNER, OPERATOR]);
    world.factory = await deployArtifact(rpc, OWNER, art("RuleModuleFactory.sol", "RuleModuleFactory"), []);

    await tx(router, encodeFunctionData({ abi: routerAbi, functionName: "setRate", args: [world.whbar, world.usdc, 1n, 1000n] }));
    await tx(router, encodeFunctionData({ abi: routerAbi, functionName: "setRate", args: [world.usdc, world.whbar, 1000n, 1n] }));
    await tx(router, encodeFunctionData({ abi: routerAbi, functionName: "setImpactBps", args: [30n] }));
    await tx(world.vault, encodeSetAdapter(adapter, true));
    await tx(world.vault, encodeSetLimits(world.whbar, 1_000n * 10n ** 8n, 2_000n * 10n ** 8n));
    await tx(world.vault, encodeSetLimits(world.usdc, 500n * 10n ** 6n, 1_000n * 10n ** 6n));
    await tx(world.vault, encodeSetFeed(world.whbar, world.hbarFeed, 3600));
    await tx(world.vault, encodeSetFeed(world.usdc, usdcFeed, 3600));
    await tx(world.whbar, encodeFunctionData({ abi: erc20Abi, functionName: "mint", args: [world.vault, 10_000n * 10n ** 8n] }));
    await tx(world.usdc, encodeFunctionData({ abi: erc20Abi, functionName: "mint", args: [world.vault, 5_000n * 10n ** 6n] }));

    // each take opens with the committed route WHBAR -> USDC and buys 500 WHBAR with USDC so it holds something to sell
    for (const take of [TAKE_A, TAKE_B, TAKE_C, TAKE_D]) {
      await asOperator(world.vault, encodeOpenTake(take, [{ adapter, path: packV1Path([world.whbar, world.usdc]), maxSlippageBps: 100 }]));
      const swap = encodeV1Swap({ tokenIn: world.usdc, amountIn: 50n * 10n ** 6n, tokenOut: world.whbar, minOut: 1n, path: packV1Path([world.usdc, world.whbar]), deadline: BigInt(Math.floor(Date.now() / 1000) + 3600) });
      await asOperator(world.vault, encodeExecute(take, adapter, swap));
    }
    world.implementation = getAddress((await client.readContract({ address: world.factory, abi: parseAbi(["function implementation() view returns (address)"]), functionName: "implementation" })) as Address);
    world.moduleCodehash = approvedRuleHashes({ factory: world.factory, implementation: world.implementation, root: ROOT }).moduleCodehash;
  }, 180_000);

  afterAll(() => {
    anvil?.kill();
  });

  const heldWhbar = async (take: Hex) => createVaultClient({ env: parseEnv({}), network: "testnet", rpc: client, address: world.vault }).held(take, world.whbar);

  function buildService(conditions: Record<string, KillCondition[]>, over: { factory?: Address; live?: boolean; scheduler?: Pick<ReturnType<typeof createScheduleKeeper>, "arm"> } = {}) {
    const store = createMemoryRuleStore(conditions);
    const clock = createManualClock(Date.now());
    const factory = over.factory ?? world.factory;
    const policy = createPolicyEngine({
      network: "testnet",
      profile: testProfile(),
      prices: fakePrices(clock),
      catalog: fixtureCatalog("testnet"),
      clock,
      allowedContracts: [world.vault, factory],
      decoders: [createTakeVaultDecoder(world.vault), createRuleFactoryDecoder(factory)],
    });
    const service = createRuleService({
      env: parseEnv({ LIVE_TX: over.live === false ? "0" : "1" }),
      network: "testnet",
      vault: world.vault,
      factory,
      rpc: client,
      store,
      policy,
      sender: createForkSender({ rpc, accountId: "0.0.1001", address: OPERATOR }),
      from: OPERATOR,
      compile: { feeds: { "HBAR/USD": { address: world.hbarFeed } } },
      ...(over.scheduler ? { scheduler: over.scheduler } : {}),
        root: ROOT,
    });
    return { store, service };
  }

  it("the deployed factory and its reference module are the forge artifacts, and the module hash is the one to approve", async () => {
    const check = await verifyRuleFactory(client, world.factory, { root: ROOT });
    expect(check).toMatchObject({ ok: true, problems: [] });
    expect(check.hashes?.moduleCodehash).toBe(world.moduleCodehash);
    // a different contract at the factory address is caught
    const imposter = await verifyRuleFactory(client, world.vault, { root: ROOT }).catch((e: unknown) => ({ ok: false, problems: [String(e)] }));
    expect(imposter.ok).toBe(false);
  });

  it("an approved module registers, a price cross is poked into a real exit, and the same approval covers another composition", async () => {
    await tx(world.vault, encodeApproveRuleTemplate(world.moduleCodehash, true));

    const now = Math.floor(Date.now() / 1000);
    const evidence: KillCondition = { kind: "evidence", convictionBelow: 0.3 };
    const { service, store } = buildService({
      [TAKE_A]: [{ kind: "priceCross", pair: "HBAR/USD", op: "<", level: 0.05 }, { kind: "timeAfter", unix: now + 86_400 }, evidence],
      [TAKE_B]: [{ kind: "timeAfter", unix: now - 60 }],
    });

    // --- take A: price rule + far-off time rule; evidence stays with the watcher
    const a = await service.install(TAKE_A);
    expect(a.status).toBe("installed");
    expect(a.offchain).toEqual([evidence]);
    const moduleA = a.module!;
    const vault = createVaultClient({ env: parseEnv({}), network: "testnet", rpc: client, address: world.vault });
    expect((await vault.take(TAKE_A)).rule).toBe(moduleA);
    expect(await vault.ruleTemplateApproved(world.moduleCodehash)).toBe(true);
    expect(await client.getCode({ address: moduleA })).not.toMatch(/^0x363d3d373d3d3d363d73/); // a full contract: HSS schedules need the module's own frame
    expect(keccak256((await client.getCode({ address: moduleA }))!)).toBe(world.moduleCodehash);

    // the deployed module is exactly the plan
    const onChain = (await client.readContract({ address: moduleA, abi: ruleModuleAbi, functionName: "paramsHash" })) as Hex;
    expect(onChain).toBe(a.paramsHash);
    const count = Number(await client.readContract({ address: moduleA, abi: ruleModuleAbi, functionName: "nodeCount" }));
    const nodes = [];
    for (let i = 0; i < count; i++) nodes.push(await client.readContract({ address: moduleA, abi: ruleModuleAbi, functionName: "nodeAt", args: [BigInt(i)] }));
    expect(decodeNodes(nodes as never).kind).toBe("anyOf");
    expect((await store.conditions(TAKE_A)).map((c) => c.enforcement)).toEqual(["onchain", "onchain", "offchain"]);

    // $0.10: nothing fires, anybody poking changes nothing
    expect(await service.inspect(TAKE_A)).toMatchObject({ module: moduleA, triggered: false, takeState: "open" });
    expect((await service.poke(TAKE_A)).status).toBe("idle");
    expect((await vault.take(TAKE_A)).state).toBe("open");
    await sendAs(rpc, STRANGER, { to: moduleA, data: encodeFunctionData({ abi: ruleModuleAbi, functionName: "poke" }) });
    expect((await vault.take(TAKE_A)).state).toBe("open");

    // the price crosses: the keeper pokes and the vault sells through the committed V1 route
    await tx(world.hbarFeed, encodeFunctionData({ abi: hbarFeedAbi, functionName: "push", args: [4_000_000n] }));
    const heldBefore = await heldWhbar(TAKE_A);
    expect(heldBefore).toBeGreaterThan(0n);
    expect(await service.inspect(TAKE_A)).toMatchObject({ triggered: true, reason: RULE_REASON.priceCross });
    const pass = await keepRuleModules(service, store);
    expect(pass).toEqual({ checked: 1, poked: [TAKE_A], failed: [] });
    expect((await vault.take(TAKE_A)).state).toBe("exited");
    expect(await heldWhbar(TAKE_A)).toBe(0n);
    expect((await store.conditions(TAKE_A)).filter((c) => c.enforcement === "onchain").every((c) => c.status === "triggered")).toBe(true);

    // --- take B: another composition under the SAME approved code hash (a time rule that already passed)
    const b = await service.install(TAKE_B);
    expect(b.status).toBe("installed");
    expect(b.module).not.toBe(moduleA);
    expect(await client.getCode({ address: b.module! })).toBe(await client.getCode({ address: moduleA }));
    expect((await service.poke(TAKE_B)).status).toBe("poked");
    expect((await vault.take(TAKE_B)).state).toBe("exited");
    expect(await heldWhbar(TAKE_B)).toBe(0n);
  }, 120_000);

  it("S4: a module books its own HSS wake-up, the scheduled poke re-arms it, the price cross exits, and the reserve returns to the vault", async () => {
    // the HSS stand-in at 0x16b (a deployed MockScheduleService's code)
    const mock = await deployArtifact(rpc, OWNER, readArtifact(ROOT, "MockScheduleService.sol", "MockScheduleService"), []);
    await rpc.call("anvil_setCode", [HSS, await rpc.call<string>("eth_getCode", [mock, "latest"])]);
    await tx(world.vault, encodeApproveRuleTemplate(world.moduleCodehash, true));

    const chainNow = async (): Promise<number> => Number(BigInt((await rpc.call<{ timestamp: string }>("eth_getBlockByNumber", ["latest", false])).timestamp)) * 1000;
    const advance = async (seconds: number): Promise<void> => {
      await rpc.call("evm_increaseTime", [seconds]);
      await rpc.call("evm_mine", []);
    };
    const clock = createManualClock(await chainNow());
    const hcs = createMockHcsPublisher();
    const sender = createForkSender({ rpc, accountId: "0.0.1001", address: OPERATOR });
    const env = parseEnv({ LIVE_TX: "1", RULE_SCHEDULE_GRACE_SEC: "30" });
    const store = createMemoryRuleStore({ [TAKE_D]: [{ kind: "priceCross", pair: "HBAR/USD", op: "<", level: 0.05 }] });
    const keeper = createScheduleKeeper({ env, network: "testnet", vault: world.vault, rpc: client, store, clock, sender, from: OPERATOR, hcs });
    const policy = createPolicyEngine({
      network: "testnet",
      profile: testProfile(),
      prices: fakePrices(clock),
      catalog: fixtureCatalog("testnet"),
      clock,
      allowedContracts: [world.vault, world.factory],
      decoders: [createTakeVaultDecoder(world.vault), createRuleFactoryDecoder(world.factory)],
    });
    const service = createRuleService({
      env,
      network: "testnet",
      vault: world.vault,
      factory: world.factory,
      rpc: client,
      store,
      policy,
      sender,
      from: OPERATOR,
      scheduler: keeper,
      // the take's check interval (its intake choice): the module books a wake-up every 15 minutes
      checkIntervalFor: async () => 900,
      compile: { feeds: { "HBAR/USD": { address: world.hbarFeed } } },
      root: ROOT,
    });
    const vault = createVaultClient({ env: parseEnv({}), network: "testnet", rpc: client, address: world.vault });
    const bookings = async (): Promise<number> => Number(await client.readContract({ address: HSS, abi: hssAbi, functionName: "count" }));
    const poke = (index: number) => sendAs(rpc, STRANGER, { to: HSS, data: encodeFunctionData({ abi: hssAbi, functionName: "fire", args: [BigInt(index)] }), gas: 8_000_000n });

    // install: the module is deployed and registered; it has no HBAR reserve yet, so the first wake-up is NOT booked
    const installed = await service.install(TAKE_D);
    expect(installed.status).toBe("installed");
    const module = installed.module!;
    expect(installed.steps.find((s) => s.name === "armSchedule")).toMatchObject({ status: "skipped" });
    expect(await bookings()).toBe(0);
    let pass = await keeperPass(keeper);
    expect(pass.failed).toEqual([{ takeId: TAKE_D, error: expect.stringContaining("reserve") }]);
    expect(pass.discrepancies.map((d) => d.kind)).toContain("module_underfunded");

    // the owner funds the module: the next keeper pass finds it never armed and arms it (the module itself calls HSS)
    await setNativeBalance(rpc, module, 10n ** 21n);
    clock.set(await chainNow());
    pass = await keeperPass(keeper);
    expect(pass.recovered).toEqual([{ takeId: TAKE_D, module, action: "arm", dryRun: false, txId: expect.any(String) }]);
    expect(await bookings()).toBe(1);
    const [caller, to, expirySecond, , value, callData] = (await client.readContract({ address: HSS, abi: hssAbi, functionName: "bookingAt", args: [0n] })) as readonly [Address, Address, bigint, bigint, bigint, Hex, boolean, boolean];
    expect(caller).toBe(module); // the payer is the module: the call into 0x16b came from its own frame
    expect(to).toBe(module);
    expect(callData).toBe(encodeFunctionData({ abi: ruleModuleAbi, functionName: "poke" }));
    expect(value).toBe(0n);
    expect(Number(await client.readContract({ address: module, abi: ruleModuleAbi, functionName: "nextPokeAt" }))).toBe(Number(expirySecond));
    expect(hcs.ofType("SCHEDULE_ARMED")).toHaveLength(1);

    // the wake-up arrives (the take's check interval, 900 s): the scheduled poke finds nothing crossed and books the next one by itself
    expect(Number(await client.readContract({ address: module, abi: ruleModuleAbi, functionName: "pokeInterval" }))).toBe(900);
    await advance(901);
    clock.set(await chainNow());
    await tx(world.hbarFeed, encodeFunctionData({ abi: hbarFeedAbi, functionName: "push", args: [10_000_000n] }));
    expect((await poke(0)).status).toBe("0x1");
    expect(await bookings()).toBe(2);
    expect((await vault.take(TAKE_D)).state).toBe("open");
    expect((await keeperPass(keeper)).recovered).toEqual([]); // nothing was missed
    expect(hcs.ofType("SCHEDULE_ARMED")).toHaveLength(2); // the module's own re-arm was observed and published

    // the price crosses before the next wake-up: the scheduled poke exits the take through the committed route and stops scheduling
    await tx(world.hbarFeed, encodeFunctionData({ abi: hbarFeedAbi, functionName: "push", args: [4_000_000n] }));
    await advance(901);
    clock.set(await chainNow());
    await tx(world.hbarFeed, encodeFunctionData({ abi: hbarFeedAbi, functionName: "push", args: [4_000_000n] }));
    expect((await poke(1)).status).toBe("0x1");
    expect((await vault.take(TAKE_D)).state).toBe("exited");
    expect(await bookings()).toBe(2);

    // the take is closed: the keeper takes the module's reserve back to the vault
    const vaultBefore = await client.getBalance({ address: world.vault });
    pass = await keeperPass(keeper);
    expect(pass.reclaimed).toEqual([{ takeId: TAKE_D, module, dryRun: false, txId: expect.any(String) }]);
    expect(await client.getBalance({ address: module })).toBe(0n);
    expect((await client.getBalance({ address: world.vault })) - vaultBefore).toBe(10n ** 21n);
  }, 120_000);

  it("a module from a factory the owner has not approved is refused, and a stale answer never fires a rule", async () => {
    // a second factory: a different FACTORY immutable, so a different module code hash that nobody approved
    const rogueFactory = await deployArtifact(rpc, OWNER, readArtifact(ROOT, "RuleModuleFactory.sol", "RuleModuleFactory"), []);
    const rogue = buildService({ [TAKE_C]: [{ kind: "timeAfter", unix: Math.floor(Date.now() / 1000) - 60 }] }, { factory: rogueFactory });
    const r = await rogue.service.install(TAKE_C);
    expect(r.status).toBe("failed");
    expect(r.error).toContain("approveRuleTemplate");
    const vault = createVaultClient({ env: parseEnv({}), network: "testnet", rpc: client, address: world.vault });
    expect((await vault.take(TAKE_C)).rule).toBeUndefined();

    // the genuine factory, a price rule, then the feed goes stale (anvil time is moved past maxStaleness): nothing fires
    const good = buildService({ [TAKE_C]: [{ kind: "priceCross", pair: "HBAR/USD", op: ">", level: 0.1 }] }, {});
    const installed = await good.service.install(TAKE_C);
    expect(installed.status).toBe("installed");
    expect(await good.service.inspect(TAKE_C)).toMatchObject({ triggered: false });
    await tx(world.hbarFeed, encodeFunctionData({ abi: hbarFeedAbi, functionName: "push", args: [20_000_000n] })); // $0.20 > $0.10, fresh
    expect(await good.service.inspect(TAKE_C)).toMatchObject({ triggered: true });
    await rpc.call("evm_increaseTime", [90_000]); // longer than the default 88,200 s bound
    await rpc.call("evm_mine", []);
    expect(await good.service.inspect(TAKE_C)).toMatchObject({ triggered: false });
    expect((await good.service.poke(TAKE_C)).status).toBe("idle");
    expect((await vault.take(TAKE_C)).state).toBe("open");
  }, 120_000);
});
