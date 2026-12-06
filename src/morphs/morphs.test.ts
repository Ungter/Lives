import { describe, expect, it } from "vitest";
import { createActivity, withActivity } from "../agent/activity.js";
import { createMemoryTakeRepo } from "../api/repo.memory.js";
import { sampleThesis } from "../api/testing.js";
import type { LlmClient } from "../shared/ports.js";
import { defaultProfile, type AgentStep, type Leg } from "../shared/schemas.js";
import { makeTakeId } from "../shared/ids.js";
import { resolveMorph, resolveTemplate } from "./bindings.js";
import { essentialActions, generateMorphSpec, templateSpec, withEssentials, type GenerateInput } from "./generate.js";
import { actionStates, latestSteps } from "./live.js";
import { bindingProblems, MorphSchema, MorphSpecSchema, type LiveData, type MorphSpec } from "./schema.js";
import { createMorphService } from "./service.js";
import { createMemoryMorphStore } from "./store.js";

const legs: Leg[] = [
  { id: "leg1", venue: "saucerswap_v2", action: "swap", asset: "HBAR", weight: 0.6, amountUsd: 60, reason: "spot HBAR", gainsIfRight: "HBAR up", stepIds: [], status: "planned" },
  { id: "leg2", venue: "bonzo", action: "supply", asset: "USDC", weight: 0.4, amountUsd: 40, reason: "dry powder", gainsIfRight: "yield", stepIds: [], status: "planned" },
];

const input: GenerateInput = {
  take: {
    id: makeTakeId("morph-unit"),
    text: "HBAR {{pnlUsd}} outperforms this month",
    amountUsd: 100,
    network: "testnet",
    status: "draft",
    thesis: sampleThesis,
    legs,
    killConditions: sampleThesis.killConditions.map((condition) => ({ condition, enforcement: "offchain" as const })),
  },
  profile: defaultProfile(),
  checkIntervalSec: 3_600,
};

function live(over: Partial<LiveData> = {}): LiveData {
  return {
    asOf: "2026-03-01T12:00:00.000Z",
    status: "open",
    displayStatus: "open",
    network: "testnet",
    dryRun: true,
    amountUsd: 100,
    pnlUsd: 2.5,
    pnlPct: 0.025,
    pnlSource: "estimate",
    legs: [{ id: "leg1", asset: "HBAR", venue: "saucerswap_v2", action: "swap", weight: 0.6, status: "open", sign: 1, priceUsd: 0.051234, reason: "r", gainsIfRight: "g" }],
    legCount: 1,
    openLegs: 1,
    conviction: 0.55,
    convictionHistory: [],
    rules: [],
    activeRules: 2,
    onchainRules: 1,
    checkIntervalSec: 3_600,
    nextCheckAt: "2026-03-01T12:30:00.000Z",
    steps: [],
    actions: {},
    missing: [],
    ...over,
  };
}

describe("morph schema", () => {
  it("binds a literal header badge to the live status (a model-written \"Draft\" goes stale once the take opens)", () => {
    const base = templateSpec(input);
    const stale: MorphSpec = { ...base, card: { blocks: [{ kind: "header", title: "Long HBAR", badge: "Draft" }] }, blocks: [{ kind: "header", title: "Long HBAR", badge: "DRAFT" }, ...base.blocks.slice(1)] };
    const fixed = withEssentials(stale, input);
    expect(fixed.card.blocks[0]).toMatchObject({ kind: "header", badge: "{{displayStatus | upper}}" });
    expect(fixed.blocks[0]).toMatchObject({ kind: "header", badge: "{{displayStatus | upper}}" });
  });

  it("accepts the template layout and rejects unknown bindings, filters and undeclared actions", () => {
    const spec = templateSpec(input);
    expect(MorphSpecSchema.safeParse(spec).success).toBe(true);
    expect(bindingProblems("{{pnlUsd | usd}} {{legs.0.priceUsd}}")).toEqual([]);
    expect(bindingProblems("{{secret}} {{pnlUsd | eval}}")).toEqual(['unknown binding path "secret"', 'unknown filter "eval"']);
    const badBinding = { ...spec, blocks: [{ kind: "text", text: "{{process.env}}" }] };
    expect(MorphSpecSchema.safeParse(badBinding).success).toBe(false);
    const undeclared = { ...spec, blocks: [...spec.blocks, { kind: "actions", ids: ["nuke"] }] };
    expect(MorphSpecSchema.safeParse(undeclared).success).toBe(false);
    const dup = { ...spec, actions: [...spec.actions, spec.actions[0]] };
    expect(MorphSpecSchema.safeParse(dup).success).toBe(false);
  });

  it("bounds the controls: trim slider ordering, check intervals within the module's limits", () => {
    const spec = templateSpec(input);
    const badTrim = { ...spec, actions: [{ id: "trim", kind: "trim", label: "Trim", input: { kind: "slider", min: 50, max: 40, step: 5, default: 45 } }], blocks: [{ kind: "text", text: "x" }] };
    expect(MorphSpecSchema.safeParse(badTrim).success).toBe(false);
    const badInterval = { ...spec, actions: [{ id: "i", kind: "setCheckInterval", label: "Interval", options: [60] }], blocks: [{ kind: "text", text: "x" }] };
    expect(MorphSpecSchema.safeParse(badInterval).success).toBe(false);
    expect(MorphSpecSchema.safeParse({ ...spec, card: { blocks: [] } }).success).toBe(false);
  });
});

