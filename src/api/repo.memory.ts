// In-memory TakeRepo: the fake injected by route tests and usable for a database-free demo.
import type { GraphNode, TakeStatus } from "../shared/schemas.js";
import { deriveEdges, type AutonomyLevel, type CompiledTake, type NewTake, type TakeRepo } from "./repo.js";
import type { ExecutionRecord, GraphEdge, GraphSnapshot, Intake, KillConditionRecord, LocalHcsRecord, TakeRecord, TakeSummary } from "./types.js";

export interface MemoryTakeRepo extends TakeRepo {
  autonomy: Map<string, AutonomyLevel>;
  /** Test helpers that stand in for lanes writing to the database. */
  addExecution(takeId: string, record: ExecutionRecord): void;
  setGraph(takeId: string, nodes: GraphNode[], links?: GraphEdge[], conviction?: number): void;
  setLocalHcs(takeId: string, records: LocalHcsRecord[]): void;
  setKillStatus(takeId: string, index: number, status: KillConditionRecord["status"]): void;
}

export function createMemoryTakeRepo(options: { now?: () => Date } = {}): MemoryTakeRepo {
  const now = options.now ?? (() => new Date());
  const takes = new Map<string, TakeRecord>();
  const kills = new Map<string, KillConditionRecord[]>();
  const execs = new Map<string, ExecutionRecord[]>();
  const graphs = new Map<string, GraphSnapshot>();
  const hcs = new Map<string, LocalHcsRecord[]>();
  const autonomy = new Map<string, AutonomyLevel>();
  const touch = (t: TakeRecord) => {
    t.updatedAt = now().toISOString();
  };
  const need = (id: string): TakeRecord => {
    const t = takes.get(id);
    if (!t) throw new Error(`unknown take ${id}`);
    return t;
  };
  const clone = <T>(v: T): T => structuredClone(v);

  return {
    autonomy,
    async ensureUser(userId) {
      return { autonomyLevel: autonomy.get(userId) ?? "threshold" };
    },
    async insertTake(take: NewTake) {
      if (takes.has(take.id)) throw new Error(`duplicate take ${take.id}`);
      const ts = now().toISOString();
      takes.set(take.id, {
        id: take.id,
        userId: take.userId,
        source: take.source ?? "app",
        text: take.text,
        status: take.status ?? "draft",
        network: take.network,
        amountUsd: take.amountUsd,
        riskDialOverride: take.riskDialOverride,
        createdAt: ts,
        updatedAt: ts,
        legs: [],
        intake: clone(take.intake),
      });
    },
    async saveCompiled(takeId, c: CompiledTake) {
      const t = need(takeId);
      t.thesis = clone(c.thesis);
      t.thesisHash = c.thesisHash;
      t.legs = clone(c.legs);
      t.plan = clone(c.plan);
      touch(t);
      kills.set(
        takeId,
        c.killConditions.map((condition, i) => ({ id: String(i + 1), condition: clone(condition), enforcement: "offchain", status: "active" })),
      );
    },
    async setIntake(takeId: string, intake: Intake) {
      need(takeId).intake = clone(intake);
    },
    async setStatus(takeId: string, status: TakeStatus) {
      const t = need(takeId);
      t.status = status;
      if (["closed", "rejected", "expired"].includes(status)) t.closedAt ??= now().toISOString();
      touch(t);
    },
    async setHcsTopic(takeId, topicId) {
      need(takeId).hcsTopic = topicId;
    },
    async getTake(takeId) {
      const t = takes.get(takeId);
      return t ? clone(t) : undefined;
    },
    async listTakes(userId, { status, limit }): Promise<TakeSummary[]> {
      return [...takes.values()]
        .filter((t) => t.userId === userId && (!status || t.status === status))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, limit)
        .map((t) => ({
          id: t.id,
          text: t.text,
          status: t.status,
          displayStatus: t.intake.approval === "awaiting_approval" ? "awaiting_approval" : t.status,
          network: t.network,
          amountUsd: t.amountUsd,
          direction: t.thesis?.direction,
          legCount: t.legs.length,
          createdAt: t.createdAt,
          closedAt: t.closedAt,
        }));
    },
    async killConditions(takeId) {
      return clone(kills.get(takeId) ?? []);
    },
    async executions(takeId) {
      return clone(execs.get(takeId) ?? []);
    },
    async graph(takeId) {
      return clone(graphs.get(takeId) ?? { nodes: [], edges: [], conviction: 0.5, history: [] });
    },
    async localHcs(takeId) {
      return clone(hcs.get(takeId) ?? []);
    },
    addExecution(takeId, record) {
      execs.set(takeId, [...(execs.get(takeId) ?? []), record]);
    },
    setGraph(takeId, nodes, links = [], conviction = 0.5) {
      graphs.set(takeId, { nodes: nodes.filter((n) => n.visible), edges: deriveEdges(nodes, links), conviction, history: [] });
    },
    setLocalHcs(takeId, records) {
      hcs.set(takeId, records);
    },
    setKillStatus(takeId, index, status) {
      const k = kills.get(takeId)?.[index];
      if (k) k.status = status;
    },
  };
}
