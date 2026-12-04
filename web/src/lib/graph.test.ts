import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GraphEvent, GraphNode, GraphResponse } from "./api";
import { ancestorsOf, applyEvent, fromSnapshot, visibleEdges } from "./graphState";
import { layoutGraph } from "./layout";

const node = (id: string, type: GraphNode["type"], extra: Partial<GraphNode> = {}): GraphNode => ({
  id,
  takeId: "t",
  type,
  content: `${type} ${id}`,
  status: "active",
  visible: true,
  parents: [],
  meta: {},
  ...extra,
});

const ts = "2026-01-01T00:00:00.000Z";
const snapshot: GraphResponse = {
  takeId: "t",
  nodes: [node("goal", "goal"), node("h1", "hypothesis", { parents: ["goal"] })],
  edges: [{ from: "goal", to: "h1" }],
  conviction: 0.5,
  history: [{ value: 0.5, delta: 0, at: ts }],
  thresholds: { tauTrim: 0.4, tauExit: 0.2 },
};

describe("graph state", () => {
  it("builds from a snapshot and adds streamed nodes with their implied edges", () => {
    let state = fromSnapshot(snapshot);
    const finding = node("f1", "finding", { meta: { bearsOn: ["h1"], polarity: -1, strength: 0.7 } });
    const event: GraphEvent = { kind: "graph_ops", takeId: "t", ts, ops: [{ op: "add", node: { id: "f1" } }], nodes: [finding] };
    state = applyEvent(state, event);
    assert.deepEqual(Object.keys(state.nodes).sort(), ["f1", "goal", "h1"]);
    assert.ok(visibleEdges(state).some((e) => e.from === "f1" && e.to === "h1" && e.relation === "bears_on"));
    // idempotent replay
    const again = applyEvent(state, event);
    assert.equal(visibleEdges(again).length, visibleEdges(state).length);
  });

  it("turns a hypothesis red (disproved) via an edit snapshot, links and removes nodes", () => {
    let state = fromSnapshot(snapshot);
    state = applyEvent(state, { kind: "graph_ops", takeId: "t", ts, ops: [{ op: "edit", id: "h1" }], nodes: [node("h1", "hypothesis", { parents: ["goal"], status: "disproved" })] });
    assert.equal(state.nodes.h1?.status, "disproved");

    state = applyEvent(state, { kind: "graph_ops", takeId: "t", ts, ops: [{ op: "add", node: { id: "d1" } }], nodes: [node("d1", "decision")] });
    state = applyEvent(state, { kind: "graph_ops", takeId: "t", ts, ops: [{ op: "link", from: "h1", to: "d1", relation: "justifies" }], nodes: [] });
    assert.ok(visibleEdges(state).some((e) => e.from === "h1" && e.to === "d1" && e.relation === "justifies"));

    state = applyEvent(state, { kind: "graph_ops", takeId: "t", ts, ops: [{ op: "remove", id: "d1" }], nodes: [] });
    assert.equal(state.nodes.d1, undefined);
    assert.ok(!visibleEdges(state).some((e) => e.to === "d1"));
  });

  it("drops folded (invisible) nodes", () => {
    let state = fromSnapshot(snapshot);
    state = applyEvent(state, { kind: "graph_ops", takeId: "t", ts, ops: [{ op: "fold", ids: ["h1"], summary: "folded" }], nodes: [node("h1", "hypothesis", { visible: false })] });
    assert.equal(state.nodes.h1, undefined);
    assert.equal(visibleEdges(state).length, 0);
  });

  it("tracks conviction and ignores a duplicate point", () => {
    let state = fromSnapshot(snapshot);
    const ev: GraphEvent = { kind: "conviction", takeId: "t", ts, value: 0.42, delta: -0.08, findingId: "f1" };
    state = applyEvent(state, ev);
    state = applyEvent(state, ev);
    assert.equal(state.conviction, 0.42);
    assert.deepEqual(
      state.history.map((h) => h.value),
      [0.5, 0.42],
    );
  });

  it("traces the evidence behind a decision", () => {
    let state = fromSnapshot(snapshot);
    state = applyEvent(state, {
      kind: "graph_ops",
      takeId: "t",
      ts,
      ops: [],
      nodes: [node("f1", "finding", { meta: { bearsOn: ["h1"] } }), node("f2", "finding"), node("d1", "decision", { parents: ["h1", "f2"] })],
    });
    assert.deepEqual([...ancestorsOf(state, "d1")].sort(), ["f1", "f2", "goal", "h1"]);
    assert.deepEqual([...ancestorsOf(state, "goal")], []);
  });
});

describe("layout", () => {
  it("puts nodes in layers by dependency, left to right, without overlaps", () => {
    const nodes = [node("goal", "goal"), node("h1", "hypothesis"), node("h2", "hypothesis"), node("f1", "finding"), node("d1", "decision")];
    const edges = [
      { from: "goal", to: "h1" },
      { from: "goal", to: "h2" },
      { from: "f1", to: "h1", relation: "bears_on" },
      { from: "h1", to: "d1" },
    ];
    const pos = layoutGraph(nodes, edges);
    const x = (id: string) => pos.get(id)!.x;
    assert.ok(x("goal") < x("h1") && x("h1") < x("d1"));
    assert.equal(x("h1"), x("h2"));
    assert.equal(new Set([...pos.values()].map((p) => `${p.x}:${p.y}`)).size, nodes.length);
    const sameLayer = [...pos.values()].filter((p) => p.rank === pos.get("h1")!.rank).sort((a, b) => a.y - b.y);
    assert.ok(sameLayer.length >= 2 && sameLayer[1]!.y - sameLayer[0]!.y >= 92);
  });

  it("terminates on cycles and ignores edges to unknown nodes", () => {
    const nodes = [node("a", "goal"), node("b", "hypothesis")];
    const pos = layoutGraph(nodes, [
      { from: "a", to: "b" },
      { from: "b", to: "a" },
      { from: "a", to: "ghost" },
    ]);
    assert.equal(pos.size, 2);
  });
});
