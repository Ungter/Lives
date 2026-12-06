import { decodeFunctionData, getAddress, keccak256, type Address, type Hex } from "viem";
import { describe, expect, it, vi } from "vitest";
import { parseEnv } from "../config/env.js";
import type { NativeAction, SendResult, TxSender } from "../executor/types.js";
import { createManualClock } from "../lib/clock.js";
import { createPolicyEngine } from "../policy/index.js";
import { fakePrices, fixtureCatalog, testProfile } from "../policy/fixtures.js";
import { createRuleModuleDecoder, createTakeVaultDecoder } from "../services/decoders.js";
import type { ExecutorPort } from "../shared/ports.js";
import type { ExecutionReport, KillCondition, Plan, TxRequest } from "../shared/schemas.js";
import { takeVaultAbi } from "../vault/abis.js";
import { ruleModuleAbi, ruleModuleFactoryAbi } from "./abis.js";
import { createRuleFactoryDecoder } from "./decoder.js";
import { predictModuleAddress, ruleParamsHash } from "./encode.js";
import { RULE_TEMPLATE_ID, createRuleService, type RuleServiceDeps } from "./service.js";
import { createMemoryRuleStore } from "./store.js";
import { keepRuleModules, withRuleModules } from "./wire.js";

const addr = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const TAKE = `0x${"ab".repeat(32)}` as Hex;
const VAULT = addr(0xa11ce);
const FACTORY = addr(0xfac70);
/** What the factory reports on this fake chain: the init code hash its modules are CREATE2'd from, and their code hash. */
const INIT_HASH = keccak256("0x696e6974");
const MODULE_CODEHASH = keccak256("0x6d6f64756c65");
const POOL = addr(0xb0270);
const HBAR_FEED = getAddress("0x59bC155EB6c6C415fE43255aF66EcF0523c92B4a");
const OPERATOR = addr(0x0b0b);

const CROSS: KillCondition = { kind: "priceCross", pair: "HBAR/USD", op: "<", level: 0.05 };
const EVIDENCE: KillCondition = { kind: "evidence", convictionBelow: 0.3 };
const TIME: KillCondition = { kind: "timeAfter", unix: 1_900_000_000 };
const DRAWDOWN: KillCondition = { kind: "drawdownBelow", bps: 2000 };

type VaultState = "none" | "open" | "exited";

