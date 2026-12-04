// Fakes for API tests: a deterministic thesis/plan, a recording executor and an in-memory GraphEvents with replay.
import { parseEnv } from "../config/env.js";
import type { Db } from "../db/client.js";
import { createMockHcsPublisher } from "../hcs/mock.js";
import type { MirrorClient } from "../lib/mirror.js";
import type { ExecutorPort, GraphEvents, LlmClient } from "../shared/ports.js";
import {
  defaultProfile,
  type BasketPlan,
  type ExecutionReport,
  type GraphEvent,
  type PlanBasketInput,
  type Profile,
  type Thesis,
  type ThesisResult,
} from "../shared/schemas.js";
import { createApi, type ApiDeps } from "./index.js";
import { createMemoryTakeRepo, type MemoryTakeRepo } from "./repo.memory.js";

export const sampleThesis: Thesis = {
  direction: "long",
  exposures: [{ factor: "HBAR beta", sign: 1, assets: ["HBAR", "SAUCE"] }],
  horizonDays: 14,
  confidence: 0.6,
  assumptions: ["HBAR holds $0.04", "ETF inflows continue"],
  killConditions: [
    { kind: "priceCross", pair: "HBAR/USD", op: "<", level: 0.04 },
    { kind: "evidence", convictionBelow: 0.2 },
  ],
};

export function samplePlan(input: PlanBasketInput): BasketPlan {
  return {
    plan: {
      version: 1,
      takeId: input.takeId,
      network: input.network,
      notionalUsd: input.amountUsd,
      steps: [
        {
          id: "s1",
          kind: "evm",
          venue: "saucerswap_v2",
          action: "swap",
          params: {},
          dependsOn: [],
          preconditions: [],
          compensation: { action: "keepAsCash", description: "keep USDC", params: {} },
          requiresSimulation: true,
          idempotencyKey: `${input.takeId}:s1`,
          legId: "leg1",
          usdValue: input.amountUsd,
        },
      ],
    },
    legs: [
      {
        id: "leg1",
        venue: "saucerswap_v2",
        action: "swap",
        asset: "HBAR",
        weight: 1,
        amountUsd: input.amountUsd,
        reason: "Direct spot exposure to HBAR",
        gainsIfRight: "HBAR price up means the position gains",
        stepIds: ["s1"],
        status: "planned",
      },
    ],
  };
}

export interface FakeExecutor extends ExecutorPort {
  executed: { takeId: string; dryRun?: boolean }[];
  exited: { takeId: string; reason: string; source: string }[];
}

export function createFakeExecutor(): FakeExecutor {
  const executed: FakeExecutor["executed"] = [];
  const exited: FakeExecutor["exited"] = [];
  const report = (takeId: string, status: ExecutionReport["status"]): ExecutionReport => ({ takeId, status, steps: [], dryRun: true, hcs: [] });
  return {
    executed,
    exited,
    async executePlan(takeId, _plan, options) {
      executed.push({ takeId, dryRun: options?.dryRun });
      return report(takeId, "open");
    },
    async exitTake(takeId, reason, source) {
      exited.push({ takeId, reason, source });
      return report(takeId, "closed");
    },
    async status(takeId) {
      return { takeId, status: "open", legs: [], steps: [], pnlUsd: 1.5, updatedAt: new Date().toISOString() };
    },
  };
}

export interface FakeGraphEvents extends GraphEvents {
  history: Map<string, GraphEvent[]>;
}

export function createFakeGraphEvents(): FakeGraphEvents {
  const handlers = new Map<string, Set<(e: GraphEvent) => void>>();
  const history = new Map<string, GraphEvent[]>();
  return {
    history,
    publish(takeId, event) {
      history.set(takeId, [...(history.get(takeId) ?? []), event]);
      for (const h of handlers.get(takeId) ?? []) h(event);
    },
    subscribe(takeId, handler) {
      const set = handlers.get(takeId) ?? new Set();
      set.add(handler);
      handlers.set(takeId, set);
      return () => set.delete(handler);
    },
    replay(takeId, sinceSeq = 0) {
      return (history.get(takeId) ?? []).slice(sinceSeq);
    },
  };
}

export interface TestApi {
  app: ReturnType<typeof createApi>;
  repo: MemoryTakeRepo;
  executor: FakeExecutor;
  events: FakeGraphEvents;
  deps: ApiDeps;
  profile: Profile;
  calls: { compile: number; plan: number };
}

export interface TestApiOptions {
  profile?: Partial<Profile>;
  compileResult?: (call: number) => ThesisResult;
  overrides?: Partial<ApiDeps>;
}

/** createApi wired with fakes only (no database, LLM or network). */
export function createTestApi(options: TestApiOptions = {}): TestApi {
  const repo = createMemoryTakeRepo();
  const executor = createFakeExecutor();
  const events = createFakeGraphEvents();
  const profile = { ...defaultProfile(), ...options.profile };
  const calls = { compile: 0, plan: 0 };
  const llm: LlmClient = {
    async generateObject() {
      throw new Error("llm must not be called in API tests");
    },
    async generateText() {
      throw new Error("llm must not be called in API tests");
    },
  };
  const deps: ApiDeps = {
    env: parseEnv({}),
    db: {} as Db,
    executor,
    events,
    hcs: createMockHcsPublisher(),
    llm,
    mirror: {} as MirrorClient,
    repo,
    compileThesis: async () => {
      calls.compile += 1;
      return options.compileResult ? options.compileResult(calls.compile) : { ok: true, thesis: sampleThesis };
    },
    planBasket: async (input) => {
      calls.plan += 1;
      return samplePlan(input);
    },
    getProfile: async () => profile,
    saveProfile: async (p) => ({ ...p, version: p.version + 1 }),
    sanitize: (text) => text.replace(/<\/?(graph|node)[^>]*>/gi, ""),
    readTimeline: async () => [],
    heartbeatMs: 60_000,
    ...options.overrides,
  };
  return { app: createApi(deps), repo, executor, events, deps, profile, calls };
}
