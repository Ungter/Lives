// Auto layout for the evidence graph: left-to-right layers (longest path from the sources), rows ordered by the
// average row of their parents so edges cross less. Deterministic, dependency-free, tolerant of cycles.
import type { GraphEdge, GraphNode, GraphNodeType } from "./api";

export const NODE_WIDTH = 250;
export const NODE_BASE_HEIGHT = 92;
const COL_GAP = 110;
const ROW_GAP = 28;

const TYPE_ORDER: Record<GraphNodeType, number> = { goal: 0, subgoal: 1, hypothesis: 2, finding: 3, decision: 4, dead_end: 5 };

export function nodeHeight(node: GraphNode): number {
  const lines = Math.ceil(node.content.length / 34);
  return NODE_BASE_HEIGHT + Math.min(Math.max(lines - 2, 0), 6) * 17;
}

export interface Positioned {
  id: string;
  x: number;
  y: number;
  rank: number;
}

export function layoutGraph(nodes: readonly GraphNode[], edges: readonly GraphEdge[]): Map<string, Positioned> {
  const ids = new Set(nodes.map((n) => n.id));
  const live = edges.filter((e) => ids.has(e.from) && ids.has(e.to) && e.from !== e.to);

  // Ranks by relaxation. Bounded passes keep cycles from looping forever.
  const rank = new Map<string, number>(nodes.map((n) => [n.id, 0]));
  for (let pass = 0; pass < nodes.length; pass++) {
    let changed = false;
    for (const e of live) {
      const next = rank.get(e.from)! + 1;
      if (next > rank.get(e.to)! && next < nodes.length) {
        rank.set(e.to, next);
        changed = true;
      }
    }
    if (!changed) break;
  }

  const layers = new Map<number, GraphNode[]>();
  const order = new Map(nodes.map((n, i) => [n.id, i]));
  for (const n of nodes) layers.set(rank.get(n.id)!, [...(layers.get(rank.get(n.id)!) ?? []), n]);

  const parents = new Map<string, string[]>();
  for (const e of live) parents.set(e.to, [...(parents.get(e.to) ?? []), e.from]);

  const rowOf = new Map<string, number>();
  const out = new Map<string, Positioned>();
  const maxRank = Math.max(0, ...rank.values());
  const heights: number[] = [];

  for (let r = 0; r <= maxRank; r++) {
    const layer = layers.get(r) ?? [];
    const barycenter = (n: GraphNode): number => {
      const ps = (parents.get(n.id) ?? []).map((p) => rowOf.get(p)).filter((v): v is number => v !== undefined);
      return ps.length > 0 ? ps.reduce((a, b) => a + b, 0) / ps.length : Number.POSITIVE_INFINITY;
    };
    layer.sort((a, b) => {
      const ba = barycenter(a);
      const bb = barycenter(b);
      if (ba !== bb) return ba === Number.POSITIVE_INFINITY ? 1 : bb === Number.POSITIVE_INFINITY ? -1 : ba - bb;
      return TYPE_ORDER[a.type] - TYPE_ORDER[b.type] || order.get(a.id)! - order.get(b.id)!;
    });
    let y = 0;
    layer.forEach((n, i) => {
      rowOf.set(n.id, i);
      out.set(n.id, { id: n.id, x: r * (NODE_WIDTH + COL_GAP), y, rank: r });
      y += nodeHeight(n) + ROW_GAP;
    });
    heights[r] = y - ROW_GAP;
  }

  // Center every layer vertically on the tallest one.
  const tallest = Math.max(0, ...heights.filter((h) => h !== undefined));
  for (const p of out.values()) p.y += (tallest - (heights[p.rank] ?? 0)) / 2;
  return out;
}
