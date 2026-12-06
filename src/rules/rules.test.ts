import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as fc from "fast-check";
import { decodeFunctionData, getAddress, keccak256, toFunctionSelector, zeroAddress, type Address, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { createManualClock } from "../lib/clock.js";
import { createPolicyEngine } from "../policy/index.js";
import { fakePrices, fixtureCatalog, testProfile } from "../policy/fixtures.js";
import { KillConditionSchema, type KillCondition } from "../shared/schemas.js";
import { createTakeVaultDecoder } from "../services/decoders.js";
import { encodeExit, encodeWithdraw } from "../vault/encode.js";
import { ruleModuleAbi, ruleModuleFactoryAbi } from "./abis.js";
import { RuleArtifactsMissingError, approvedRuleHashes, fillImmutables, readRuleArtifacts, ruleArtifactsAvailable } from "./artifacts.js";
import { DEFAULT_MAX_STALENESS_SEC, compileKillConditions, healthLevelWad, levelToRaw } from "./compile.js";
import { createRuleFactoryDecoder } from "./decoder.js";
import {
  encodeArm,
  encodeCreateModule,
  encodeInitialize,
  encodePoke,
  encodeReclaim,
  encodeRegisterRule,
  moduleInitCode,
  predictImplementationAddress,
  predictModuleAddress,
  ruleParamsHash,
} from "./encode.js";
import {
  MAX_ANSWER,
  MAX_RULE_NODES,
  RULE_KIND,
  RULE_REASON,
  RuleTreeError,
  buildNodes,
  decodeNodes,
  describeTree,
  nodeCountOf,
  treeFor,
  validateNodes,
  type PrimitiveSpec,
  type RuleNode,
  type RuleTree,
} from "./spec.js";

const addr = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const TAKE = `0x${"00".repeat(31)}01` as Hex;
const VAULT = addr(0xa11ce);
const FEED = addr(0xfeed01);
const FEED2 = addr(0xfeed02);
const POOL = addr(0xb0270);

// ---------------------------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------------------------

const addressArb = fc.integer({ min: 1, max: 2 ** 31 }).map((n) => addr(n));
const primitiveArb: fc.Arbitrary<PrimitiveSpec> = fc.oneof(
  fc.record({
    kind: fc.constant("priceCross" as const),
    pair: fc.constant("HBAR/USD"),
    feed: addressArb,
    op: fc.constantFrom("<" as const, ">" as const),
    level: fc.bigInt({ min: 1n, max: MAX_ANSWER }),
    feedDecimals: fc.integer({ min: 0, max: 18 }),
    maxStalenessSec: fc.integer({ min: 1, max: 2 ** 32 - 1 }),
    secondary: fc.option(fc.record({ feed: addressArb, decimals: fc.integer({ min: 0, max: 18 }), maxDeviationBps: fc.integer({ min: 1, max: 10_000 }) }), { nil: undefined }),
  }),
  fc.record({ kind: fc.constant("healthFactorBelow" as const), market: fc.constant("HBAR"), pool: addressArb, levelWad: fc.bigInt({ min: 1n, max: 2n ** 128n - 1n }) }),
  fc.record({ kind: fc.constant("timeAfter" as const), unix: fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }) }),
  fc.record({ kind: fc.constant("drawdownBelow" as const), bps: fc.integer({ min: 1, max: 10_000 }) }),
).map((p) => (p.kind === "priceCross" && p.secondary === undefined ? (({ secondary: _s, ...rest }) => rest)(p) : p) as PrimitiveSpec);

const treeArb: fc.Arbitrary<RuleTree> = fc
  .letrec<{ tree: RuleTree }>((tie) => ({
    tree: fc.oneof(
      { depthSize: "small", withCrossShrink: true },
      primitiveArb,
      fc.record({ kind: fc.constantFrom("anyOf" as const, "allOf" as const), children: fc.array(tie("tree"), { minLength: 1, maxLength: 4 }) }),
    ),
  }))
  .tree.filter((t) => nodeCountOf(t) <= MAX_RULE_NODES);