describe("bindings", () => {
  it("resolves paths and filters server-side; missing values render as a dash", () => {
    const l = live();
    expect(resolveTemplate("{{pnlUsd | signedUsd}} ({{pnlPct | signedPct}})", l)).toBe("+$2.50 (+2.50%)");
    expect(resolveTemplate("{{conviction | pct}} · {{checkIntervalSec | duration}}", l)).toBe("55% · 1 h");
    expect(resolveTemplate("{{nextCheckAt | ago}}", l)).toBe("in 30 min");
    expect(resolveTemplate("{{legs.0.asset}} {{legs.0.priceUsd | usd}}", l)).toBe("HBAR $0.0512");
    expect(resolveTemplate("{{valueUsd | usd}} {{moduleAddress | default:none}}", l)).toBe("— none");
    expect(resolveTemplate("{{displayStatus | upper}}", l)).toBe("OPEN");
    expect(resolveTemplate("{{legCount | plural:leg}} · {{activeRules | plural:rule}}", l)).toBe("1 leg · 2 rules");
  });

  it("resolves every block of a morph and sets stat tones from signs", () => {
    const spec = templateSpec(input);
    const morph = MorphSchema.parse({ ...spec, v: 1, takeId: input.take.id, userId: "default", generator: "template", createdAt: "2026-03-01T00:00:00.000Z", updatedAt: "2026-03-01T00:00:00.000Z", baseline: { at: "2026-03-01T00:00:00.000Z", prices: {} } });
    const out = resolveMorph(morph, live({ pnlUsd: -3 }));
    expect(JSON.stringify(out.blocks)).not.toContain("{{");
    expect(JSON.stringify(out.card)).not.toContain("{{");
    const stats = out.blocks.find((b) => b.kind === "stats");
    expect(stats?.kind === "stats" && stats.items.find((i) => i.label === "PnL")?.tone).toBe("bad");
    expect(out.resolved).toBe(true);
  });
});

describe("generation", () => {
  it("falls back to the template without a model, and when the model fails or times out", async () => {
    expect(await generateMorphSpec(input, {})).toMatchObject({ generator: "template", fallbackReason: "no model configured" });
    const failing: LlmClient = { generateObject: async () => Promise.reject(new Error("rate limited")), generateText: async () => "" };
    expect(await generateMorphSpec(input, { llm: failing })).toMatchObject({ generator: "template", fallbackReason: "rate limited" });
    const hanging: LlmClient = { generateObject: () => new Promise(() => undefined), generateText: async () => "" };
    expect(await generateMorphSpec(input, { llm: hanging, timeoutMs: 20 })).toMatchObject({ generator: "template", fallbackReason: "morph layout timed out" });
  });

  it("template: untrusted take text never becomes a binding; the essential controls are present", () => {
    const spec = templateSpec(input);
    expect(spec.summary).not.toContain("{{");
    expect(spec.actions.map((a) => a.kind).sort()).toEqual(["exit", "regenerate", "setCheckInterval", "trim"]);
    const interval = spec.actions.find((a) => a.kind === "setCheckInterval");
    expect(interval?.kind === "setCheckInterval" && interval.options).toContain(3_600);
  });

  it("uses a valid model layout (tier small) and adds the controls it left out", async () => {
    const calls: unknown[] = [];
    const layout: MorphSpec = MorphSpecSchema.parse({
      title: "Long HBAR beta",
      card: { blocks: [{ kind: "header", title: "Long HBAR", badge: "{{status | upper}}" }] },
      blocks: [{ kind: "stats", items: [{ label: "PnL", value: "{{pnlUsd | signedUsd}}" }] }, { kind: "actions", ids: ["cut"] }],
      actions: [{ id: "cut", kind: "trim", label: "Cut", input: { kind: "slider", min: 10, max: 50, step: 10, default: 20 } }],
    });
    const llm: LlmClient = {
      generateObject: async (opts) => {
        calls.push(opts);
        return opts.schema.parse(layout);
      },
      generateText: async () => "",
    };
    const out = await generateMorphSpec(input, { llm });
    expect(out.generator).toBe("llm");
    expect((calls[0] as { tier: string }).tier).toBe("small");
    expect(out.spec.actions.map((a) => a.kind)).toEqual(["trim", "setCheckInterval", "exit", "regenerate"]);
    expect(out.spec.actions[0]!.id).toBe("cut");
    const placed = out.spec.blocks.flatMap((b) => (b.kind === "actions" ? b.ids : []));
    expect(placed.sort()).toEqual(out.spec.actions.map((a) => a.id).sort());
    expect(withEssentials(out.spec, input)).toEqual(out.spec);
    expect(essentialActions(input)).toHaveLength(4);
  });
});

