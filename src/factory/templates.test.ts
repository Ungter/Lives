import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MAX_ANSWER, treeFor, type PrimitiveSpec } from "../rules/spec.js";
import { FEED, POOL, SAMPLE_SPECS, sampleTree } from "./fixtures.js";
import { TemplateError, gateLeaves, propertiesFor, renderGate } from "./templates.js";

const KINDS = ["priceCross", "healthFactorBelow", "timeAfter", "drawdownBelow"] as const;

describe("template filling (snapshots of the fixed templates over the sample kill conditions)", () => {
  const gate = renderGate({ tree: sampleTree() });
  it("PerTakeProps.sol", async () => {
    await expect(gate.props).toMatchFileSnapshot("__snapshots__/sample.PerTakeProps.sol");
  });
  it("PerTake.halmos.t.sol", async () => {
    await expect(gate.halmos).toMatchFileSnapshot("__snapshots__/sample.PerTake.halmos.t.sol");
  });
  it("PerTake.t.sol", async () => {
    await expect(gate.foundry).toMatchFileSnapshot("__snapshots__/sample.PerTake.t.sol");
  });
  it("the deleverage variant swaps only the module under test and the poke assertion flag", async () => {
    const d = renderGate({ tree: sampleTree(), variant: "deleverage" });
    expect(d.halmos).toContain("new DeleverageRuleModule(address(this))");
    expect(d.props).toContain("DELEVERAGE_VARIANT = true");
    expect(gate.props).toContain("DELEVERAGE_VARIANT = false");
    expect(d.properties.map((p) => p.id)).toEqual(gate.properties.map((p) => p.id));
  });
  it("a free-form gate deploys GeneratedRule with the feeds and the pool, and needs no module factory", () => {
    const f = renderGate({ tree: sampleTree(), mode: "freeForm" });
    expect(f.props).toContain("new GeneratedRule(address(spy), TAKE, feeds, src[1])");
    expect(f.props).not.toContain("_newModule");
    expect(f.halmos).not.toContain("RuleModule(address(this))");
  });
  it("a free-form gate without conditions keeps only the structural poke property", () => {
    const f = renderGate({ mode: "freeForm" });
    expect(f.properties.map((p) => p.id)).toEqual(["module_poke_idleMakesNoVaultCall"]);
    expect(f.props).not.toContain("assert(spy.exitCalls() == 0");
  });
});

describe("what the sample yields", () => {
  it("covers every kill-condition kind with the spec's properties", () => {
    const ids = renderGate({ tree: sampleTree() }).properties.map((p) => p.id);
    expect(ids).toEqual([
      "L0_price_firesOnFreshCross",
      "L0_price_holdsWhileThesisHolds",
      "L0_price_neverFiresOnStale",
      "L0_price_neverFiresOnNonPositive",
      "L0_price_neverFiresOnIncompleteRound",
      "L0_price_neverFiresOnFutureUpdate",
      "L1_health_firesBelowLevel",
      "L1_health_holdsAtOrAboveLevel",
      "L1_health_unusablePoolNeverFires",
      "L2_time_firesAtOrAfterDeadline",
      "L2_time_holdsBeforeDeadline",
      "L3_drawdown_firesAtLossBound",
      "L3_drawdown_holdsBelowLossBound",
      "L3_drawdown_neverFiresClosedOrIncomplete",
      "module_poke_idleMakesNoVaultCall",
      "module_poke_L0_callsOnlyExit",
      "module_poke_L1_callsOnlyExit",
      "module_poke_L2_callsOnlyExit",
      "module_poke_L3_callsOnlyExit",
    ]);
  });
  it("literals are the kill conditions' own numbers", () => {
    const { props } = renderGate({ tree: sampleTree() });
    expect(props).toContain("L0_LEVEL = 5000000;");
    expect(props).toContain("L0_STALE = 88200;");
    expect(props).toContain("L0_FIRE = 4999999;");
    expect(props).toContain("L1_LEVEL = 1200000000000000000;");
    expect(props).toContain("L2_UNIX = 1900000000;");
    expect(props).toContain("L3_BPS = 2000;");
  });
});

// ---- properties over arbitrary kill-condition sets ----

const specArb: fc.Arbitrary<PrimitiveSpec> = fc.oneof(
  fc
    .record({ gt: fc.boolean(), level: fc.bigInt({ min: 2n, max: MAX_ANSWER - 2n }), decimals: fc.integer({ min: 0, max: 18 }), stale: fc.integer({ min: 1, max: 4_000_000_000 }) })
    .map(({ gt, level, decimals, stale }): PrimitiveSpec => ({ kind: "priceCross", pair: "X/USD", feed: FEED, op: gt ? ">" : "<", level, feedDecimals: decimals, maxStalenessSec: stale })),
  fc.bigInt({ min: 1n, max: 2n ** 128n - 1n }).map((levelWad): PrimitiveSpec => ({ kind: "healthFactorBelow", market: "m", pool: POOL, levelWad })),
  fc.integer({ min: 2_000_000, max: 4_000_000_000 }).map((unix): PrimitiveSpec => ({ kind: "timeAfter", unix })),
  fc.integer({ min: 1, max: 10_000 }).map((bps): PrimitiveSpec => ({ kind: "drawdownBelow", bps })),
);

