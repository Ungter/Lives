import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { GraphOp } from "../../shared/schemas.js";
import { applyGraphOps, emptyGraphState, graphSnapshotHash, hypothesisStatus, serializeGraph } from "./graph.js";
import { foldTurn, isBulky, renderTurn, stubFor, unfoldTurn, type HistoryTurn } from "./history.js";

const TAKE = `0x${"ab".repeat(32)}`;
const base = (): GraphOp[] => [
  { op: "add", node: { type: "goal", content: "Bearish HBAR for a week" } },
  { op: "add", node: { type: "hypothesis", content: "HBAR holds 0.045", parents: ["g1"] } },
  { op: "add", node: { type: "finding", content: "Pyth HBAR/USD 0.046", source: { type: "oracle", ref: "HBAR/USD" }, meta: { polarity: 1, strength: 0.4 } } },
  { op: "link", from: "f1", to: "h1", relation: "supports" },
];

describe("applyGraphOps", () => {
  it("assigns deterministic ids, mirrors parents and edges, and leaves the input state untouched", () => {
    const start = emptyGraphState(TAKE);
    const { state, applied, rejected } = applyGraphOps(start, base());
    expect(rejected).toEqual([]);
    expect(applied).toHaveLength(4);
    expect(Object.keys(state.nodes)).toEqual(["g1", "h1", "f1"]);
    expect(state.nodes.h1!.parents).toEqual(["g1", "f1"]);
    expect(state.edges).toEqual([
      { from: "g1", to: "h1" },
      { from: "f1", to: "h1", relation: "supports" },
    ]);
    expect(Object.keys(start.nodes)).toEqual([]);
    expect(applyGraphOps(emptyGraphState(TAKE), base()).state).toEqual(state);
  });

  it("rejects invalid ops with a reason and still applies the rest", () => {
    const { state } = applyGraphOps(emptyGraphState(TAKE), base());
    const bad: GraphOp[] = [
      { op: "add", node: { type: "finding", content: "no source" } },
      { op: "add", node: { type: "hypothesis", content: "  " } },
      { op: "add", node: { id: "h1", type: "hypothesis", content: "dup" } },
      { op: "add", node: { type: "finding", content: "x", source: { type: "news" }, parents: ["nope"] } },
      { op: "add", node: { type: "finding", content: "y", source: { type: "news" }, status: "disproved" } },
      { op: "edit", id: "zzz", patch: { content: "x" } },
      { op: "edit", id: "f1", patch: { status: "supported" } },
      { op: "link", from: "h1", to: "g1" },
      { op: "link", from: "g1", to: "g1" },
      { op: "link", from: "g1", to: "h1" },
      { op: "remove", id: "zzz" },
      { op: "fold", ids: ["f1", "zzz"], summary: "s" },
      { op: "add", node: { type: "hypothesis", content: "ok" } },
    ];
    const out = applyGraphOps(state, bad);
    expect(out.rejected).toHaveLength(12);
    expect(out.rejected.map((r) => r.reason).join("|")).toMatch(/needs a source.*empty content.*already exists.*unknown parent.*only valid on hypotheses/);
    expect(out.rejected.find((r) => r.op.op === "link" && r.op.from === "h1")?.reason).toMatch(/cycle/);
    expect(out.applied).toHaveLength(1);
    expect(out.state.nodes.h2?.content).toBe("ok");
    expect(out.state.nodes.f1!.visible).toBe(true); // failed fold left no trace
  });

  it("edits merge meta and statuses; remove detaches edges and parents but protects decisions", () => {
    let { state } = applyGraphOps(emptyGraphState(TAKE), base());
    ({ state } = applyGraphOps(state, [
      { op: "edit", id: "h1", patch: { status: "disproved", content: "HBAR broke 0.045" } },
      { op: "edit", id: "f1", patch: { meta: { strength: 0.9 } } },
      { op: "add", node: { type: "decision", content: "exit", parents: ["h1"] } },
    ]));
    expect(hypothesisStatus(state.nodes.h1!)).toBe("disproved");
    expect(state.nodes.f1!.meta).toMatchObject({ polarity: 1, strength: 0.9 });
    const removed = applyGraphOps(state, [
      { op: "remove", id: "f1" },
      { op: "remove", id: "d1" },
    ]);
    expect(removed.rejected.map((r) => r.reason)).toEqual(["decision nodes cannot be removed"]);
    expect(removed.state.nodes.f1).toBeUndefined();
    expect(removed.state.nodes.h1!.parents).toEqual(["g1"]);
    expect(removed.state.edges.some((e) => e.from === "f1" || e.to === "f1")).toBe(false);
  });

  it("hypothesisStatus maps active to open and ignores other node types", () => {
    const { state } = applyGraphOps(emptyGraphState(TAKE), base());
    expect(hypothesisStatus(state.nodes.h1!)).toBe("open");
    expect(hypothesisStatus(state.nodes.f1!)).toBeUndefined();
  });

  it("never produces dangling references or cycles for random op sequences", () => {
    const opArb: fc.Arbitrary<GraphOp> = fc.oneof(
      fc.record({ op: fc.constant("add" as const), node: fc.record({ type: fc.constantFrom("hypothesis" as const, "subgoal" as const, "dead_end" as const), content: fc.string({ minLength: 1 }).filter((s) => s.trim().length > 0), parents: fc.option(fc.array(fc.constantFrom("h1", "s1", "x1", "h2"), { maxLength: 2 }), { nil: undefined }) }) }),
      fc.record({ op: fc.constant("link" as const), from: fc.constantFrom("h1", "s1", "x1", "h2", "h3"), to: fc.constantFrom("h1", "s1", "x1", "h2", "h3") }),
      fc.record({ op: fc.constant("remove" as const), id: fc.constantFrom("h1", "s1", "x1", "h2", "h3") }),
    );
    fc.assert(
      fc.property(fc.array(opArb, { maxLength: 25 }), (ops) => {
        const { state } = applyGraphOps(emptyGraphState(TAKE), ops);
        for (const e of state.edges) {
          if (!state.nodes[e.from] || !state.nodes[e.to]) return false;
          if (!state.nodes[e.to]!.parents.includes(e.from)) return false;
        }
        for (const n of Object.values(state.nodes)) for (const p of n.parents) if (!state.nodes[p]) return false;
        // acyclic: repeatedly drop nodes with no incoming edges
        let edges = [...state.edges];
        let remaining = new Set(Object.keys(state.nodes));
        for (let i = 0; i <= remaining.size + 1; i++) {
          const sources = [...remaining].filter((id) => !edges.some((e) => e.to === id));
          if (sources.length === 0) break;
          remaining = new Set([...remaining].filter((id) => !sources.includes(id)));
          edges = edges.filter((e) => remaining.has(e.from) && remaining.has(e.to));
        }
        return remaining.size === 0;
      }),
      { numRuns: 200 },
    );
  });
});

