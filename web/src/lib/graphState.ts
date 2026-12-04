// Pure evidence-graph state: built from GET /takes/:id/graph and updated by streamed GraphEvents (node add/edit/link/remove).
// Event application is idempotent (events carry full node snapshots), so replays and the snapshot/stream overlap are harmless.
import type { GraphEdge, GraphEvent, GraphNode, GraphResponse } from "./api";

export interface GraphState {
  nodes: Record<string, GraphNode>;
  /** keyed "from->to" */
  edges: Record<string, GraphEdge>;
  conviction: number;
  history: { value: number; at: string; findingId?: string }[];
}

const MAX_HISTORY = 200;
const edgeKey = (e: { from: string; to: string }) => `${e.from}->${e.to}`;

export function emptyGraph(): GraphState {
  return { nodes: {}, edges: {}, conviction: 0.5, history: [] };
}

/** Edges implied by a node itself: parent -> node, and finding -> hypothesis (bearsOn). */
export function impliedEdges(node: GraphNode): GraphEdge[] {
  return [
    ...node.parents.map((from) => ({ from, to: node.id })),
    ...(node.meta.bearsOn ?? []).map((to) => ({ from: node.id, to, relation: "bears_on" })),
  ];
}

function addEdge(edges: Record<string, GraphEdge>, edge: GraphEdge): void {
  if (edge.from === edge.to) return;
  const key = edgeKey(edge);
  const prev = edges[key];
  if (!prev || (!prev.relation && edge.relation)) edges[key] = edge;
}

export function fromSnapshot(snapshot: GraphResponse): GraphState {
  const nodes: Record<string, GraphNode> = {};
  for (const n of snapshot.nodes) if (n.visible) nodes[n.id] = n;
  const edges: Record<string, GraphEdge> = {};
  for (const e of snapshot.edges) addEdge(edges, e);
  return {
    nodes,
    edges,
    conviction: snapshot.conviction,
    history: snapshot.history.map((h) => ({ value: h.value, at: h.at, findingId: h.findingId })),
  };
}

function removeNode(state: GraphState, id: string): void {
  delete state.nodes[id];
  for (const key of Object.keys(state.edges)) {
    const e = state.edges[key]!;
    if (e.from === id || e.to === id) delete state.edges[key];
  }
}

export function applyEvent(prev: GraphState, event: GraphEvent): GraphState {
  const state: GraphState = { ...prev, nodes: { ...prev.nodes }, edges: { ...prev.edges }, history: prev.history };
  switch (event.kind) {
    case "graph_ops": {
      for (const node of event.nodes) {
        if (node.visible) {
          state.nodes[node.id] = node;
          for (const e of impliedEdges(node)) addEdge(state.edges, e);
        } else {
          removeNode(state, node.id);
        }
      }
      for (const op of event.ops) {
        if (op.op === "remove") removeNode(state, op.id);
        else if (op.op === "link") addEdge(state.edges, { from: op.from, to: op.to, relation: op.relation });
      }
      return state;
    }
    case "conviction": {
      state.conviction = event.value;
      const last = prev.history.at(-1);
      // An event that also made it into the snapshot must not draw a second point.
      if (last && last.value === event.value && last.findingId === event.findingId) return state;
      state.history = [...prev.history, { value: event.value, at: event.ts, findingId: event.findingId }].slice(-MAX_HISTORY);
      return state;
    }
    default:
      return prev;
  }
}

/** Edges whose endpoints both exist (a link may arrive before its node). */
export function visibleEdges(state: GraphState): GraphEdge[] {
  return Object.values(state.edges).filter((e) => state.nodes[e.from] && state.nodes[e.to]);
}

/** Every node that leads into `id` (the evidence behind a decision), excluding `id` itself. */
export function ancestorsOf(state: GraphState, id: string): Set<string> {
  const incoming = new Map<string, string[]>();
  for (const e of visibleEdges(state)) incoming.set(e.to, [...(incoming.get(e.to) ?? []), e.from]);
  const seen = new Set<string>();
  const stack = [...(incoming.get(id) ?? [])];
  while (stack.length > 0) {
    const next = stack.pop()!;
    if (seen.has(next) || next === id) continue;
    seen.add(next);
    stack.push(...(incoming.get(next) ?? []));
  }
  return seen;
}