const conditionArb: fc.Arbitrary<KillCondition> = fc.oneof(
  fc.record({
    kind: fc.constant("priceCross" as const),
    pair: fc.constantFrom("HBAR/USD", "BTC/USD", "ETH/USD", "USDC/USD", "SAUCE/USD", "HBARX/USD", "WHBAR/USD"),
    op: fc.constantFrom("<" as const, ">" as const),
    level: fc.double({ min: 1e-12, max: 1e9, noNaN: true }),
  }),
  fc.record({ kind: fc.constant("healthFactorBelow" as const), market: fc.constantFrom("HBAR", "USDC"), level: fc.double({ min: 0.5, max: 5, noNaN: true }) }),
  fc.record({ kind: fc.constant("timeAfter" as const), unix: fc.integer({ min: 1, max: 4_000_000_000 }) }),
  fc.record({ kind: fc.constant("drawdownBelow" as const), bps: fc.integer({ min: 1, max: 10_000 }) }),
  fc.record({ kind: fc.constant("evidence" as const), convictionBelow: fc.double({ min: 0, max: 1, noNaN: true }) }),
);

// ---------------------------------------------------------------------------------------------
// ABI and encoders
// ---------------------------------------------------------------------------------------------

describe("ABI matches the contracts", () => {
  const artifact = (file: string, name: string): { abi: { type: string; name?: string; inputs?: { type: string; components?: unknown[] }[] }[] } | undefined => {
    const path = join(process.cwd(), "contracts", "out", file, `${name}.json`);
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
  };
  function canonical(i: { type: string; components?: unknown[] }): string {
    return i.type.startsWith("tuple") ? `(${((i.components ?? []) as { type: string; components?: unknown[] }[]).map(canonical).join(",")})${i.type.slice(5)}` : i.type;
  }
  const signatures = (abi: readonly unknown[], type: "function" | "event" | "error"): string[] =>
    (abi as { type: string; name?: string; inputs?: { type: string; components?: unknown[] }[] }[])
      .filter((i) => i.type === type)
      .map((i) => `${i.name}(${(i.inputs ?? []).map(canonical).join(",")})`);

  it.each([
    ["RuleModule.sol", "RuleModule", ruleModuleAbi],
    ["RuleModuleFactory.sol", "RuleModuleFactory", ruleModuleFactoryAbi],
  ] as const)("%s: every function, event and error we use exists with the same signature", (file, name, abi) => {
    const built = artifact(file, name);
    if (!built) return; // contracts/out is not built (npm run contracts:build)
    for (const type of ["function", "event", "error"] as const) {
      const onChain = new Set(signatures(built.abi, type));
      for (const sig of signatures(abi, type)) expect(onChain.has(sig), `${name} has no ${type} ${sig}`).toBe(true);
    }
  });

  it("the factory create selector is the one forge reports", () => {
    // create(address,bytes32,(uint8,uint8,uint8,uint8,uint16,uint32,uint16,address,address,uint256)[],uint32)
    expect(toFunctionSelector(ruleModuleFactoryAbi.find((i) => i.type === "function" && i.name === "create")!)).toBe("0x4bd418f1");
  });
});

describe("golden vectors shared with contracts/test/RuleModule.t.sol", () => {
  const tree: RuleTree = {
    kind: "anyOf",
    children: [
      { kind: "priceCross", pair: "HBAR/USD", feed: addr(0xfeed01), op: "<", level: 5_000_000n, feedDecimals: 8, maxStalenessSec: 3600, secondary: { feed: addr(0xfeed02), decimals: 6, maxDeviationBps: 150 } },
      { kind: "timeAfter", unix: 1_800_000_000 },
      { kind: "drawdownBelow", bps: 2000 },
    ],
  };

  it("paramsHash equals RuleModuleFactory.paramsHashOf (the check interval is part of it)", () => {
    expect(ruleParamsHash(addr(0xa11ce), `0x${"00".repeat(31)}01`, buildNodes(tree), 3600)).toBe("0xd9d722daee0a9b2fc2347089d7bd8ba2749e8265e2c1d5fed9ab094d2ed2d3b9");
    expect(ruleParamsHash(addr(0xa11ce), `0x${"00".repeat(31)}01`, buildNodes(tree), 900)).not.toBe("0xd9d722daee0a9b2fc2347089d7bd8ba2749e8265e2c1d5fed9ab094d2ed2d3b9");
  });

  it("the module init code is the creation bytecode plus the ABI-encoded factory (no proxy)", () => {
    expect(moduleInitCode("0x6080", addr(0xfac70))).toBe(`0x6080${"00".repeat(12)}${"00".repeat(17)}0fac70`.toLowerCase());
  });
});