describe("fold / unfold", () => {
  it("fold hides nodes behind a one-line stub and unfold restores them exactly", () => {
    const { state } = applyGraphOps(emptyGraphState(TAKE), base());
    const folded = applyGraphOps(state, [{ op: "fold", ids: ["f1"], summary: "oracle read 0.046" }]).state;
    expect(folded.nodes.f1).toMatchObject({ visible: false, meta: { foldedSummary: "oracle read 0.046" } });
    expect(folded.nodes.f1!.content).toBe(state.nodes.f1!.content); // original kept
    const text = serializeGraph(folded);
    expect(text).toContain("f1 [finding, folded]: oracle read 0.046");
    expect(text).not.toContain("Pyth HBAR/USD 0.046");
    expect(serializeGraph(folded, { includeFolded: false })).not.toContain("- f1 ");
    const restored = applyGraphOps(folded, [{ op: "unfold", ids: ["f1"] }]).state;
    expect(restored).toEqual(state);
    expect(serializeGraph(restored)).toContain("Pyth HBAR/USD 0.046");
  });

  it("history turns round trip through fold and unfold", () => {
    fc.assert(
      fc.property(fc.jsonValue(), fc.string(), (raw, summary) => {
        const turn: HistoryTurn = { turn: 3, raw, folded: false };
        const folded = foldTurn(turn, summary);
        const restored = unfoldTurn(folded);
        return folded.folded && restored.folded === false && JSON.stringify(restored.raw) === JSON.stringify(raw) && !renderTurn(folded).includes("\n");
      }),
    );
    const bulky: HistoryTurn = { turn: 7, raw: { receipt: "x".repeat(4000) }, folded: false };
    expect(isBulky(bulky.raw)).toBe(true);
    const folded = foldTurn(bulky, "tool receipt, 4000 chars of hex");
    expect(renderTurn(folded)).toBe(stubFor(folded));
    expect(renderTurn(folded).length).toBeLessThan(120);
    expect(renderTurn(unfoldTurn(folded))).toContain("x".repeat(4000));
  });
});

describe("graphSnapshotHash", () => {
  it("is stable, order-independent and ignores timestamps", () => {
    const a = applyGraphOps(emptyGraphState(TAKE), base(), { now: "2026-01-01T00:00:00.000Z" }).state;
    const b = applyGraphOps(emptyGraphState(TAKE), base(), { now: "2027-01-01T00:00:00.000Z" }).state;
    expect(graphSnapshotHash(a)).toBe(graphSnapshotHash(b));
    expect(graphSnapshotHash(a)).toMatch(/^sha256:[0-9a-f]{64}$/);
    const c = applyGraphOps(a, [{ op: "edit", id: "h1", patch: { status: "supported" } }]).state;
    expect(graphSnapshotHash(c)).not.toBe(graphSnapshotHash(a));
  });
});
