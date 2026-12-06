import { decodeFunctionData, getAddress, keccak256, type Address, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { parseEnv } from "../config/env.js";
import type { SendResult, TxSender } from "../executor/types.js";
import { createMockHcsPublisher } from "../hcs/index.js";
import type { Leg, KillCondition, TxRequest } from "../shared/schemas.js";
import { takeVaultAbi } from "../vault/abis.js";
import type { VaultDeleverageRoute } from "../vault/encode.js";
import { ruleModuleAbi, ruleModuleFactoryAbi } from "./abis.js";
import { deleverageIntentFor, effectiveRiskDial } from "./deleverage.js";
import { predictModuleAddress, ruleParamsHash } from "./encode.js";
import { DELEVERAGE_TEMPLATE_ID, RULE_TEMPLATE_ID, createRuleService, type DeleverageConfig } from "./service.js";
import { createMemoryRuleStore } from "./store.js";

const addr = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const TAKE = `0x${"cd".repeat(32)}` as Hex;
const VAULT = addr(0xa11ce);
const FACTORY = addr(0xfac70);
const DFACTORY = addr(0xdfac70);
const POOL = addr(0xb0270);
const EXECUTOR = addr(0xe0e0);
const USDC = addr(0x1549);
const WHBAR = addr(0x3ad2);
const INIT_HASH = keccak256("0x696e6974");
const DELEVERAGE_CODEHASH = keccak256("0x64656c65");
const PLAIN_CODEHASH = keccak256("0x706c61696e");

const HEALTH: KillCondition = { kind: "healthFactorBelow", market: "bonzo", level: 1.2 };
const TIME: KillCondition = { kind: "timeAfter", unix: 1_900_000_000 };
const ROUTE: VaultDeleverageRoute = {
  debtAsset: USDC,
  collateralAsset: WHBAR,
  maxRepay: 320_000_000n,
  targetHealthFactor: 14n * 10n ** 17n,
  maxSlippageBps: 300,
  via: addr(0),
};

const leg = (venue: Leg["venue"], action: string, asset: string, extra: Partial<Leg> = {}): Leg => ({
  id: `${venue}-${action}`,
  venue,
  action,
  asset,
  weight: 0.5,
  reason: "r",
  gainsIfRight: "g",
  stepIds: [],
  status: "planned",
  ...extra,
});

describe("deleverageIntentFor", () => {
  const borrowLeg = leg("bonzo", "borrow", "USDC");
  const supplyLeg = leg("bonzo", "supply", "HBAR");

  it("needs risk dial 3 and a Bonzo leg", () => {
    expect(deleverageIntentFor({ legs: [supplyLeg, borrowLeg] }, { riskDial: 3 })).toMatchObject({ debtAsset: "USDC", collateralAsset: "HBAR", targetHealthFactor: 1.5 });
    expect(deleverageIntentFor({ legs: [supplyLeg, borrowLeg] }, { riskDial: 2 })).toBeUndefined();
    expect(deleverageIntentFor({ legs: [leg("saucerswap_v1", "swap", "HBAR")] }, { riskDial: 3 })).toBeUndefined();
    expect(deleverageIntentFor({ legs: [] }, { riskDial: 3 })).toBeUndefined();
  });

  it("the take's dial override wins over the profile's, both ways", () => {
    expect(effectiveRiskDial({ riskDialOverride: 3 }, { riskDial: 1 })).toBe(3);
    expect(deleverageIntentFor({ legs: [borrowLeg], riskDialOverride: 3 }, { riskDial: 1 })).toBeDefined();
    expect(deleverageIntentFor({ legs: [borrowLeg], riskDialOverride: 1 }, { riskDial: 3 })).toBeUndefined();
  });

  it("takes the assets from the legs, with USDC / HBAR as defaults, and carries the options", () => {
    expect(deleverageIntentFor({ legs: [leg("bonzo", "borrow", "SAUCE"), leg("bonzo", "supply", "WHBAR")] }, { riskDial: 3 })).toMatchObject({ debtAsset: "SAUCE", collateralAsset: "WHBAR" });
    expect(deleverageIntentFor({ legs: [leg("bonzo", "lend", "HBAR")] }, { riskDial: 3 }, { targetHealthFactor: 1.6, slippageBps: 250 })).toEqual({
      debtAsset: "USDC",
      collateralAsset: "HBAR",
      targetHealthFactor: 1.6,
      slippageBps: 250,
    });
  });

  it("ignores failed legs and refuses a position whose debt and collateral are the same asset", () => {
    expect(deleverageIntentFor({ legs: [leg("bonzo", "borrow", "USDC", { status: "failed" })] }, { riskDial: 3 })).toBeUndefined();
    expect(deleverageIntentFor({ legs: [leg("bonzo", "borrow", "USDC"), leg("bonzo", "supply", "USDC")] }, { riskDial: 3 })).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------
// The installer and the poke, over a fake chain that knows both factories
// ---------------------------------------------------------------------------------------------

interface Chain {
  state: "open" | "exited";
  rule?: Address;
  route?: VaultDeleverageRoute;
  ruleApproved: Set<string>;
  deleverageApproved: Set<string>;
  executor?: Address;
  code: Set<string>;
  triggered: boolean;
  reason: number;
  /** What the next poke does on the vault: a deleverage, or the vault's fallback exit. */
  pokeOutcome: "deleveraged" | "fallback";
  hf: bigint;
  hfAfterPoke: bigint;
  events: { deleveraged: unknown[]; failed: unknown[] };
  block: bigint;
  sent: TxRequest[];
}

function fakeChain(overrides: Partial<Chain> = {}) {
  const chain: Chain = {
    state: "open",
    ruleApproved: new Set([DELEVERAGE_CODEHASH.toLowerCase(), PLAIN_CODEHASH.toLowerCase()]),
    deleverageApproved: new Set([DELEVERAGE_CODEHASH.toLowerCase()]),
    executor: EXECUTOR,
    code: new Set(),
    triggered: false,
    reason: 17,
    pokeOutcome: "deleveraged",
    hf: 1_071n * 10n ** 15n,
    hfAfterPoke: 1_489n * 10n ** 15n,
    events: { deleveraged: [], failed: [] },
    block: 100n,
    sent: [],
    ...overrides,
  };
  const params = { hash: "0x" as Hex };
  /** Module address -> the code hash its factory produces. */
  const hashOf = new Map<string, Hex>();
  const rpc = {
    async getBlockNumber() {
      return chain.block;
    },
    async getContractEvents(q: { eventName: string }) {
      return q.eventName === "Deleveraged" ? chain.events.deleveraged : chain.events.failed;
    },
    async getCode({ address }: { address: Address }) {
      return chain.code.has(address.toLowerCase()) ? ("0x6080" as Hex) : undefined;
    },
    async readContract(request: { address: Address; functionName: string; args?: readonly unknown[] }) {
      const target = request.address.toLowerCase();
      if (target === VAULT.toLowerCase()) {
        switch (request.functionName) {
          case "takeInfo":
            return [chain.state === "open" ? 1 : 2, chain.rule ?? addr(0), 1_800_000_000n, 10n ** 21n, true, 0, 1n];
          case "ruleTemplateApproved":
            return chain.ruleApproved.has(String(request.args?.[0]).toLowerCase());
          case "deleverageTemplateApproved":
            return chain.deleverageApproved.has(String(request.args?.[0]).toLowerCase());
          case "flashExecutor":
            return chain.executor ?? addr(0);
          case "deleverageOf":
            return chain.route ? [true, chain.route] : [false, { ...ROUTE, maxRepay: 0n }];
        }
      }
      if (target === POOL.toLowerCase() && request.functionName === "getUserAccountData") {
        return [0n, 0n, 0n, 7_500n, 6_500n, chain.state === "exited" || chain.pokeOutcome === "fallback" ? 2n ** 256n - 1n : chain.sent.some((t) => decodes(t, "poke")) ? chain.hfAfterPoke : chain.hf];
      }
      for (const [factory, hash] of [[FACTORY, PLAIN_CODEHASH], [DFACTORY, DELEVERAGE_CODEHASH]] as const) {
        if (target === factory.toLowerCase()) {
          if (request.functionName === "moduleCodehash") return hash;
          if (request.functionName === "predict") {
            const [vault, takeId, nodes, pokeInterval] = request.args as unknown as [Address, Hex, never, number];
            return predictModuleAddress({ factory, initCodeHash: INIT_HASH, vault, takeId, nodes, pokeInterval });
          }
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
            return params.hash;
          case "check":
            return [chain.triggered, chain.reason];
        }
      }
      throw new Error(`unexpected read ${target}:${request.functionName}`);
    },
  };
  const decodes = (tx: TxRequest, name: string): boolean => {
    try {
      return decodeFunctionData({ abi: ruleModuleAbi, data: tx.calldata as Hex }).functionName === name;
    } catch {
      return false;
    }
  };
  const sender: TxSender = {
    accountId: "0.0.1001",
    newTransactionId: () => `0.0.1001@${chain.sent.length + 1}.000000001`,
    async sendEvm(tx, o): Promise<SendResult> {
      chain.sent.push(tx);
      const base = { txId: o.transactionId, balanceChanges: [] };
      const target = tx.target.toLowerCase();
      if (target === FACTORY.toLowerCase() || target === DFACTORY.toLowerCase()) {
        const [vault, takeId, nodes, pokeInterval] = decodeFunctionData({ abi: ruleModuleFactoryAbi, data: tx.calldata as Hex }).args as unknown as [Address, Hex, never, number];
        const factory = target === FACTORY.toLowerCase() ? FACTORY : DFACTORY;
        params.hash = ruleParamsHash(vault, takeId, nodes, pokeInterval);
        const module = predictModuleAddress({ factory, initCodeHash: INIT_HASH, vault, takeId, nodes, pokeInterval }).toLowerCase();
        chain.code.add(module);
        hashOf.set(module, factory === DFACTORY ? DELEVERAGE_CODEHASH : PLAIN_CODEHASH);
      } else if (target === VAULT.toLowerCase()) {
        const d = decodeFunctionData({ abi: takeVaultAbi, data: tx.calldata as Hex });
        if (d.functionName === "setDeleverageRoute") chain.route = d.args?.[1] as VaultDeleverageRoute;
        if (d.functionName === "registerRule") {
          const module = d.args?.[1] as Address;
          const hash = hashOf.get(module.toLowerCase()) ?? PLAIN_CODEHASH;
          // the vault demands a committed route for a deleverage-capable module (and both approvals)
          if (!chain.ruleApproved.has(hash.toLowerCase()) || (chain.deleverageApproved.has(hash.toLowerCase()) && !chain.route)) return { ...base, success: false, status: "CONTRACT_REVERT_EXECUTED" };
          chain.rule = module;
        }
      } else if (decodes(tx, "poke")) {
        if (chain.pokeOutcome === "deleveraged") chain.events.deleveraged = [{ args: { takeId: TAKE, reason: 20, caller: tx.target, repaid: 320_000_000n, collateralSold: 404_404_041_250n, minOut: 320_288_001n } }];
        else {
          chain.events.failed = [{ args: { takeId: TAKE, reason: "0x08c379a0" } }];
          chain.state = "exited";
        }
      }
      return { ...base, success: true, status: "SUCCESS" };
    },
    async sendNative(_action, o): Promise<SendResult> {
      // the module's HBAR reserve (operator -> module)
      return { txId: o.transactionId, success: true, status: "SUCCESS", balanceChanges: [] };
    },
    async lookup() {
      return undefined;
    },
  };
  return { chain, rpc, sender };
}

function setup(options: { live?: boolean; chain?: Partial<Chain>; conditions?: KillCondition[]; deleverage?: Partial<DeleverageConfig> | false; sizeFails?: boolean } = {}) {
  const fake = fakeChain(options.chain);
  const store = createMemoryRuleStore({ [TAKE]: options.conditions ?? [HEALTH, TIME] });
  const hcs = createMockHcsPublisher();
  const config: DeleverageConfig | undefined =
    options.deleverage === false
      ? undefined
      : {
          factory: DFACTORY,
          intent: async () => ({ debtAsset: "USDC", collateralAsset: "HBAR", targetHealthFactor: 1.4, slippageBps: 300 }),
          plan: async () => {
            if (options.sizeFails) throw new Error("the vault has no debt to deleverage");
            return ROUTE;
          },
          ...options.deleverage,
        };
  const service = createRuleService({
    env: parseEnv({ LIVE_TX: options.live ? "1" : "0", BONZO_LENDING_POOL_TESTNET: POOL }),
    network: "testnet",
    vault: VAULT,
    factory: FACTORY,
    rpc: fake.rpc as never,
    store,
    sender: fake.sender,
    hcs,
    from: addr(0x0b0b),
    ...(config ? { deleverage: config } : {}),
    root: process.cwd(),
  });
  return { ...fake, store, hcs, service };
}

describe("RuleService.install: the deleverage variant", () => {
  it("dry run: plans the deleverage module and its route, sends nothing", async () => {
    const t = setup();
    const r = await t.service.install(TAKE);
    expect(r.status).toBe("dry_run");
    expect(r.variant).toBe("deleverage");
    expect(r.route).toEqual(ROUTE);
    expect(r.codehash).toBe(DELEVERAGE_CODEHASH);
    expect(r.steps.map((s) => [s.name, s.status])).toEqual([
      ["createModule", "simulated"],
      ["setDeleverageRoute", "simulated"],
      ["registerRule", "simulated"],
      ["fundReserve", "simulated"],
      ["armSchedule", "simulated"],
    ]);
    expect(r.steps[0]!.tx.target).toBe(DFACTORY);
    expect(t.chain.sent).toEqual([]);
    expect(t.store.modules.size).toBe(0);
  });

  it("live: deploys from the deleverage factory, commits the route BEFORE registering, and records the deleverage template", async () => {
    const t = setup({ live: true });
    const r = await t.service.install(TAKE);
    expect(r.status).toBe("installed");
    expect(t.chain.sent.map((s) => s.target)).toEqual([DFACTORY, VAULT, VAULT, r.module]); // + arm() after the reserve transfer
    expect(decodeFunctionData({ abi: takeVaultAbi, data: t.chain.sent[1]!.calldata as Hex })).toMatchObject({ functionName: "setDeleverageRoute", args: [TAKE, ROUTE] });
    expect(decodeFunctionData({ abi: takeVaultAbi, data: t.chain.sent[2]!.calldata as Hex }).functionName).toBe("registerRule");
    expect(t.chain.route).toEqual(ROUTE);
    expect(t.chain.rule).toBe(r.module);
    expect(await t.store.moduleOf(TAKE)).toMatchObject({ templateId: DELEVERAGE_TEMPLATE_ID, codehash: DELEVERAGE_CODEHASH });
  });

  it("a retry after the route was committed skips that step", async () => {
    const t = setup({ live: true, chain: { route: ROUTE } });
    const r = await t.service.install(TAKE);
    expect(r.status).toBe("installed");
    expect(r.steps.map((s) => s.status).slice(0, 3)).toEqual(["settled", "skipped", "settled"]);
    expect(t.chain.sent.map((s) => s.target)).toEqual([DFACTORY, VAULT, r.module]);
  });

  it("a take that does not qualify, or has no health-factor rule on-chain, keeps the plain exit module", async () => {
    const none = await setup({ deleverage: { intent: async () => undefined } }).service.install(TAKE);
    expect(none.variant).toBe("exit");
    expect(none.route).toBeUndefined();
    expect(none.steps.map((s) => s.name)).toEqual(["createModule", "registerRule", "fundReserve", "armSchedule"]);
    expect(none.steps[0]!.tx.target).toBe(FACTORY);
    const noHealth = await setup({ conditions: [TIME] }).service.install(TAKE);
    expect(noHealth.variant).toBe("exit");
    const off = await setup({ deleverage: false }).service.install(TAKE);
    expect(off.variant).toBe("exit");
    expect(off.codehash).toBe(PLAIN_CODEHASH);
  });

  it("a route that cannot be sized falls back to the exit module and says why", async () => {
    const t = setup({ live: true, sizeFails: true });
    const r = await t.service.install(TAKE);
    expect(r.status).toBe("installed");
    expect(r.variant).toBe("exit");
    expect(r.deleverageSkipped).toContain("no debt");
    expect(await t.store.moduleOf(TAKE)).toMatchObject({ templateId: RULE_TEMPLATE_ID });
  });

  it("names the missing owner approval or executor instead of sending a registration that would revert", async () => {
    const noApproval = setup({ live: true, chain: { deleverageApproved: new Set() } });
    const a = await noApproval.service.install(TAKE);
    expect(a.status).toBe("failed");
    expect(a.error).toContain("approveDeleverageTemplate");
    expect(noApproval.chain.sent.map((s) => s.target)).toEqual([DFACTORY, VAULT]); // module + route were sent, the registration was not

    const noExecutor = setup({ live: true, chain: { executor: undefined } });
    const b = await noExecutor.service.install(TAKE);
    expect(b.status).toBe("failed");
    expect(b.error).toContain("setFlashExecutor");
  });
});

describe("RuleService.poke: a health-factor trigger deleverages", () => {
  async function installed(chain: Partial<Chain> = {}) {
    const t = setup({ live: true, chain: { triggered: true, ...chain } });
    // The fake needs the planned nodes to tell which factory a module came from.
    const r = await t.service.install(TAKE);
    expect(r.status).toBe("installed");
    t.chain.sent.length = 0;
    return { t, r };
  }

  it("dry run reports the deleverage action and sends nothing", async () => {
    const t = setup({ live: false, chain: { triggered: true, rule: addr(0xaaaa), code: new Set([addr(0xaaaa).toLowerCase()]) } });
    await t.store.upsertModule({ address: addr(0xaaaa).toLowerCase(), takeId: TAKE, codehash: DELEVERAGE_CODEHASH, templateId: DELEVERAGE_TEMPLATE_ID });
    const r = await t.service.poke(TAKE);
    expect(r).toMatchObject({ status: "dry_run", action: "deleverage", reason: 17 });
    expect(t.chain.sent).toEqual([]);
  });

  it("live: pokes, reads what the vault did and publishes FLASH_EXECUTED with the take id; the take stays open and the rule watching", async () => {
    const { t, r } = await installed();
    const poked = await t.service.poke(TAKE);
    expect(poked.status).toBe("poked");
    expect(poked.action).toBe("deleverage");
    expect(poked.outcome).toMatchObject({ kind: "deleveraged", repaid: 320_000_000n });
    expect(t.chain.sent.map((s) => s.target)).toEqual([r.module]);
    expect(t.chain.state).toBe("open");
    expect((await t.store.conditions(TAKE)).some((c) => c.status === "triggered")).toBe(false);

    const [env] = t.hcs.ofType("FLASH_EXECUTED");
    expect(env?.takeId).toBe(TAKE);
    expect(env?.body).toMatchObject({ strategy: "deleverage", trigger: "ruleModule", module: r.module, fallbackExit: false, repaid: "320000000" });
    expect(env?.body).toMatchObject({ hfBefore: expect.closeTo(1.071, 3), hfAfter: expect.closeTo(1.489, 3) });
  });

  it("when the vault fell back to the full exit, FLASH_EXECUTED says so and the conditions are marked triggered", async () => {
    const { t } = await installed({ pokeOutcome: "fallback" });
    const poked = await t.service.poke(TAKE);
    expect(poked.status).toBe("poked");
    expect(poked.outcome).toEqual({ kind: "fallback_exit", reason: "0x08c379a0" });
    expect(t.hcs.ofType("FLASH_EXECUTED")[0]?.body).toMatchObject({ fallbackExit: true });
    expect((await t.store.conditions(TAKE)).some((c) => c.status === "triggered")).toBe(true);
  });

  it("another trigger of the same module (time) is an exit, not a deleverage", async () => {
    const { t } = await installed({ reason: 18 });
    const poked = await t.service.poke(TAKE);
    expect(poked.action).toBe("exit");
    expect(t.hcs.ofType("FLASH_EXECUTED")).toHaveLength(0);
  });

  it("the plain module's health trigger stays an exit", async () => {
    const t = setup({ live: true, deleverage: false, chain: { triggered: true } });
    await t.service.install(TAKE);
    const poked = await t.service.poke(TAKE);
    expect(poked.action).toBe("exit");
  });
});