/** A tiny chain: the vault's view of the take, the factory, and the modules the sender "deploys". */
function fakeChain(options: { state?: VaultState; entryComplete?: boolean; approved?: boolean; triggered?: boolean; unpricedRouteToken?: Address; registerLag?: number } = {}) {
  const chain = {
    state: options.state ?? ("open" as VaultState),
    rule: undefined as Address | undefined,
    entryComplete: options.entryComplete ?? true,
    approved: new Set<string>(options.approved === false ? [] : [MODULE_CODEHASH.toLowerCase()]),
    code: new Set<string>(),
    triggered: options.triggered ?? false,
    reason: 16,
    corruptParams: false,
    reads: [] as string[],
    sent: [] as { tx: TxRequest; gas: number }[],
    failNext: undefined as undefined | "revert" | "throw",
    /** takeInfo reads that still miss a settled registerRule (the mirror node trails consensus). */
    lag: 0,
    /** Native transfers (the module's HBAR reserve). */
    native: [] as NativeAction[],
    createdInterval: undefined as number | undefined,
  };
  const rpc = {
    async getCode({ address }: { address: Address }) {
      return chain.code.has(address.toLowerCase()) ? ("0x6080" as Hex) : undefined;
    },
    async readContract(request: { address: Address; abi: unknown; functionName: string; args?: readonly unknown[] }) {
      const target = request.address.toLowerCase();
      chain.reads.push(`${target}:${request.functionName}`);
      if (target === VAULT.toLowerCase()) {
        if (request.functionName === "takeInfo") {
          const status = chain.state === "none" ? 0 : chain.state === "open" ? 1 : 2;
          const stale = chain.lag > 0 && chain.lag-- > 0;
          return [status, (stale ? undefined : chain.rule) ?? addr(0), 1_800_000_000n, 1000n * 10n ** 18n, chain.entryComplete, 0, 1n];
        }
        if (request.functionName === "ruleTemplateApproved") return chain.approved.has(String(request.args?.[0]).toLowerCase());
        if (options.unpricedRouteToken && request.functionName === "routeOf") return [addr(0xad), `${options.unpricedRouteToken}${addr(0x1549).slice(2)}`.toLowerCase(), 200];
        if (options.unpricedRouteToken && request.functionName === "feedOf") {
          const token = String(request.args?.[0]).toLowerCase();
          return [token === options.unpricedRouteToken.toLowerCase() ? addr(0) : addr(0xfeed), 3600, 8, 6];
        }
      }
      if (target === FACTORY.toLowerCase()) {
        if (request.functionName === "moduleCodehash") return MODULE_CODEHASH;
        if (request.functionName === "predict") {
          const [vault, takeId, nodes, pokeInterval] = request.args as unknown as [Address, Hex, never, number];
          return predictModuleAddress({ factory: FACTORY, initCodeHash: INIT_HASH, vault, takeId, nodes, pokeInterval });
        }
      }
      if (request.functionName === "decimals") return 8;
      if (chain.code.has(target)) {
        switch (request.functionName) {
          case "initialized":
            return true;
          case "vault":
            return VAULT;
          case "takeId":
            return TAKE;
          case "paramsHash":
            return chain.corruptParams ? `0x${"00".repeat(32)}` : lastParams.hash;
          case "check":
            return [chain.triggered, chain.reason];
        }
      }
      throw new Error(`unexpected read ${target}:${request.functionName}`);
    },
  };
  const lastParams = { hash: "0x" as Hex };
  const sender: TxSender = {
    accountId: "0.0.1001",
    newTransactionId: () => `0.0.1001@${chain.sent.length + 1}.000000001`,
    async sendEvm(tx, o): Promise<SendResult> {
      chain.sent.push({ tx, gas: o.gas });
      const base = { txId: o.transactionId, balanceChanges: [] };
      if (chain.failNext === "throw") {
        chain.failNext = undefined;
        throw new Error("connection lost");
      }
      if (chain.failNext === "revert") {
        chain.failNext = undefined;
        return { ...base, success: false, status: "CONTRACT_REVERT_EXECUTED" };
      }
      if (tx.target.toLowerCase() === FACTORY.toLowerCase()) {
        const decoded = decodeFunctionData({ abi: ruleModuleFactoryAbi, data: tx.calldata as Hex });
        expect(decoded.functionName).toBe("create");
        const [vault, takeId, nodes, pokeInterval] = decoded.args as unknown as [Address, Hex, never, number];
        const module = predictModuleAddress({ factory: FACTORY, initCodeHash: INIT_HASH, vault, takeId, nodes, pokeInterval });
        lastParams.hash = ruleParamsHash(vault, takeId, nodes, pokeInterval);
        chain.createdInterval = pokeInterval;
        chain.code.add(module.toLowerCase());
      } else if (tx.target.toLowerCase() === VAULT.toLowerCase()) {
        const decoded = decodeFunctionData({ abi: takeVaultAbi, data: tx.calldata as Hex });
        if (decoded.functionName === "registerRule") {
          if (!chain.approved.has(MODULE_CODEHASH.toLowerCase())) return { ...base, success: false, status: "CONTRACT_REVERT_EXECUTED" };
          chain.rule = decoded.args?.[1] as Address;
          chain.lag = options.registerLag ?? 0;
        }
      } else if (decodeFunctionData({ abi: ruleModuleAbi, data: tx.calldata as Hex }).functionName === "poke") {
        chain.state = "exited";
      }
      return { ...base, success: true, status: "SUCCESS" };
    },
    async sendNative(action, o): Promise<SendResult> {
      chain.native.push(action);
        return { txId: o.transactionId, success: true, status: "SUCCESS", balanceChanges: [] };
    },
    async lookup() {
      return undefined;
    },
  };
  return { chain, rpc, sender };
}