describe("encoders", () => {
  const nodes = buildNodes({ kind: "anyOf", children: [{ kind: "timeAfter", unix: 1_800_000_000 }, { kind: "drawdownBelow", bps: 500 }] });

  it("create / initialize / poke round-trip through the ABI", () => {
    const create = decodeFunctionData({ abi: ruleModuleFactoryAbi, data: encodeCreateModule(VAULT, TAKE, nodes, 900) });
    expect(create.functionName).toBe("create");
    expect(create.args?.[0]).toBe(VAULT);
    expect(create.args?.[1]).toBe(TAKE);
    expect((create.args?.[2] as RuleNode[]).map((n) => ({ ...n }))).toEqual(nodes.map((n) => ({ ...n, source: getAddress(n.source), secondary: getAddress(n.secondary) })));
    expect(create.args?.[3]).toBe(900);
    const init = decodeFunctionData({ abi: ruleModuleAbi, data: encodeInitialize(VAULT, TAKE, nodes, 86_400) });
    expect(init.functionName).toBe("initialize");
    expect(init.args?.[3]).toBe(86_400);
    expect(decodeFunctionData({ abi: ruleModuleAbi, data: encodePoke() }).functionName).toBe("poke");
  });

  it("registerRule is the vault's", () => {
    expect(decodeFunctionData({ abi: ruleModuleAbi.concat([]) as never, data: encodePoke() }).functionName).toBe("poke");
    expect(encodeRegisterRule(TAKE, addr(0xc10e)).slice(0, 10)).toBe(toFunctionSelector("registerRule(bytes32,address)"));
  });

  it("the predicted address follows CREATE2 over the module init code and the params hash", () => {
    const factory = addr(0xfac70);
    const initCodeHash = keccak256("0x6080");
    const a = predictModuleAddress({ factory, initCodeHash, vault: VAULT, takeId: TAKE, nodes, pokeInterval: 3600 });
    const b = predictModuleAddress({ factory, initCodeHash, vault: VAULT, takeId: TAKE, nodes: [...nodes].reverse(), pokeInterval: 3600 });
    const c = predictModuleAddress({ factory, initCodeHash, vault: VAULT, takeId: `0x${"00".repeat(31)}02`, nodes, pokeInterval: 3600 });
    const d = predictModuleAddress({ factory, initCodeHash: keccak256("0x6081"), vault: VAULT, takeId: TAKE, nodes, pokeInterval: 3600 });
    const e = predictModuleAddress({ factory, initCodeHash, vault: VAULT, takeId: TAKE, nodes, pokeInterval: 900 });
    expect(new Set([a, b, c, d, e]).size).toBe(5);
    expect(predictModuleAddress({ factory, initCodeHash, vault: VAULT, takeId: TAKE, nodes, pokeInterval: 3600 })).toBe(a);
    expect(predictImplementationAddress(factory)).toMatch(/^0x[0-9a-fA-F]{40}$/);
  });

  it("arm and reclaim are the module's self-scheduling calls", () => {
    expect(decodeFunctionData({ abi: ruleModuleAbi, data: encodeArm() }).functionName).toBe("arm");
    expect(decodeFunctionData({ abi: ruleModuleAbi, data: encodeReclaim() }).functionName).toBe("reclaim");
    expect(encodeArm()).toBe(`0x${toFunctionSelector("arm()").slice(2)}`);
  });

  it("rejects a malformed address instead of encoding it", () => {
    expect(() => encodeCreateModule("0x1234" as Address, TAKE, nodes, 3600)).toThrow();
  });

  it("rejects a check interval outside the contract's bounds instead of encoding it", () => {
    for (const bad of [0, 299, 2_592_001, 600.5]) {
      expect(() => encodeCreateModule(VAULT, TAKE, nodes, bad)).toThrow(RangeError);
      expect(() => ruleParamsHash(VAULT, TAKE, nodes, bad)).toThrow(RangeError);
    }
    expect(() => encodeCreateModule(VAULT, TAKE, nodes, 300)).not.toThrow();
    expect(() => encodeCreateModule(VAULT, TAKE, nodes, 2_592_000)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------------------------
// Trees
// ---------------------------------------------------------------------------------------------

describe("rule trees", () => {
  it("flattens in pre-order with child masks", () => {
    const nodes = buildNodes({
      kind: "anyOf",
      children: [
        { kind: "allOf", children: [{ kind: "timeAfter", unix: 5 }, { kind: "drawdownBelow", bps: 100 }] },
        { kind: "timeAfter", unix: 9 },
      ],
    });
    expect(nodes.map((n) => n.kind)).toEqual([RULE_KIND.anyOf, RULE_KIND.allOf, RULE_KIND.timeAfter, RULE_KIND.drawdownBelow, RULE_KIND.timeAfter]);
    expect(nodes[0]!.childMask).toBe(0b10010);
    expect(nodes[1]!.childMask).toBe(0b01100);
    expect(validateNodes(nodes)).toEqual([]);
  });

  it("a single condition is its own root, none is an error", () => {
    expect(treeFor([{ kind: "timeAfter", unix: 5 }])).toEqual({ kind: "timeAfter", unix: 5 });
    expect(() => treeFor([])).toThrow(RuleTreeError);
  });

  it("refuses more than 16 nodes and empty combinators", () => {
    const many: RuleTree = { kind: "anyOf", children: Array.from({ length: 16 }, (_, i) => ({ kind: "timeAfter" as const, unix: i + 1 })) };
    expect(() => buildNodes(many)).toThrow(RuleTreeError);
    expect(buildNodes({ kind: "anyOf", children: many.kind === "anyOf" ? many.children.slice(0, 15) : [] })).toHaveLength(16);
    expect(() => buildNodes({ kind: "allOf", children: [] })).toThrow(RuleTreeError);
  });

  it("validateNodes mirrors the contract's initializer", () => {
    const ok = buildNodes({ kind: "anyOf", children: [{ kind: "timeAfter", unix: 5 }, { kind: "drawdownBelow", bps: 5 }] });
    expect(validateNodes(ok)).toEqual([]);
    const broken = (patch: (n: RuleNode[]) => void): string[] => {
      const copy = ok.map((n) => ({ ...n }));
      patch(copy);
      return validateNodes(copy);
    };
    expect(broken((n) => (n[0]!.childMask = 0))).not.toEqual([]); // no children
    expect(broken((n) => (n[0]!.childMask = 0b101))).not.toEqual([]); // a child below the parent / beyond the count
    expect(broken((n) => (n[1]!.level = 0n))).not.toEqual([]);
    expect(broken((n) => (n[2]!.level = 10_001n))).not.toEqual([]);
    expect(broken((n) => (n[1]!.source = FEED))).not.toEqual([]); // unused field set
    expect(broken((n) => (n[0]!.childMask = 0b010))).not.toEqual([]); // node 2 has no parent
    expect(validateNodes([])).not.toEqual([]);
    const price = buildNodes({ kind: "priceCross", pair: "x", feed: FEED, op: ">", level: 1n, feedDecimals: 8, maxStalenessSec: 1 });
    expect(validateNodes(price)).toEqual([]);
    expect(validateNodes([{ ...price[0]!, maxDeviationBps: 5 }])).not.toEqual([]); // deviation without a secondary
    expect(validateNodes([{ ...price[0]!, source: zeroAddress }])).not.toEqual([]);
  });

  it("every generated tree builds nodes the contract accepts, and they decode back", () => {
    fc.assert(
      fc.property(treeArb, (tree) => {
        const nodes = buildNodes(tree);
        expect(nodes.length).toBe(nodeCountOf(tree));
        expect(validateNodes(nodes)).toEqual([]);
        // children come after their parent and each non-root node has exactly one parent
        const parents = new Array<number>(nodes.length).fill(0);
        nodes.forEach((n, i) => {
          for (let j = 0; j < nodes.length; j++) if ((n.childMask >> j) & 1) {
            expect(j).toBeGreaterThan(i);
            parents[j]!++;
          }
        });
        expect(parents.slice(1).every((p) => p === 1)).toBe(true);
        expect(parents[0]).toBe(0);
        // decode(build(t)) rebuilds the same nodes
        expect(buildNodes(decodeNodes(nodes))).toEqual(nodes);
        // and the encoding is deterministic
        expect(ruleParamsHash(VAULT, TAKE, nodes, 3600)).toBe(ruleParamsHash(VAULT, TAKE, buildNodes(tree), 3600));
        expect(describeTree(tree).length).toBeGreaterThan(0);
      }),
      { numRuns: 300 },
    );
  });

  it("decodeNodes rejects what the contract would", () => {
    expect(() => decodeNodes([])).toThrow(RuleTreeError);
  });
});

// ---------------------------------------------------------------------------------------------
// compileKillConditions
// ---------------------------------------------------------------------------------------------

describe("compileKillConditions", () => {
  const ctx = { network: "testnet" as const, bonzoPool: POOL };
  const cross: KillCondition = { kind: "priceCross", pair: "HBAR/USD", op: "<", level: 0.05 };

  it("splits conditions the chain can decide from the ones it cannot", () => {
    const evidence: KillCondition = { kind: "evidence", convictionBelow: 0.3 };
    const out = compileKillConditions([cross, evidence, { kind: "timeAfter", unix: 1_900_000_000 }, { kind: "healthFactorBelow", market: "HBAR", level: 1.2 }, { kind: "drawdownBelow", bps: 2000 }], ctx);
    expect(out.offchain).toEqual([evidence]);
    expect(out.onchain.map((s) => s.kind)).toEqual(["priceCross", "timeAfter", "healthFactorBelow", "drawdownBelow"]);
    expect(out.placements.map((p) => p.enforcement)).toEqual(["onchain", "offchain", "onchain", "onchain", "onchain"]);
    const price = out.onchain[0] as Extract<PrimitiveSpec, { kind: "priceCross" }>;
    expect(price).toMatchObject({ feed: "0x59bC155EB6c6C415fE43255aF66EcF0523c92B4a", op: "<", level: 5_000_000n, feedDecimals: 8, maxStalenessSec: DEFAULT_MAX_STALENESS_SEC });
    expect(out.onchain[2]).toMatchObject({ pool: POOL, levelWad: 1_200_000_000_000_000_000n });
  });

  it("a pair without a Chainlink proxy, a derived pair, or a network without feeds stays off-chain", () => {
    const sauce: KillCondition = { kind: "priceCross", pair: "SAUCE/USD", op: "<", level: 0.01 };
    const hbarx: KillCondition = { kind: "priceCross", pair: "HBARX/USD", op: "<", level: 0.1 };
    const out = compileKillConditions([sauce, hbarx], { network: "mainnet" });
    expect(out.onchain).toEqual([]);
    expect(out.placements.map((p) => p.reason)).toEqual([expect.stringContaining("no Chainlink proxy"), expect.stringContaining("no Chainlink proxy")]);
    expect(compileKillConditions([cross], { network: "testnet", feeds: {} }).offchain).toEqual([cross]);
  });

  it("an alias pair uses its underlying feed", () => {
    const out = compileKillConditions([{ kind: "priceCross", pair: "WHBAR/USD", op: ">", level: 1 }], ctx);
    expect(out.onchain[0]).toMatchObject({ kind: "priceCross", feed: "0x59bC155EB6c6C415fE43255aF66EcF0523c92B4a", level: 100_000_000n });
  });

  it("unknown or unfitting feed decimals keep the condition off-chain", () => {
    const hbarxHbar: KillCondition = { kind: "priceCross", pair: "HBARX/HBAR", op: "<", level: 1.2 };
    expect(compileKillConditions([hbarxHbar], { network: "mainnet" }).onchain).toEqual([]);
    expect(compileKillConditions([hbarxHbar], { network: "mainnet", feedDecimals: () => 8 }).onchain).toHaveLength(1);
    // a level that rounds to zero in the feed's scale cannot be a contract level
    expect(compileKillConditions([{ kind: "priceCross", pair: "HBAR/USD", op: "<", level: 1e-12 }], ctx).onchain).toEqual([]);
  });

  it("healthFactorBelow needs a pool; drawdown can be switched off; the node limit overflows to off-chain", () => {
    const hf: KillCondition = { kind: "healthFactorBelow", market: "HBAR", level: 1.1 };
    expect(compileKillConditions([hf], { network: "testnet" }).offchain).toEqual([hf]);
    const dd: KillCondition = { kind: "drawdownBelow", bps: 100 };
    expect(compileKillConditions([dd], { ...ctx, drawdownOnchain: false }).offchain).toEqual([dd]);
    const many: KillCondition[] = Array.from({ length: 20 }, (_, i) => ({ kind: "timeAfter", unix: i + 1 }));
    const out = compileKillConditions(many, ctx);
    expect(out.onchain).toHaveLength(MAX_RULE_NODES - 1);
    expect(out.offchain).toHaveLength(5);
    expect(buildNodes(treeFor(out.onchain))).toHaveLength(MAX_RULE_NODES);
    expect(compileKillConditions(many, { ...ctx, maxPrimitives: 2 }).onchain).toHaveLength(2);
  });

  it("an optional secondary feed is carried into the primitive", () => {
    const secondary = (pair: string) => (pair === "HBAR/USD" ? { feed: FEED2, decimals: 8, maxDeviationBps: 100 } : undefined);
    const out = compileKillConditions([cross, { kind: "priceCross", pair: "BTC/USD", op: ">", level: 100_000 }], { ...ctx, secondary });
    expect((out.onchain[0] as { secondary?: unknown }).secondary).toEqual({ feed: FEED2, decimals: 8, maxDeviationBps: 100 });
    expect((out.onchain[1] as { secondary?: unknown }).secondary).toBeUndefined();
  });

  it("level conversion rounds to the feed scale and refuses what does not fit", () => {
    expect(levelToRaw(0.05, 8)).toBe(5_000_000n);
    expect(levelToRaw(60_000.123456789, 8)).toBe(6_000_012_345_679n);
    expect(levelToRaw(1.5, 0)).toBe(2n);
    expect(levelToRaw(0, 8)).toBeUndefined();
    expect(levelToRaw(-1, 8)).toBeUndefined();
    expect(levelToRaw(Number.NaN, 8)).toBeUndefined();
    expect(levelToRaw(1e30, 8)).toBeUndefined();
    expect(healthLevelWad(1.2)).toBe(1_200_000_000_000_000_000n);
    expect(healthLevelWad(0)).toBeUndefined();
  });

  it("property: every condition lands on exactly one side, order is kept, and the on-chain part always builds a valid module", () => {
    fc.assert(
      fc.property(fc.array(conditionArb, { maxLength: 30 }), fc.boolean(), fc.boolean(), (conditions, withPool, drawdownOnchain) => {
        const out = compileKillConditions(conditions, { network: "testnet", ...(withPool ? { bonzoPool: POOL } : {}), drawdownOnchain });
        expect(out.onchain.length + out.offchain.length).toBe(conditions.length);
        expect(out.placements.map((p) => p.condition)).toEqual(conditions);
        expect(out.placements.filter((p) => p.enforcement === "offchain").map((p) => p.condition)).toEqual(out.offchain);
        expect(out.placements.filter((p) => p.enforcement === "onchain").map((p) => p.spec)).toEqual(out.onchain);
        expect(out.placements.every((p) => (p.enforcement === "offchain") === (p.reason !== undefined))).toBe(true);
        // evidence never goes on-chain; without a pool a health factor never does; drawdown obeys its switch
        for (const p of out.placements) {
          if (p.condition.kind === "evidence") expect(p.enforcement).toBe("offchain");
          if (p.condition.kind === "healthFactorBelow" && !withPool) expect(p.enforcement).toBe("offchain");
          if (p.condition.kind === "drawdownBelow" && !drawdownOnchain) expect(p.enforcement).toBe("offchain");
        }
        if (out.onchain.length > 0) {
          const nodes = buildNodes(treeFor(out.onchain));
          expect(validateNodes(nodes)).toEqual([]);
        }
        // the compiled price level is the condition's level within half a unit of the feed's scale
        for (const p of out.placements) {
          if (p.spec?.kind === "priceCross" && p.condition.kind === "priceCross") {
            const back = Number(p.spec.level) / 10 ** p.spec.feedDecimals;
            expect(Math.abs(back - p.condition.level)).toBeLessThanOrEqual(0.5 / 10 ** p.spec.feedDecimals + Math.abs(p.condition.level) * 1e-12);
            expect(p.spec.op).toBe(p.condition.op);
          }
        }
      }),
      { numRuns: 300 },
    );
  });

  it("property: compiling is deterministic and independent of conditions it drops", () => {
    fc.assert(
      fc.property(fc.array(conditionArb, { maxLength: 12 }), (conditions) => {
        const a = compileKillConditions(conditions, ctx);
        const b = compileKillConditions(conditions, ctx);
        expect(a).toEqual(b);
        // removing the off-chain conditions changes nothing on-chain
        const onlyOnchain = compileKillConditions(conditions.filter((c) => a.placements.find((p) => p.condition === c)?.enforcement === "onchain"), ctx);
        expect(onlyOnchain.onchain).toEqual(a.onchain);
      }),
      { numRuns: 150 },
    );
  });

  it("the thesis schema's own conditions all compile or stay off-chain (no input throws)", () => {
    fc.assert(
      fc.property(conditionArb, (c) => {
        expect(() => compileKillConditions([KillConditionSchema.parse(c)], ctx)).not.toThrow();
      }),
      { numRuns: 200 },
    );
  });
});

// ---------------------------------------------------------------------------------------------
// Artifacts: the approved hash list
// ---------------------------------------------------------------------------------------------

describe("approved code hashes from the forge artifacts", () => {
  const have = ruleArtifactsAvailable();

  it.skipIf(!have)("fills the immutables and hashes the module the factory builds (a full contract, not a proxy)", () => {
    const artifacts = readRuleArtifacts();
    const factory = addr(0xfac70);
    const hashes = approvedRuleHashes({ factory, artifacts });
    expect(hashes.implementation).toBe(predictImplementationAddress(factory));
    expect(hashes.moduleCodehash).toBe(keccak256(fillImmutables(artifacts.module.code, artifacts.module.immutables, factory)));
    expect(hashes.implementationCodehash).toBe(hashes.moduleCodehash);
    expect(artifacts.module.code.length).toBeGreaterThan(2 * 1000); // not the 45-byte EIP-1167 runtime
    expect(artifacts.module.code.startsWith("0x363d3d373d3d3d363d73")).toBe(false);
    // the module's FACTORY and the factory's `implementation` are baked into the code, so other addresses give other hashes
    expect(approvedRuleHashes({ factory: addr(0xfac71), artifacts }).moduleCodehash).not.toBe(hashes.moduleCodehash);
    expect(approvedRuleHashes({ factory, implementation: addr(0x1234), artifacts }).factoryCodehash).not.toBe(hashes.factoryCodehash);
    expect(approvedRuleHashes({ factory, implementation: addr(0x1234), artifacts }).moduleCodehash).toBe(hashes.moduleCodehash);
    expect(hashes.initCodeHash).toBe(keccak256(moduleInitCode(artifacts.module.creation, factory)));
    expect(approvedRuleHashes({ factory: addr(0xfac71), artifacts }).initCodeHash).not.toBe(hashes.initCodeHash);
    // the filled implementation really contains the factory address where the immutable sits
    const code = fillImmutables(artifacts.module.code, artifacts.module.immutables, factory);
    expect(code.toLowerCase()).toContain(factory.slice(2).toLowerCase());
  });

  it("fillImmutables rejects a slot that is not a word or runs past the code", () => {
    expect(() => fillImmutables("0x00", [{ start: 0, length: 32 }], addr(1))).toThrow();
    expect(() => fillImmutables(`0x${"00".repeat(64)}`, [{ start: 0, length: 20 }], addr(1))).toThrow();
    expect(fillImmutables(`0x${"00".repeat(64)}`, [{ start: 32, length: 32 }], addr(0xab))).toBe(`0x${"00".repeat(32)}${"00".repeat(12)}${"00".repeat(19)}ab`);
  });

  it("a missing artifact is reported with the build command", () => {
    expect(() => readRuleArtifacts(join(process.cwd(), "no-such-root"))).toThrow(RuleArtifactsMissingError);
  });
});

// ---------------------------------------------------------------------------------------------
// Policy decoding
// ---------------------------------------------------------------------------------------------

describe("policy decoders", () => {
  const FACTORY = addr(0xfac70);
  const nodes = buildNodes({ kind: "timeAfter", unix: 1_900_000_000 });
  const decode = createRuleFactoryDecoder(FACTORY);

  it("decodes create for the factory only", () => {
    expect(decode(FACTORY, encodeCreateModule(VAULT, TAKE, nodes, 3600))).toMatchObject({ functionName: "create", tokens: [], amountsIn: [], recipients: [], contracts: [] });
    expect(decode(addr(0x99), encodeCreateModule(VAULT, TAKE, nodes, 3600))).toBeUndefined();
    expect(decode(FACTORY, encodePoke())).toBeUndefined();
  });

  describe("through the policy engine", () => {
    const clock = createManualClock(1_800_000_000_000);
    const catalog = fixtureCatalog("testnet");
    const vaultDecoder = createTakeVaultDecoder(VAULT);
    const engine = (allowed: Address[]) =>
      createPolicyEngine({ network: "testnet", profile: testProfile(), prices: fakePrices(clock), catalog, clock, allowedContracts: allowed, decoders: [vaultDecoder, decode] });
    const ctx = (tx: { target: Address; calldata: Hex }, over: Record<string, unknown> = {}) => ({
      network: "testnet" as const,
      phase: "execute" as const,
      venue: "vault" as const,
      action: "createRule",
      actor: "agent" as const,
      usdValue: 0,
      tx: { ...tx, value: "0" },
      ...over,
    });

    it("lets the agent create a module and register it (a new clone address is not allowlisted)", async () => {
      const e = engine([VAULT, FACTORY]);
      const module = addr(0xc10e);
      expect((await e.evaluate("postCore", ctx({ target: FACTORY, calldata: encodeCreateModule(VAULT, TAKE, nodes, 3600) }))).outcome).toBe("allow");
      expect((await e.evaluate("postCore", ctx({ target: VAULT, calldata: encodeRegisterRule(TAKE, module) }, { action: "registerRule" }))).outcome).toBe("allow");
    });

    it("denies a factory that is not on the contract allowlist, and still asks approval for owner-only vault calls", async () => {
      const denied = await engine([VAULT]).evaluate("postCore", ctx({ target: FACTORY, calldata: encodeCreateModule(VAULT, TAKE, nodes, 3600) }));
      expect(denied.reasons.map((r) => r.rule)).toContain("contract_not_allowed");
      const admin = await engine([VAULT, FACTORY]).evaluate("postCore", ctx({ target: VAULT, calldata: encodeWithdraw(addr(1), 1n) }, { action: "withdraw" }));
      expect(admin.outcome).toBe("needs_approval");
    });

    it("judges a poke by its effect: the vault exit", async () => {
      const e = engine([VAULT, FACTORY]);
      const d = await e.evaluate("postCore", ctx({ target: VAULT, calldata: encodeExit(TAKE, RULE_REASON.priceCross) }, { action: "exit", phase: "monitor", params: { exit: true } }));
      expect(d.outcome).toBe("allow");
    });
  });
});
