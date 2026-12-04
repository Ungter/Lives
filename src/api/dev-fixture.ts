// Database-free API for developing and demoing the web UI: `npx tsx src/api/dev-fixture.ts` (port 8787, or API_PORT).
// Uses the in-memory repo and fakes from testing.ts, and streams a scripted evidence graph for every confirmed take:
// findings arrive, a hypothesis is disproved, conviction falls, and the agent records an exit decision.
import { serve } from "@hono/node-server";
import type { GraphNode } from "../shared/schemas.js";
import { createTestApi } from "./testing.js";

const t = createTestApi({ profile: { autonomyThresholdUsd: 100 } });
const base: Pick<GraphNode, "status" | "visible" | "meta" | "parents"> = { status: "active", visible: true, meta: {}, parents: [] };

function script(takeId: string): void {
  const ts = () => new Date().toISOString();
  const node = (n: Partial<GraphNode> & Pick<GraphNode, "id" | "type" | "content">): GraphNode => ({ ...base, takeId, createdAt: ts(), ...n });
  const all = new Map<string, GraphNode>();
  let conviction = 0.62;
  // Keep the repo in step with the stream so GET /takes/:id/graph (a page opened mid-script) matches the events.
  const emit = (nodes: GraphNode[], ops: never[] = []) => {
    for (const n of nodes) all.set(n.id, n);
    t.repo.setGraph(takeId, [...all.values()], [], conviction);
    t.events.publish(takeId, { kind: "graph_ops", takeId, ts: ts(), ops, nodes });
  };
  const move = (delta: number, findingId?: string) => {
    conviction = Math.max(0, Math.min(1, conviction + delta));
    t.repo.setGraph(takeId, [...all.values()], [], conviction);
    t.events.publish(takeId, { kind: "conviction", takeId, ts: ts(), value: conviction, delta, findingId });
  };
  const steps: (() => void)[] = [
    () => emit([node({ id: "goal", type: "goal", content: "Long HBAR over 14 days" })]),
    () => emit([node({ id: "leg1", type: "subgoal", content: "Spot HBAR on SaucerSwap V2", parents: ["goal"] })]),
    () => emit([node({ id: "h1", type: "hypothesis", content: "HBAR holds above $0.04", parents: ["goal"] }), node({ id: "h2", type: "hypothesis", content: "ETF inflows continue", parents: ["goal"] })]),
    () => {
      emit([node({ id: "f1", type: "finding", content: "Pyth HBAR/USD 0.047, +3.1% on 24h", source: { type: "oracle", ref: "HBAR/USD" }, meta: { polarity: 1, strength: 0.5, bearsOn: ["h1"] } })]);
      move(0.06, "f1");
    },
    () => {
      emit([node({ id: "f2", type: "finding", content: "Net ETF outflow reported three days running", source: { type: "news", label: "wire", ref: "https://example.com/etf" }, meta: { polarity: -1, strength: 0.8, bearsOn: ["h2"] } })]);
      move(-0.2, "f2");
    },
    () => emit([node({ id: "h2", type: "hypothesis", content: "ETF inflows continue", parents: ["goal"], status: "disproved" })]),
    () => {
      emit([node({ id: "f3", type: "finding", content: "Pyth HBAR/USD 0.038, below the 0.04 floor", source: { type: "oracle", ref: "HBAR/USD" }, meta: { polarity: -1, strength: 0.9, bearsOn: ["h1"] } })]);
      move(-0.32, "f3");
    },
    () => emit([node({ id: "h1", type: "hypothesis", content: "HBAR holds above $0.04", parents: ["goal"], status: "disproved" })]),
    () => emit([node({ id: "d1", type: "decision", content: "Exit: both assumptions disproved, conviction below tau exit", parents: ["f2", "f3", "h1", "h2"] })]),
  ];
  steps.forEach((step, i) => setTimeout(step, 1_500 + i * 2_000));
}

// Confirming a take starts the script for it.
const executePlan = t.executor.executePlan.bind(t.executor);
t.executor.executePlan = async (takeId, plan, options) => {
  const report = await executePlan(takeId, plan, options);
  script(takeId);
  return report;
};

const port = process.env.API_PORT ? Number(process.env.API_PORT) : 8787;
serve({ fetch: t.app.fetch, port }, (info) => process.stderr.write(`dev fixture API on http://localhost:${info.port}\n`));
