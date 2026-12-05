// The evidence feed a take sells over x402 (reverse direction of PROPOSAL 6.13): the current evidence graph (visible nodes and edges),
// the conviction series and the graph snapshot hash that the EVIDENCE / CONVICTION envelopes carry, so a buyer can check the feed
// against HCS. Positions, legs, amounts and accounts are not part of it; the goal node carries the take's own (sanitized) text, so
// selling is an owner decision (X402_SELL_ENABLED, off by default).
import { convictionSeries, graphSnapshotHash, loadGraphState } from "../agent/evidence/index.js";
import type { Db } from "../db/client.js";
import type { GraphNode } from "../shared/schemas.js";

export interface EvidenceFeed {
  takeId: string;
  status: string;
  network: string;
  asOf: string;
  conviction: number;
  graphHash: string;
  nodes: GraphNode[];
  edges: { from: string; to: string; relation?: string }[];
  history: { value: number; delta: number; findingId?: string; at: string }[];
}

export async function loadEvidenceFeed(db: Db, takeId: string, now: Date = new Date()): Promise<EvidenceFeed | undefined> {
  const take = await db.query<{ status: string; network: string }>("SELECT status, network FROM takes WHERE id = $1", [takeId]);
  const row = take.rows[0];
  if (!row) return undefined;
  const state = await loadGraphState(db, takeId);
  const history = await convictionSeries(db, takeId);
  const nodes = Object.values(state.nodes).filter((n) => n.visible);
  const visible = new Set(nodes.map((n) => n.id));
  return {
    takeId,
    status: row.status,
    network: row.network,
    asOf: now.toISOString(),
    conviction: state.conviction,
    graphHash: graphSnapshotHash(state),
    nodes,
    edges: state.edges.filter((e) => visible.has(e.from) && visible.has(e.to)),
    history,
  };
}
