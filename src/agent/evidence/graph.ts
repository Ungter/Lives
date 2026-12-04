// Pure evidence-graph reducer, serialization for the next context, and snapshot hashing (PROPOSAL 6.10).
import { hashJson } from "../../lib/hash.js";
import {
  GraphNodeSchema,
  type GraphNode,
  type GraphNodeType,
  type GraphOp,
  type GraphState,
} from "../../shared/schemas.js";

export interface ApplyGraphOpsResult {
  state: GraphState;
  applied: GraphOp[];
  rejected: { op: GraphOp; reason: string }[];
}

export interface ApplyOptions {
  /** ISO time stamped on new nodes. Omitted: nodes carry no createdAt (the database default applies when persisted). */
  now?: string;
}

export const MAX_NODE_CONTENT = 8_000;

const ID_PREFIX: Record<GraphNodeType, string> = {
  goal: "g",
  subgoal: "s",
  hypothesis: "h",
  finding: "f",
  dead_end: "x",
  decision: "d",
};

export function emptyGraphState(takeId: string, conviction = 0.5): GraphState {
  return { takeId, nodes: {}, edges: [], conviction };
}

/** Next free id for a node type: g1, s1, h1, f1, x1, d1 ... */
export function nextNodeId(nodes: Readonly<Record<string, GraphNode>>, type: GraphNodeType, skip: ReadonlySet<string> = new Set()): string {
  let candidate = nextId(nodes, type);
  while (skip.has(candidate)) candidate = `${ID_PREFIX[type]}${Number(candidate.slice(1)) + 1}`;
  return candidate;
}

function nextId(nodes: Readonly<Record<string, GraphNode>>, type: GraphNodeType): string {
  const prefix = ID_PREFIX[type];
  let max = 0;
  for (const id of Object.keys(nodes)) {
    const m = new RegExp(`^${prefix}(\\d+)$`).exec(id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `${prefix}${max + 1}`;
}

function reaches(edges: readonly { from: string; to: string }[], start: string, target: string): boolean {
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === target) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    for (const edge of edges) if (edge.from === current) stack.push(edge.to);
  }
  return false;
}

function cloneState(state: GraphState): GraphState {
  return { takeId: state.takeId, conviction: state.conviction, nodes: { ...state.nodes }, edges: [...state.edges] };
}

/**
 * Pure reducer: applies add / edit / link / remove / fold / unfold in order. An invalid op is returned in `rejected` with a reason and the
 * state is left untouched by it; later ops still apply. Edges run from -> to, and `to.parents` mirrors incoming edges.
 */
export function applyGraphOps(state: GraphState, ops: readonly GraphOp[], options: ApplyOptions = {}): ApplyGraphOpsResult {
  const next = cloneState(state);
  const applied: GraphOp[] = [];
  const rejected: ApplyGraphOpsResult["rejected"] = [];

  for (const op of ops) {
    const reason = applyOne(next, op, options);
    if (reason === undefined) applied.push(op);
    else rejected.push({ op, reason });
  }
  return { state: next, applied, rejected };
}