describe("live helpers", () => {
  it("action availability follows the take status and the executor", () => {
    const actions = templateSpec(input).actions;
    expect(actionStates({ actions }, { status: "draft", canTrim: true })).toMatchObject({ trim: { enabled: false }, exit: { enabled: true }, "set-interval": { enabled: true } });
    expect(actionStates({ actions }, { status: "open", canTrim: false }).trim).toEqual({ enabled: false, reason: "trimming is not available on this executor" });
    expect(actionStates({ actions }, { status: "closed", canTrim: true })).toMatchObject({ trim: { enabled: false }, exit: { enabled: false }, "set-interval": { enabled: false }, regenerate: { enabled: true } });
  });

  it("keeps the latest state of each step, newest first", () => {
    const base = { runId: "r", phase: "morph" as const, kind: "tool" as const };
    const steps: AgentStep[] = [
      { ...base, id: "a", seq: 0, ts: "2026-03-01T00:00:00.000Z", title: "A", status: "running" },
      { ...base, id: "b", seq: 1, ts: "2026-03-01T00:00:01.000Z", title: "B", status: "running" },
      { ...base, id: "a", seq: 0, ts: "2026-03-01T00:00:00.000Z", title: "A", status: "done", summary: "ok" },
    ];
    expect(latestSteps(steps).map((s) => [s.id, s.status])).toEqual([["b", "running"], ["a", "done"]]);
  });
});

describe("morph service", () => {
  it("build records its agent steps, stores a baseline and is rebuilt with an incremented revision", async () => {
    const repo = createMemoryTakeRepo();
    const takeId = makeTakeId("morph-service");
    await repo.insertTake({ id: takeId, userId: "default", text: "long HBAR", network: "testnet", amountUsd: 100, intake: { questions: [], clarifications: [], approval: "none" } });
    await repo.saveCompiled(takeId, { thesis: sampleThesis, thesisHash: "sha256:x", killConditions: sampleThesis.killConditions, legs, plan: { version: 1, takeId, network: "testnet", notionalUsd: 100, steps: [] } as never });
    const store = createMemoryMorphStore();
    const prices = { latest: async (pair: string) => ({ pair, price: 0.05, confidence: 0, publishTime: 1, source: "mock" as const }), subscribe: () => () => undefined };
    const service = createMorphService({ repo, store, prices, getProfile: async () => defaultProfile(), liveTx: false });
    const steps: AgentStep[] = [];
    await withActivity(createActivity({ sinks: [(s) => steps.push(s)] }), () => service.build({ userId: "default", takeId }), "morph");
    const titles = [...new Set(steps.map((s) => s.title))];
    expect(titles).toEqual(["Reading the basket", "Laying out the panel", "Binding live prices", "Morph ready"]);
    const stored = store.morphs.get(takeId)!;
    expect(stored).toMatchObject({ generator: "template", revision: 1, baseline: { prices: { HBAR: 0.05, USDC: 1 } } });
    const view = await service.get({ userId: "default", takeId });
    expect(view?.live.legs.map((l) => l.priceUsd)).toEqual([0.05, 1]);
    await expect(service.get({ userId: "mallory", takeId })).rejects.toMatchObject({ code: "not_found" });
    expect((await service.regenerate({ userId: "default", takeId })).revision).toBe(2);
  });
});