function setup(options: { live?: boolean; chain?: Parameters<typeof fakeChain>[0]; conditions?: KillCondition[]; policy?: boolean; allowFactory?: boolean; mirror?: RuleServiceDeps["mirror"]; checkIntervalFor?: RuleServiceDeps["checkIntervalFor"]; horizonDaysFor?: RuleServiceDeps["horizonDaysFor"] } = {}) {
  const fake = fakeChain(options.chain);
  const knownModules = new Set<string>();
  const store = createMemoryRuleStore({ [TAKE]: options.conditions ?? [CROSS, EVIDENCE, TIME] });
  const env = parseEnv({ LIVE_TX: options.live ? "1" : "0", BONZO_LENDING_POOL_TESTNET: POOL });
  const clock = createManualClock(1_800_000_000_000);
  const policy =
    options.policy === false
      ? undefined
      : createPolicyEngine({
          network: "testnet",
          profile: testProfile(),
          prices: fakePrices(clock),
          catalog: fixtureCatalog("testnet"),
          clock,
          allowedContracts: options.allowFactory === false ? [VAULT] : [VAULT, FACTORY],
          decoders: [createTakeVaultDecoder(VAULT), createRuleFactoryDecoder(FACTORY), createRuleModuleDecoder(knownModules)],
        });
  const service = createRuleService({
    env,
    network: "testnet",
    vault: VAULT,
    factory: FACTORY,
    rpc: fake.rpc as never,
    store,
    sender: fake.sender,
    from: OPERATOR,
    ...(policy ? { policy } : {}),
    ...(options.mirror ? { mirror: options.mirror } : {}),
    root: process.cwd(),
    readRetry: { delayMs: 0 },
    knownModules,
    clock,
    ...(options.checkIntervalFor ? { checkIntervalFor: options.checkIntervalFor } : {}),
    ...(options.horizonDaysFor ? { horizonDaysFor: options.horizonDaysFor } : {}),
  });
  return { ...fake, store, service, env, knownModules };
}