function applyOne(state: GraphState, op: GraphOp, options: ApplyOptions): string | undefined {
  switch (op.op) {
    case "add": {
      const draft = op.node;
      if (draft.content.trim().length === 0) return "empty content";
      if (draft.content.length > MAX_NODE_CONTENT) return `content longer than ${MAX_NODE_CONTENT} characters`;
      const id = draft.id ?? nextId(state.nodes, draft.type);
      if (state.nodes[id]) return `node ${id} already exists`;
      if (draft.type === "finding" && !draft.source) return "finding needs a source";
      const parents = [...new Set(draft.parents ?? [])];
      for (const p of parents) if (!state.nodes[p]) return `unknown parent ${p}`;
      if ((draft.status === "supported" || draft.status === "disproved") && draft.type !== "hypothesis") {
        return `status ${draft.status} is only valid on hypotheses`;
      }
      const node = GraphNodeSchema.parse({
        id,
        takeId: state.takeId,
        type: draft.type,
        content: draft.content,
        source: draft.source,
        status: draft.status ?? "active",
        visible: true,
        parents,
        meta: draft.meta ?? {},
        createdAt: options.now,
      });
      state.nodes[id] = node;
      for (const p of parents) state.edges.push({ from: p, to: id });
      return undefined;
    }

    case "edit": {
      const node = state.nodes[op.id];
      if (!node) return `unknown node ${op.id}`;
      const { patch } = op;
      if (patch.content !== undefined) {
        if (patch.content.trim().length === 0) return "empty content";
        if (patch.content.length > MAX_NODE_CONTENT) return `content longer than ${MAX_NODE_CONTENT} characters`;
      }
      if ((patch.status === "supported" || patch.status === "disproved") && node.type !== "hypothesis") {
        return `status ${patch.status} is only valid on hypotheses`;
      }
      state.nodes[op.id] = {
        ...node,
        content: patch.content ?? node.content,
        status: patch.status ?? node.status,
        source: patch.source ?? node.source,
        meta: patch.meta ? { ...node.meta, ...patch.meta } : node.meta,
      };
      return undefined;
    }

    case "link": {
      const from = state.nodes[op.from];
      const to = state.nodes[op.to];
      if (!from) return `unknown node ${op.from}`;
      if (!to) return `unknown node ${op.to}`;
      if (op.from === op.to) return "self link";
      if (state.edges.some((e) => e.from === op.from && e.to === op.to)) return "link already exists";
      if (reaches(state.edges, op.to, op.from)) return "link would create a cycle";
      state.edges.push(op.relation === undefined ? { from: op.from, to: op.to } : { from: op.from, to: op.to, relation: op.relation });
      state.nodes[op.to] = { ...to, parents: [...to.parents, op.from] };
      return undefined;
    }

    case "remove": {
      const node = state.nodes[op.id];
      if (!node) return `unknown node ${op.id}`;
      // Decisions are published to HCS with a graph hash; deleting them would rewrite the audit trail.
      if (node.type === "decision") return "decision nodes cannot be removed";
      delete state.nodes[op.id];
      state.edges = state.edges.filter((e) => e.from !== op.id && e.to !== op.id);
      for (const [id, other] of Object.entries(state.nodes)) {
        if (other.parents.includes(op.id)) state.nodes[id] = { ...other, parents: other.parents.filter((p) => p !== op.id) };
      }
      return undefined;
    }

    case "fold": {
      for (const id of op.ids) if (!state.nodes[id]) return `unknown node ${id}`;
      for (const id of new Set(op.ids)) {
        const node = state.nodes[id]!;
        state.nodes[id] = { ...node, visible: false, meta: { ...node.meta, foldedSummary: op.summary } };
      }
      return undefined;
    }

    case "unfold": {
      for (const id of op.ids) if (!state.nodes[id]) return `unknown node ${id}`;
      for (const id of new Set(op.ids)) {
        const node = state.nodes[id]!;
        const { foldedSummary: _dropped, ...meta } = node.meta;
        state.nodes[id] = { ...node, visible: true, meta };
      }
      return undefined;
    }
  }
}

/** Hypothesis status as the UI names it: open | supported | disproved. */
export function hypothesisStatus(node: Pick<GraphNode, "type" | "status">): "open" | "supported" | "disproved" | undefined {
  if (node.type !== "hypothesis") return undefined;
  if (node.status === "supported") return "supported";
  if (node.status === "disproved") return "disproved";
  return "open";
}

function oneLine(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/**
 * Text for the next model context: visible nodes in full, folded nodes as one-line stubs the model can unfold, then edges and the
 * current conviction. Untrusted content in nodes is already sanitized when the nodes were created from posts and news.
 */
export function serializeGraph(state: GraphState, options: { includeFolded?: boolean } = {}): string {
  const includeFolded = options.includeFolded ?? true;
  const lines: string[] = [`<graph_state take="${state.takeId}" conviction="${state.conviction.toFixed(3)}">`];
  const ids = Object.keys(state.nodes).sort(compareIds);
  for (const id of ids) {
    const node = state.nodes[id]!;
    if (node.visible) {
      const bits = [node.type, node.status !== "active" ? node.status : undefined];
      const source = node.source ? ` source=${node.source.type}${node.source.ref ? `:${node.source.ref}` : ""}` : "";
      const label = node.meta.polarity !== undefined ? ` p=${node.meta.polarity} s=${node.meta.strength ?? "?"}` : "";
      lines.push(`- ${id} [${bits.filter(Boolean).join(", ")}]${source}${label}: ${node.content}`);
    } else if (includeFolded) {
      lines.push(`- ${id} [${node.type}, folded]: ${oneLine(node.meta.foldedSummary ?? node.content, 120)} (unfold to restore)`);
    }
  }
  for (const e of state.edges) lines.push(`  ${e.from} -> ${e.to}${e.relation ? ` (${e.relation})` : ""}`);
  lines.push("</graph_state>");
  return lines.join("\n");
}

function compareIds(a: string, b: string): number {
  const ma = /^([a-z]+)(\d+)$/.exec(a);
  const mb = /^([a-z]+)(\d+)$/.exec(b);
  if (ma && mb && ma[1] === mb[1]) return Number(ma[2]) - Number(mb[2]);
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Hash input for a snapshot: nodes and edges without timestamps, sorted, so anyone can recompute it from the op log. */
export function snapshotOf(state: GraphState): Record<string, unknown> {
  const nodes = Object.keys(state.nodes)
    .sort(compareIds)
    .map((id) => {
      const { createdAt: _createdAt, ...rest } = state.nodes[id]!;
      return rest;
    });
  const edges = [...state.edges].sort((a, b) => (a.from + ">" + a.to < b.from + ">" + b.to ? -1 : 1));
  return { takeId: state.takeId, conviction: state.conviction, nodes, edges };
}

/** `sha256:<hex>` of the graph snapshot; published as `hashes.graph` on EVIDENCE and CONVICTION envelopes. */
export function graphSnapshotHash(state: GraphState): `sha256:${string}` {
  return hashJson(snapshotOf(state));
}
