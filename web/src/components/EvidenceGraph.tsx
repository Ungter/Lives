"use client";

import "@xyflow/react/dist/style.css";
import {
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import { memo, useEffect, useMemo, useState } from "react";
import type { GraphNode, GraphNodeType } from "@/lib/api";
import { ancestorsOf, visibleEdges, type GraphState } from "@/lib/graphState";
import { layoutGraph, nodeHeight, NODE_WIDTH } from "@/lib/layout";

export const NODE_COLORS: Record<GraphNodeType, string> = {
  // palette variables so the graph follows light/dark (globals.css)
  goal: "var(--node-goal)",
  subgoal: "var(--node-subgoal)",
  hypothesis: "#9a5a00",
  finding: "#1d7a4c",
  dead_end: "#8b877e",
  decision: "#f0461b",
};

const TYPE_LABEL: Record<GraphNodeType, string> = {
  goal: "Goal",
  subgoal: "Leg",
  hypothesis: "Hypothesis",
  finding: "Finding",
  dead_end: "Dead end",
  decision: "Decision",
};

interface EvidenceData extends Record<string, unknown> {
  node: GraphNode;
  dimmed: boolean;
  highlighted: boolean;
  selected: boolean;
}

type EvidenceFlowNode = Node<EvidenceData, "evidence">;

const EvidenceNode = memo(function EvidenceNode({ data }: NodeProps<EvidenceFlowNode>) {
  const { node, dimmed, highlighted, selected } = data;
  const disproved = node.status === "disproved";
  const supported = node.status === "supported";
  const color = disproved ? "#c2361a" : NODE_COLORS[node.type];
  const polarity = node.meta.polarity;
  const classes = ["gnode", disproved ? "disproved" : "", supported ? "supported" : "", dimmed ? "dimmed" : "", highlighted ? "highlighted" : "", selected ? "selected" : ""]
    .filter(Boolean)
    .join(" ");
  return (
    <div className={classes} style={{ borderColor: color, width: NODE_WIDTH, minHeight: nodeHeight(node) - 12, ["--accent" as string]: color }}>
      <Handle type="target" position={Position.Left} className="ghandle" />
      <div className="gnode-head">
        <span className="gnode-type" style={{ background: color }}>
          {TYPE_LABEL[node.type]}
        </span>
        {node.type === "finding" && polarity !== undefined && (
          <span className={`gnode-pol ${polarity > 0 ? "pos" : "neg"}`} title={`${polarity > 0 ? "supports" : "contradicts"}, strength ${(node.meta.strength ?? 0).toFixed(2)}`}>
            {polarity > 0 ? "▲" : "▼"} {(node.meta.strength ?? 0).toFixed(2)}
          </span>
        )}
        {node.status !== "active" && <span className={`gnode-status s-${node.status}`}>{node.status}</span>}
      </div>
      <div className="gnode-body">{node.content}</div>
      {node.source && (node.source.label || node.source.ref) && (
        <div className="gnode-src" title={node.source.ref}>
          {node.source.type}: {node.source.label ?? node.source.ref}
        </div>
      )}
      <Handle type="source" position={Position.Right} className="ghandle" />
    </div>
  );
});

const nodeTypes = { evidence: EvidenceNode };

function Inner({ graph, selected, onSelect }: { graph: GraphState; selected: string | null; onSelect: (id: string | null) => void }) {
  const { fitView } = useReactFlow();
  const nodes = useMemo(() => Object.values(graph.nodes), [graph.nodes]);
  const edges = useMemo(() => visibleEdges(graph), [graph]);
  const positions = useMemo(() => layoutGraph(nodes, edges), [nodes, edges]);
  const lineage = useMemo(() => (selected && graph.nodes[selected] ? ancestorsOf(graph, selected) : null), [graph, selected]);

  const flowNodes: EvidenceFlowNode[] = useMemo(
    () =>
      nodes.map((n) => {
        const p = positions.get(n.id) ?? { x: 0, y: 0 };
        const inLineage = lineage?.has(n.id) ?? false;
        return {
          id: n.id,
          type: "evidence",
          position: { x: p.x, y: p.y },
          data: { node: n, selected: n.id === selected, highlighted: inLineage, dimmed: lineage !== null && !inLineage && n.id !== selected },
          draggable: false,
        };
      }),
    [nodes, positions, lineage, selected],
  );

  const flowEdges: Edge[] = useMemo(
    () =>
      edges.map((e) => {
        const from = graph.nodes[e.from]!;
        const to = graph.nodes[e.to]!;
        const bears = e.relation === "bears_on" && from.type === "finding";
        const polarity = from.meta.polarity;
        let stroke = "#94a3b8";
        if (bears) stroke = polarity === -1 ? "#c2361a" : polarity === 1 ? "#16a34a" : stroke;
        if (to.type === "decision") stroke = NODE_COLORS.decision;
        const active = lineage ? (lineage.has(e.from) || e.from === selected) && (lineage.has(e.to) || e.to === selected) : true;
        return {
          id: `${e.from}->${e.to}`,
          source: e.from,
          target: e.to,
          type: "smoothstep",
          animated: bears,
          label: e.relation && e.relation !== "bears_on" ? e.relation : undefined,
          markerEnd: { type: MarkerType.ArrowClosed, color: stroke },
          style: { stroke, strokeWidth: lineage && active ? 2.6 : 1.6, opacity: active ? 1 : 0.18, strokeDasharray: bears && polarity === -1 ? "6 4" : undefined },
        };
      }),
    [edges, graph.nodes, lineage, selected],
  );

  // Re-fit when the graph grows so new findings are visible as they stream in.
  const count = nodes.length;
  useEffect(() => {
    const t = setTimeout(() => void fitView({ duration: 350, padding: 0.15, maxZoom: 1.1 }), 60);
    return () => clearTimeout(t);
  }, [count, fitView]);

  return (
    <ReactFlow
      nodes={flowNodes}
      edges={flowEdges}
      nodeTypes={nodeTypes}
      fitView
      fitViewOptions={{ padding: 0.15, maxZoom: 1.1 }}
      minZoom={0.2}
      maxZoom={1.6}
      nodesConnectable={false}
      nodesDraggable={false}
      elementsSelectable
      onNodeClick={(_, n) => onSelect(n.id === selected ? null : n.id)}
      onPaneClick={() => onSelect(null)}
      proOptions={{ hideAttribution: true }}
    >
      <Background variant={BackgroundVariant.Dots} gap={18} size={1} />
      <Controls showInteractive={false} />
    </ReactFlow>
  );
}

export function GraphLegend() {
  return (
    <ul className="legend">
      {(Object.keys(NODE_COLORS) as GraphNodeType[]).map((t) => (
        <li key={t}>
          <span className="swatch" style={{ background: NODE_COLORS[t] }} />
          {TYPE_LABEL[t]}
        </li>
      ))}
      <li>
        <span className="swatch" style={{ background: "#c2361a" }} />
        Disproved
      </li>
    </ul>
  );
}

/** Live evidence graph (PROPOSAL 6.10): click a node (e.g. a decision) to light up the evidence behind it. */
export function EvidenceGraph({ graph }: { graph: GraphState }) {
  const [selected, setSelected] = useState<string | null>(null);
  const node = selected ? graph.nodes[selected] : undefined;
  const empty = Object.keys(graph.nodes).length === 0;

  return (
    <div className="graph-wrap">
      <div className="graph-canvas">
        {empty ? (
          <div className="graph-empty">
            <strong>No evidence yet</strong>
            <span className="muted">The graph appears as soon as the agent records the goal, legs and hypotheses, and fills in as findings arrive.</span>
          </div>
        ) : (
          <ReactFlowProvider>
            <Inner graph={graph} selected={selected} onSelect={setSelected} />
          </ReactFlowProvider>
        )}
      </div>
      <GraphLegend />
      {node && (
        <div className="graph-detail">
          <div className="row between">
            <strong>
              {TYPE_LABEL[node.type]} · <span className="muted">{node.id}</span>
            </strong>
            <button className="link-btn" onClick={() => setSelected(null)}>
              Clear
            </button>
          </div>
          <p>{node.content}</p>
          <p className="muted small">
            Status {node.status}
            {node.source ? ` · source ${node.source.type}${node.source.ref ? ` (${node.source.ref})` : ""}` : ""}
            {node.meta.costUsd !== undefined ? ` · data cost ${node.meta.costUsd.toFixed(3)} USD` : ""}
            {node.type === "decision" || ancestorsOf(graph, node.id).size > 0 ? ` · ${ancestorsOf(graph, node.id).size} upstream node(s) highlighted` : ""}
          </p>
        </div>
      )}
    </div>
  );
}
