// Persistence port of the API. The Postgres implementation is repo.pg.ts; repo.memory.ts is the in-memory fake used by route tests.
import type { GraphNode, KillCondition, Leg, Plan, TakeStatus, Thesis } from "../shared/schemas.js";
import type {
  ExecutionRecord,
  GraphEdge,
  GraphSnapshot,
  Intake,
  KillConditionRecord,
  LocalHcsRecord,
  TakeRecord,
  TakeSummary,
} from "./types.js";

export type AutonomyLevel = "ask" | "threshold" | "auto";

export interface NewTake {
  id: string;
  userId: string;
  text: string;
  network: "testnet" | "mainnet";
  amountUsd: number;
  riskDialOverride?: number;
  status?: TakeStatus;
  intake: Intake;
  /** Origin of the take (default "app"); `postId` is the X post it came from (unique). */
  source?: "app" | "x";
  postId?: string;
}

export interface CompiledTake {
  thesis: Thesis;
  thesisHash: string;
  killConditions: KillCondition[];
  legs: Leg[];
  plan: Plan;
}

export interface TakeRepo {
  /** Creates the user row when missing (single-user dev mode seam) and returns the autonomy setting. */
  ensureUser(userId: string): Promise<{ autonomyLevel: AutonomyLevel }>;
  insertTake(take: NewTake): Promise<void>;
  /** Persists thesis, kill conditions, legs and plan (replacing earlier ones). */
  saveCompiled(takeId: string, compiled: CompiledTake): Promise<void>;
  setIntake(takeId: string, intake: Intake): Promise<void>;
  setStatus(takeId: string, status: TakeStatus): Promise<void>;
  setHcsTopic(takeId: string, topicId: string): Promise<void>;
  getTake(takeId: string): Promise<TakeRecord | undefined>;
  listTakes(userId: string, options: { status?: TakeStatus; limit: number }): Promise<TakeSummary[]>;
  killConditions(takeId: string): Promise<KillConditionRecord[]>;
  executions(takeId: string): Promise<ExecutionRecord[]>;
  graph(takeId: string): Promise<GraphSnapshot>;
  /** Messages the local hcs_messages index recorded (includes dry-run ones that never reach the mirror node). */
  localHcs(takeId: string): Promise<LocalHcsRecord[]>;
}

/** Edges implied by node parents (parent -> node), `bearsOn` (finding -> hypothesis) and explicit link ops; only between visible nodes. */
export function deriveEdges(nodes: readonly GraphNode[], links: readonly GraphEdge[] = []): GraphEdge[] {
  const visible = new Set(nodes.filter((n) => n.visible).map((n) => n.id));
  const out = new Map<string, GraphEdge>();
  const add = (edge: GraphEdge) => {
    if (edge.from === edge.to || !visible.has(edge.from) || !visible.has(edge.to)) return;
    const key = `${edge.from}\u0000${edge.to}`;
    const prev = out.get(key);
    if (!prev || (!prev.relation && edge.relation)) out.set(key, edge);
  };
  for (const link of links) add(link);
  for (const node of nodes) {
    for (const parent of node.parents) add({ from: parent, to: node.id });
    for (const target of node.meta.bearsOn ?? []) add({ from: node.id, to: target, relation: "bears_on" });
  }
  return [...out.values()];
}