describe("RuleService.install", () => {
  it("has nothing to do for a take without kill conditions or only off-chain ones", async () => {
    const empty = setup({ conditions: [] });
    expect((await empty.service.install(TAKE)).status).toBe("none");
    const evidenceOnly = setup({ conditions: [EVIDENCE], live: true });
    const r = await evidenceOnly.service.install(TAKE);
    expect(r.status).toBe("none");
    expect(r.offchain).toEqual([EVIDENCE]);
    expect(evidenceOnly.chain.sent).toEqual([]);
  });

  it("dry run (LIVE_TX unset): plans the module, sends nothing, stores nothing", async () => {
    const t = setup({ live: false });
    const r = await t.service.install(TAKE);
    expect(r.status).toBe("dry_run");
    expect(r.dryRun).toBe(true);
    expect(r.steps.map((s) => [s.name, s.status])).toEqual([
      ["createModule", "simulated"],
      ["registerRule", "simulated"],
      ["fundReserve", "simulated"],
      ["armSchedule", "simulated"],
    ]);
    // the reserve is planned (and policy-checked) but not sent
    expect(r.checkIntervalSec).toBe(3600);
    expect(r.reserve).toMatchObject({ gasPriceSource: "fallback", hbarPerCheck: 2.6 });
    expect(t.chain.native).toEqual([]);
    expect(r.onchain.map((s) => s.kind)).toEqual(["priceCross", "timeAfter"]);
    expect(r.offchain).toEqual([EVIDENCE]);
    expect(r.module).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(r.codehash).toBe(MODULE_CODEHASH);
    expect(t.chain.sent).toEqual([]);
    expect(t.store.modules.size).toBe(0);
    expect((await t.store.conditions(TAKE)).every((c) => c.enforcement === "offchain")).toBe(true);
  });

  it("LIVE_TX=1 with dryRun forced stays a dry run", async () => {
    const t = setup({ live: true });
    const r = await t.service.install(TAKE, { dryRun: true });
    expect(r.status).toBe("dry_run");
    expect(t.chain.sent).toEqual([]);
  });

  it("a dry run works before the vault opened the take (nothing to read on-chain yet)", async () => {
    const t = setup({ live: false, chain: { state: "none" } });
    expect((await t.service.install(TAKE)).status).toBe("dry_run");
  });

  it("live: deploys the module, registers it, records the module and marks only the enforced conditions on-chain", async () => {
    const t = setup({ live: true });
    const r = await t.service.install(TAKE);
    expect(r.status).toBe("installed");
    expect(r.dryRun).toBe(false);
    expect(t.chain.sent.map((s) => s.tx.target)).toEqual([FACTORY, VAULT, r.module]);
    expect(decodeFunctionData({ abi: ruleModuleFactoryAbi, data: t.chain.sent[0]!.tx.calldata as Hex }).functionName).toBe("create");
    expect(decodeFunctionData({ abi: takeVaultAbi, data: t.chain.sent[1]!.tx.calldata as Hex })).toMatchObject({ functionName: "registerRule", args: [TAKE, r.module] });
    // no scheduler wired: the installer funds the reserve from the operator and calls arm() itself
    expect(r.steps.map((s) => [s.name, s.status])).toEqual([
      ["createModule", "settled"],
      ["registerRule", "settled"],
      ["fundReserve", "settled"],
      ["armSchedule", "settled"],
    ]);
    expect(t.chain.native).toEqual([{ kind: "transferHbar", to: r.module, tinybars: r.reserve!.sendTinybar }]);
    expect(decodeFunctionData({ abi: ruleModuleAbi, data: t.chain.sent[2]!.tx.calldata as Hex }).functionName).toBe("arm");
    expect(t.chain.rule).toBe(r.module);

    const row = await t.store.moduleOf(TAKE);
    expect(row).toMatchObject({ address: r.module!.toLowerCase(), takeId: TAKE, codehash: MODULE_CODEHASH, templateId: RULE_TEMPLATE_ID });
    expect(row?.halmosReportUri).toBe("contracts/test/halmos/RuleModule.halmos.t.sol");
    expect(row?.halmosHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    const stored = await t.store.conditions(TAKE);
    expect(stored.map((c) => [c.condition.kind, c.enforcement, c.moduleAddress])).toEqual([
      ["priceCross", "onchain", r.module!.toLowerCase()],
      ["evidence", "offchain", undefined],
      ["timeAfter", "onchain", r.module!.toLowerCase()],
    ]);
  });

  it("is idempotent: a second run finds the rule on the vault and sends nothing", async () => {
    const t = setup({ live: true });
    const first = await t.service.install(TAKE);
    t.chain.sent.length = 0;
    const second = await t.service.install(TAKE);
    expect(second.status).toBe("already_installed");
    expect(second.module).toBe(first.module);
    expect(t.chain.sent).toEqual([]);
  });

  it("a module registered by a run that stopped before recording it is recorded by the next run", async () => {
    const t = setup({ live: true, chain: { registerLag: 100 } });
    const first = await t.service.install(TAKE);
    expect(first.error).toContain("does not report the module");
    expect((await t.store.conditions(TAKE)).every((c) => c.enforcement === "offchain")).toBe(true);
    t.chain.lag = 0;
    t.chain.sent.length = 0;
    const second = await t.service.install(TAKE);
    expect(second.status).toBe("already_installed");
    expect(t.chain.sent).toEqual([]);
    const onchain = (await t.store.conditions(TAKE)).filter((c) => c.enforcement === "onchain");
    expect(onchain.map((c) => c.moduleAddress?.toLowerCase())).toEqual([first.module!.toLowerCase(), first.module!.toLowerCase()]);
  });

  it("an unapproved code hash stops at registration; after the owner approves, a retry skips the deployment", async () => {
    const t = setup({ live: true, chain: { approved: false } });
    const first = await t.service.install(TAKE);
    expect(first.status).toBe("failed");
    expect(first.error).toContain("approveRuleTemplate");
    expect(first.steps.map((s) => s.status)).toEqual(["settled", "failed"]);
    expect(t.chain.sent).toHaveLength(1); // the module was deployed, the registration was not even sent
    expect(t.store.modules.size).toBe(0);
    expect((await t.store.conditions(TAKE)).every((c) => c.enforcement === "offchain")).toBe(true);

    t.chain.approved.add(MODULE_CODEHASH.toLowerCase());
    const second = await t.service.install(TAKE);
    expect(second.status).toBe("installed");
    expect(second.steps.map((s) => s.status)).toEqual(["skipped", "settled", "settled", "settled"]);
    expect(t.chain.sent.map((s) => s.tx.target)).toEqual([FACTORY, VAULT, second.module]);
  });

  it("the module gets the take's check interval: it is in the create call, the params hash and the address", async () => {
    const a = setup({ live: true, checkIntervalFor: async () => 6 * 3600 });
    const ra = await a.service.install(TAKE);
    expect(ra.status).toBe("installed");
    expect(ra.checkIntervalSec).toBe(6 * 3600);
    expect(a.chain.createdInterval).toBe(6 * 3600);
    const b = setup({ live: false, checkIntervalFor: async () => 900 });
    const rb = await b.service.install(TAKE);
    expect(rb.checkIntervalSec).toBe(900);
    expect(rb.module).not.toBe(ra.module);
    expect(rb.paramsHash).not.toBe(ra.paramsHash);
    // the take's interval decides how many checks the reserve pays for (more checks, more HBAR, up to RULE_RESERVE_MAX_HBAR)
    expect(rb.reserve!.checks).toBeGreaterThan(ra.reserve!.checks);
  });

  it("an interval outside the contract's bounds fails the install before anything is sent", async () => {
    const t = setup({ live: true, checkIntervalFor: async () => 60 });
    const r = await t.service.install(TAKE);
    expect(r.status).toBe("failed");
    expect(r.error).toContain("check interval 60s");
    expect(t.chain.sent).toEqual([]);
  });

  it("an unreadable interval falls back to 3600 s", async () => {
    const t = setup({ live: false, checkIntervalFor: async () => Promise.reject(new Error("db down")) });
    expect((await t.service.install(TAKE)).checkIntervalSec).toBe(3600);
  });

  it("the reserve covers the checks until the take's timeAfter deadline, capped by RULE_RESERVE_MAX_HBAR", async () => {
    // TIME fires at 1_900_000_000, now is 1_800_000_000: 100M s of hourly checks is far beyond the 25 HBAR cap
    const t = setup({ live: false });
    const r = await t.service.install(TAKE);
    expect(r.reserve).toMatchObject({ capped: true, horizonSec: 100_000_000, upfrontHbar: 7.24, checksToFund: 6, reserveHbar: 22.84 });
    // a near deadline needs fewer checks than the cap allows
    const near = setup({ live: false, conditions: [CROSS, { kind: "timeAfter", unix: 1_800_000_000 + 3 * 3600 }] });
    expect((await near.service.install(TAKE)).reserve).toMatchObject({ capped: false, checks: 3, checksToFund: 3, reserveHbar: 15.04 });
  });


  it("live needs the take open on the vault; an exited take has nothing to protect", async () => {
    const none = setup({ live: true, chain: { state: "none" } });
    const a = await none.service.install(TAKE);
    expect(a.status).toBe("failed");
    expect(a.error).toContain("not open on the vault");
    expect(none.chain.sent).toEqual([]);
    const exited = setup({ live: true, chain: { state: "exited" } });
    expect((await exited.service.install(TAKE)).status).toBe("not_open");
    expect(exited.chain.sent).toEqual([]);
  });

  it("a drawdown stays off-chain when the vault could not value its holdings at open", async () => {
    const t = setup({ live: true, conditions: [DRAWDOWN, TIME], chain: { entryComplete: false } });
    const r = await t.service.install(TAKE);
    expect(r.onchain.map((s) => s.kind)).toEqual(["timeAfter"]);
    expect(r.offchain).toEqual([DRAWDOWN]);
    expect(r.placements[0]?.reason).toContain("could not value");
  });

  it("re-reads the vault after registerRule until the mirror node shows the module", async () => {
    const t = setup({ live: true, chain: { registerLag: 3 } });
    const r = await t.service.install(TAKE);
    expect(r.status).not.toBe("failed");
    expect(r.steps.find((s) => s.name === "registerRule")?.status).toBe("settled");
    expect(t.chain.lag).toBe(0);
  });

  it("a drawdown stays off-chain when a token on the take's exit routes has no feed on the vault (it would count as a loss)", async () => {
    const t = setup({ live: true, conditions: [DRAWDOWN, TIME], chain: { unpricedRouteToken: addr(0x120f46) } });
    const r = await t.service.install(TAKE);
    expect(r.onchain.map((s) => s.kind)).toEqual(["timeAfter"]);
    expect(r.offchain).toEqual([DRAWDOWN]);
    expect(t.chain.reads).toContain(`${VAULT.toLowerCase()}:feedOf`);
  });

  it("the policy engine gates every call: a factory off the allowlist is denied before anything is sent", async () => {
    const t = setup({ live: true, allowFactory: false });
    const r = await t.service.install(TAKE);
    expect(r.status).toBe("failed");
    expect(r.error).toContain("contract_not_allowed");
    expect(t.chain.sent).toEqual([]);
  });

  it("a reverted deployment stops before registration", async () => {
    const t = setup({ live: true });
    t.chain.failNext = "revert";
    const r = await t.service.install(TAKE);
    expect(r.status).toBe("failed");
    expect(r.error).toContain("CONTRACT_REVERT_EXECUTED");
    expect(t.chain.sent).toHaveLength(1);
    expect(t.store.modules.size).toBe(0);
  });

  it("an uncertain send is reported, never retried blindly, and leaves the store alone", async () => {
    const t = setup({ live: true });
    t.chain.failNext = "throw";
    const r = await t.service.install(TAKE);
    expect(r.status).toBe("failed");
    expect(r.error).toContain("outcome unknown");
    expect(t.chain.sent).toHaveLength(1);
    expect(t.store.modules.size).toBe(0);
  });

  it("refuses a deployed module that does not match the plan", async () => {
    const t = setup({ live: true });
    t.chain.corruptParams = true;
    const r = await t.service.install(TAKE);
    expect(r.status).toBe("failed");
    expect(r.error).toContain("parameters differ");
    expect(t.chain.sent).toHaveLength(1);
    expect(t.chain.rule).toBeUndefined();
  });

  it("simulates the deployment from the operator account and sizes gas from the estimate; a failing simulation sends nothing", async () => {
    const callContract = vi.fn(async () => ({ ok: true as const, result: "0x", gasEstimate: 1_000_000n }));
    const t = setup({ live: true, mirror: { callContract } });
    const r = await t.service.install(TAKE);
    expect(r.status).toBe("installed");
    expect(callContract).toHaveBeenCalledWith(expect.objectContaining({ from: OPERATOR, to: FACTORY, estimate: true }));
    expect(t.chain.sent[0]!.gas).toBe(1_250_000);

    const failing = setup({ live: true, mirror: { callContract: async () => ({ ok: false as const, error: "CONTRACT_REVERT_EXECUTED", detail: "BadNode(0)" }) } });
    const f = await failing.service.install(TAKE);
    expect(f.status).toBe("failed");
    expect(f.error).toContain("BadNode(0)");
    expect(failing.chain.sent).toEqual([]);
  });

  it("works without a policy engine or a sender (dry-run tooling)", async () => {
    const t = setup({ live: false, policy: false });
    expect((await t.service.install(TAKE)).status).toBe("dry_run");
  });
});

describe("RuleService.poke / inspect", () => {
  async function installed(chain: Parameters<typeof fakeChain>[0] = {}) {
    const t = setup({ live: true, chain });
    const r = await t.service.install(TAKE);
    expect(r.status).toBe("installed");
    t.chain.sent.length = 0;
    return { ...t, module: r.module! };
  }

  it("does nothing while the rule has not fired, and says so when the take has no rule", async () => {
    const t = await installed();
    expect(await t.service.poke(TAKE)).toMatchObject({ status: "idle", module: t.module });
    expect(t.chain.sent).toEqual([]);
    const bare = setup({ live: true });
    expect((await bare.service.poke(TAKE)).status).toBe("no_rule");
  });

  it("a fired rule is poked: one call to the module, judged as the vault exit it is, and the conditions are marked triggered", async () => {
    const t = await installed();
    t.chain.triggered = true;
    const r = await t.service.poke(TAKE);
    expect(r).toMatchObject({ status: "poked", module: t.module, reason: 16 });
    expect(t.chain.sent).toHaveLength(1);
    expect(t.chain.sent[0]!.tx.target).toBe(t.module);
    expect(decodeFunctionData({ abi: ruleModuleAbi, data: t.chain.sent[0]!.tx.calldata as Hex }).functionName).toBe("poke");
    expect((await t.store.conditions(TAKE)).filter((c) => c.enforcement === "onchain").every((c) => c.status === "triggered")).toBe(true);
    expect((await t.store.conditions(TAKE)).find((c) => c.condition.kind === "evidence")?.status).toBe("active");
    // the take is out: nothing more to poke
    expect((await t.service.poke(TAKE)).status).toBe("not_open");
  });

  it("a dry run only reports what it would poke", async () => {
    const t = await installed();
    t.chain.triggered = true;
    const r = await t.service.poke(TAKE, { dryRun: true });
    expect(r.status).toBe("dry_run");
    expect(t.chain.sent).toEqual([]);
    expect(await t.service.inspect(TAKE)).toMatchObject({ module: t.module, triggered: true, reason: 16, takeState: "open" });
  });

  it("a reverted poke is a failure and the conditions stay active", async () => {
    const t = await installed();
    t.chain.triggered = true;
    t.chain.failNext = "revert";
    const r = await t.service.poke(TAKE);
    expect(r.status).toBe("failed");
    expect((await t.store.conditions(TAKE)).every((c) => c.status === "active")).toBe(true);
  });
});

describe("withRuleModules / keeper", () => {
  const report = (status: ExecutionReport["status"]): ExecutionReport => ({ status }) as ExecutionReport;
  const executorFor = (status: ExecutionReport["status"]) => {
    const executePlan = vi.fn(async () => report(status));
    return { executePlan, exitTake: vi.fn(), status: vi.fn() } as unknown as ExecutorPort & { executePlan: typeof executePlan };
  };
  const plan = {} as Plan;

  it("installs after the take opens, passes the report through, and forces dry when the plan run was dry", async () => {
    const install = vi.fn(async () => ({ status: "installed" }) as never);
    const inner = executorFor("open");
    const wrapped = withRuleModules(inner, { install });
    await expect(wrapped.executePlan(TAKE, plan, { dryRun: false })).resolves.toEqual(report("open"));
    expect(install).toHaveBeenLastCalledWith(TAKE, { dryRun: undefined });
    await wrapped.executePlan(TAKE, plan, { dryRun: true });
    expect(install).toHaveBeenLastCalledWith(TAKE, { dryRun: true });
    expect(wrapped.exitTake).toBe(inner.exitTake);
  });

  it("does not install for a take that did not open, and never fails the take when the install fails or throws", async () => {
    const install = vi.fn(async () => ({ status: "failed", error: "x" }) as never);
    await withRuleModules(executorFor("rejected"), { install }).executePlan(TAKE, plan, {});
    expect(install).not.toHaveBeenCalled();
    await expect(withRuleModules(executorFor("partial"), { install }).executePlan(TAKE, plan, {})).resolves.toEqual(report("partial"));
    expect(install).toHaveBeenCalledTimes(1);
    const throwing = vi.fn(async () => {
      throw new Error("rpc down");
    });
    await expect(withRuleModules(executorFor("open"), { install: throwing }).executePlan(TAKE, plan, {})).resolves.toEqual(report("open"));
  });

  it("the keeper checks every open module and pokes the ones that fired", async () => {
    const t = setup({ live: true });
    const first = await t.service.install(TAKE);
    expect(first.status).toBe("installed");
    t.chain.sent.length = 0;
    const idle = await keepRuleModules(t.service, t.store);
    expect(idle).toEqual({ checked: 1, poked: [], failed: [] });
    t.chain.triggered = true;
    const fired = await keepRuleModules(t.service, t.store);
    expect(fired).toEqual({ checked: 1, poked: [TAKE], failed: [] });
    expect(t.chain.sent).toHaveLength(1);
    const broken = await keepRuleModules({ poke: async () => Promise.reject(new Error("boom")) }, t.store);
    expect(broken.failed).toEqual([{ takeId: TAKE, error: "boom" }]);
  });
});