describe("property: every kill-condition kind yields properties", () => {
  it("each leaf of any 1..15 condition set gets its kind's properties, wrapped as check_ and checkBroken_, deterministically", () => {
    fc.assert(
      fc.property(fc.array(specArb, { minLength: 1, maxLength: 15 }), (specs) => {
        const tree = treeFor(specs);
        const a = renderGate({ tree });
        const b = renderGate({ tree });
        expect(a.halmos).toBe(b.halmos);
        expect(a.specHash).toBe(b.specHash);
        specs.forEach((s, i) => {
          const mine = a.properties.filter((p) => p.leaf === i && p.kind === s.kind);
          expect(mine.length).toBeGreaterThanOrEqual(KINDS.includes(s.kind) ? 2 : 1);
          for (const p of mine) {
            expect(a.halmos).toContain(`function check_${p.id}(`);
            expect(a.halmos).toContain(`function checkBroken_${p.id}(`);
            expect(a.props).toContain(`function _p_${p.id}(`);
          }
        });
        // one fires-poke property per leaf, one idle property
        expect(a.properties.filter((p) => p.id.startsWith("module_poke_L")).length).toBe(specs.length);
        expect(a.properties.some((p) => p.id === "module_poke_idleMakesNoVaultCall")).toBe(true);
        // ids are unique
        expect(new Set(a.properties.map((p) => p.id)).size).toBe(a.properties.length);
      }),
      { numRuns: 60 },
    );
  });

  it("the spec hash changes with any literal", () => {
    fc.assert(
      fc.property(specArb, specArb, (x, y) => {
        const hx = renderGate({ tree: treeFor([x]) }).specHash;
        const hy = renderGate({ tree: treeFor([y]) }).specHash;
        const json = (s: PrimitiveSpec): string => JSON.stringify(s, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
        // pair / market names are informational (the contract only sees feeds and levels), so equal literals give equal hashes
        expect(hx === hy).toBe(json(x) === json(y));
      }),
      { numRuns: 30 },
    );
  });

  it("propertiesFor agrees with renderGate", () => {
    fc.assert(
      fc.property(fc.array(specArb, { minLength: 1, maxLength: 6 }), (specs) => {
        const tree = treeFor(specs);
        expect(renderGate({ tree }).properties).toEqual(propertiesFor(gateLeaves(tree)));
      }),
      { numRuns: 30 },
    );
  });
});

describe("conditions the gate has no template for are refused (the take stays off-chain)", () => {
  const price = (over: Partial<Extract<PrimitiveSpec, { kind: "priceCross" }>>): PrimitiveSpec => ({ ...(SAMPLE_SPECS[0] as Extract<PrimitiveSpec, { kind: "priceCross" }>), ...over });
  it.each([
    ["allOf root", () => renderGate({ tree: { kind: "allOf", children: [SAMPLE_SPECS[2]!, SAMPLE_SPECS[3]!] } })],
    ["nested combinators", () => renderGate({ tree: { kind: "anyOf", children: [{ kind: "allOf", children: [SAMPLE_SPECS[2]!] }, SAMPLE_SPECS[3]!] } })],
    ["a '<' level that can never fire", () => renderGate({ tree: treeFor([price({ level: 1n })]) })],
    ["a '>' level at the trusted maximum", () => renderGate({ tree: treeFor([price({ op: ">", level: MAX_ANSWER })]) })],
    ["a deadline in 1970", () => renderGate({ tree: treeFor([{ kind: "timeAfter", unix: 1000 }]) })],
    ["a second feed with fewer decimals", () => renderGate({ tree: treeFor([price({ secondary: { feed: FEED, decimals: 6, maxDeviationBps: 100 } })]) })],
    ["a deleverage module without a health condition", () => renderGate({ tree: treeFor([SAMPLE_SPECS[2]!]), variant: "deleverage" })],
    ["a composition without a tree", () => renderGate({})],
    ["more than 15 conditions", () => renderGate({ tree: { kind: "anyOf", children: Array.from({ length: 16 }, () => SAMPLE_SPECS[3]!) } })],
  ])("%s", (_name, fn) => {
    expect(fn).toThrow(TemplateError);
  });

  it("a second feed adds the secondary-gate property and its constants", () => {
    const g = renderGate({ tree: treeFor([price({ secondary: { feed: FEED, decimals: 8, maxDeviationBps: 250 } })]) });
    expect(g.properties.map((p) => p.id)).toContain("L0_price_secondaryGate");
    expect(g.props).toContain("L0_DEV = 250;");
    expect(g.props).toContain("L0_SCALE = 1;");
  });
});
