import { describe, expect, it } from "vitest";
import { getCatalog } from "../../catalog/index.js";
import { createManualClock } from "../../lib/clock.js";
import { createMockLlm } from "../../llm/index.js";
import { ProfileSchema, type CompileThesisInput } from "../../shared/schemas.js";
import { compileThesis, type CompiledThesis } from "./index.js";
import { fadeDraft } from "./fade.js";
import type { ThesisDraft } from "./draft.js";

const clock = createManualClock(1_800_000_000_000);
const mainnet = getCatalog("mainnet");

const input = (dial: 0 | 1 | 2 | 3): CompileThesisInput => ({
  text: "HBAR is going to rip this week",
  profile: ProfileSchema.parse({ riskDial: dial, maxDrawdownBps: 1500 }),
  riskDial: dial,
  network: "mainnet",
  memories: [],
});

const draft = (over: Record<string, unknown> = {}) => ({
  stance: "bullish",
  exposures: [{ factor: "HBAR price", sign: 1, assets: ["HBAR"] }],
  horizonDays: 7,
  confidence: 0.6,
  assumptions: ["HBAR outperforms majors this week"],
  killConditions: [
    { kind: "priceCross", pair: "HBAR/USD", op: "<", level: 0.04 },
    { kind: "evidence", convictionBelow: 0.2 },
  ],
  clarifyingQuestions: [],
  ...over,
});

const thesisOf = (r: CompiledThesis) => {
  expect(r.ok, JSON.stringify(r)).toBe(true);
  if (!r.ok) throw new Error("not ok");
  return r.thesis;
};

describe("fadeDraft", () => {
  it("flips bullish and bearish stances, swaps the signs of relative takes and the sides of events", () => {
    const d = draft() as unknown as ThesisDraft;
    expect(fadeDraft(d).stance).toBe("bearish");
    expect(fadeDraft({ ...d, stance: "bearish" }).stance).toBe("bullish");
    const rel = fadeDraft({ ...d, stance: "relative", exposures: [{ factor: "A", sign: 1, assets: ["HBAR"] }, { factor: "B", sign: -1, assets: ["SAUCE"] }], events: [{ question: "q", side: "yes" }] });
    expect(rel.stance).toBe("relative");
    expect(rel.exposures.map((e) => e.sign)).toEqual([-1, 1]);
    expect(rel.events).toEqual([{ question: "q", side: "no" }]);
  });

  it("drops the kill conditions that guarded the original side and keeps the rest", () => {
    const faded = fadeDraft(draft() as unknown as ThesisDraft);
    expect(faded.killConditions).toEqual([{ kind: "evidence", convictionBelow: 0.2 }]);
    expect(faded.assumptions[0]).toMatch(/^Fade:/);
  });

  it("is an involution on stance", () => {
    const d = draft() as unknown as ThesisDraft;
    expect(fadeDraft(fadeDraft(d)).stance).toBe(d.stance);
  });
});

describe("compileThesis with fade", () => {
  it("a bullish post becomes a short thesis at risk dial 3, with default kill conditions", async () => {
    const llm = createMockLlm({ objects: [draft()] });
    const thesis = thesisOf(await compileThesis(input(3), { llm, catalog: mainnet, clock }, { fade: true }));
    expect(thesis.direction).toBe("short");
    expect(thesis.exposures[0]).toMatchObject({ sign: -1, assets: ["HBAR"] });
    expect(thesis.killConditions.map((k) => k.kind).sort()).toEqual(["drawdownBelow", "evidence", "timeAfter"]);
    expect(thesis.killConditions.some((k) => k.kind === "priceCross")).toBe(false);
  });

  it("a bearish post becomes a long thesis, allowed at every dial", async () => {
    const thesis = thesisOf(await compileThesis(input(0), { llm: createMockLlm({ objects: [draft({ stance: "bearish" })] }), catalog: mainnet, clock }, { fade: true }));
    expect(thesis.direction).toBe("long");
    expect(thesis.exposures[0]?.sign).toBe(1);
  });

  it("fading a bullish post below risk dial 3 is rejected with the short-position reason (no silent downgrade)", async () => {
    const r = await compileThesis(input(1), { llm: createMockLlm({ objects: [draft()] }), catalog: mainnet, clock }, { fade: true });
    expect(r).toMatchObject({ ok: false, rejected: { reason: expect.stringContaining("risk dial 3") } });
  });

  it("without the option nothing changes", async () => {
    const thesis = thesisOf(await compileThesis(input(1), { llm: createMockLlm({ objects: [draft()] }), catalog: mainnet, clock }));
    expect(thesis.direction).toBe("long");
    expect(thesis.killConditions.some((k) => k.kind === "priceCross")).toBe(true);
  });
});
