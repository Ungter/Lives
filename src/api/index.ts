// HTTP API (lane E, M1 intake + M8 UI backend). Hono app with every collaborator injected; `startApi` listens via @hono/node-server.
//
// Single-user dev mode: every request acts as the seeded user `deps.userId` (default "default"). The seam for X OAuth / HashPack
// binding is `deps.resolveUser(c)`: return the authenticated user id from the request (session cookie, signed header, ...).
import { serve } from "@hono/node-server";
import { createHash, timingSafeEqual } from "node:crypto";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import type { ZodType, ZodTypeDef } from "zod";
import { operatorFor, type Env } from "../config/env.js";
import { registerX402SellRoutes, type X402SellDeps } from "../x402/server.js";
import type { Db } from "../db/client.js";
import { getCatalog } from "../catalog/index.js";
import { compileThesis } from "../agent/thesis/index.js";
import { planBasket } from "../agent/planner/index.js";
import { sanitizeUntrusted } from "../agent/evidence/index.js";
import { readTopicTimeline, type TimelineEntry } from "../hcs/reader.js";
import { envelopeHash } from "../hcs/envelope.js";
import { createLogger, type Logger } from "../lib/log.js";
import type { MirrorClient } from "../lib/mirror.js";
import { getProfile, saveProfile } from "../memory/index.js";
import { getVenueAdapters } from "../venues/index.js";
import type { AgentTool, Clock, Embeddings, ExecutorPort, GraphEvents, HcsPublisher, LlmClient, Stoppable } from "../shared/ports.js";
import {
  ProfileSchema,
  TakeIdSchema,
  type BasketPlan,
  type CompileThesisInput,
  type HcsEnvelope,
  type Network,
  type PlanBasketInput,
  type Profile,
  type ThesisResult,
} from "../shared/schemas.js";
import { ApiError, errorResponse, invalid, zodDetails } from "./errors.js";
import { hashscanTopicUrl } from "./links.js";
import { createPgTakeRepo } from "./repo.pg.js";
import type { TakeRepo } from "./repo.js";
import { createTakeService } from "./service.js";
import { ArmBodySchema, armConditionalTake } from "../conditional/arm.js";
import { createConditionalTakes, type ConditionalTakes } from "../conditional/controller.js";
import { createSodaxLimitOrders } from "../conditional/limit-order.js";
import { createMemoryConditionalStore, createPgConditionalStore, type ConditionalStore } from "../conditional/store.js";
import { createBindingService, type BindingService } from "../xbot/binding.js";
import { registerBindRoutes } from "../xbot/routes.js";
import { registerEventRoutes } from "./sse.js";
import type { SkepticPort } from "../agent/skeptic/index.js";
import { ClarifyBodySchema, ComposeBodySchema, ConfirmBodySchema, ExitBodySchema, ListQuerySchema, ProfileUpdateSchema } from "./types.js";
import { createMemoryApi, registerMemoryRoutes, type MemoryApi } from "./memory-routes.js";
import { registerPendingRoutes, type PendingDecisionsApi } from "./pending-routes.js";
import { createSkills, type SkillsApi } from "../skills/index.js";
import { registerSkillsRoutes } from "./skills-routes.js";
import { createApprovalService, createOwnerResolver, createPgApprovalStore, registerApprovalRoutes, type ApprovalService } from "../approvals/index.js";
import { createIdentityService, createPgIdentityStore, createPgOutcomeSource, registerIdentityRoutes, type IdentityService } from "../identity/index.js";
import { createLeaderboardService, type LeaderboardApi } from "../leaderboard/service.js";
import { mirrorClientFor } from "../lib/mirror.js";
import { registerLeaderboardRoutes } from "./leaderboard-routes.js";
import { registerStocksRoutes, createStocksApi, type StocksApi } from "./stocks-routes.js";
import { stockGateFromEnv } from "../stocks/index.js";
import type { MorphService } from "../morphs/port.js";
import { registerMorphRoutes } from "./morph-routes.js";
import { createMemoryActivityStore, createPgActivityStore, type ActivityStore } from "../agent/activity-store.js";
import { recordedRun, registerStreamRoutes } from "./stream-routes.js";

export interface ApiDeps {
  env: Env;
  db: Db;
  executor: ExecutorPort;
  events: GraphEvents;
  hcs: HcsPublisher;
  llm: LlmClient;
  mirror: MirrorClient;
  logger?: Logger;

  // Optional overrides. Defaults wire the real lane modules (catalog, thesis, planner, venues, memory, evidence).
  repo?: TakeRepo;
  network?: Network;
  /** Dev-mode user (default "default"). */
  userId?: string;
  /** Auth seam: derive the user id from the request. Default: the single dev user. */
  resolveUser?: (c: Context) => string | Promise<string>;
  compileThesis?: (input: CompileThesisInput) => Promise<ThesisResult>;
  planBasket?: (input: PlanBasketInput) => Promise<BasketPlan>;
  getProfile?: (userId: string) => Promise<Profile>;
  saveProfile?: (profile: Profile) => Promise<Profile>;
  sanitize?: (text: string) => string;
  /** HCS topic timeline reader (default: readTopicTimeline over `mirror`). */
  readTimeline?: (topicId: string) => Promise<TimelineEntry[]>;
  clock?: Clock;
  /** Allowed CORS origins (default: WEB_ORIGIN, comma separated, else http://localhost:3000). */
  webOrigins?: string[];
  /** Owner key (default: API_ACCESS_TOKEN). When set, every request but GET/HEAD/OPTIONS needs `Authorization: Bearer <key>`. */
  accessToken?: string;
  /** SSE keep-alive interval in ms (default 15000). */
  heartbeatMs?: number;
  /** Embeddings for memory consolidation (S5); without them POST /memory/consolidate cannot apply memories. */
  embeddings?: Embeddings;
  /** Memory consolidation service behind /memory/* (default: built from db, llm, hcs, embeddings). */
  memory?: MemoryApi;
  /** Conditional takes (src/conditional): defaults to a pg store (memory store when `repo` is injected) and, on mainnet, SODAX limit orders. */
  conditional?: ConditionalTakes;
  conditionalStore?: ConditionalStore;
  /** Handle binding behind /bind/* (N1): default built from db, mirror and the X_* env. */
  binding?: BindingService;
  /** Evidence agent behind /takes/:id/pending (S6). Without it the routes answer 404 (nothing can be parked). */
  agent?: PendingDecisionsApi;
  /** Skeptic agent (N6) reviewing each proposal between plan and confirm. Absent = no review (the services layer builds it from SKEPTIC_ENABLED). */
  skeptic?: SkepticPort;
  /** Macro skills behind /skills/* (N9). Default: built from db, executor, venue adapters, catalog and hcs. */
  skills?: SkillsApi;
  /** Scheduled-transaction approval inbox behind /approvals (N7). Default: built over db, mirror and hcs (no saga resume without the runtime's). */
  approvals?: ApprovalService;
  /** ERC-8004 identity + reputation behind /identity and /.well-known/agent-registration.json (N5). Default: built over db, mirror and hcs (dry-run sends only). */
  identity?: IdentityService;
  /** x402-gated evidence feed (N4), mounted only when X402_SELL_ENABLED=1. Overrides: facilitator (tests), price source, payee. */
  x402?: Partial<Omit<X402SellDeps, "env" | "db">>;
  /** Tokenized-stock eligibility behind /profile/stocks-eligibility (N2). Default: built over db. */
  stocks?: StocksApi;
  /** Leaderboard behind GET /leaderboard (N11): computed from HCS (mirror node or the local hcs_messages index). Default: built over db and mirror. */
  leaderboard?: LeaderboardApi;
  /** Morph framework (src/morphs): builds each take's live panel after its basket and serves it behind /takes/:id/morph. */
  morphs?: MorphService;
  /** Research tools for the default thesis compiler (src/agent/tools). */
  tools?: AgentTool[];
  /** Where agent steps are kept for GET /takes/:id/activity (default: pg, or memory with an injected repo; null: not kept). */
  activity?: ActivityStore | null;
  /** Cost of one scheduled on-chain check at today's gas price, shown under /meta `checks` (the web's check-interval picker). */
  checkCost?: () => Promise<{ hbarPerCheck: number; reserveHbar: number; usdPerHbar?: number }>;
}

export interface ApiServer extends Stoppable {
  port: number;
}

const DEFAULT_PORT = 8787;

function defaultOrigins(): string[] {
  const raw = process.env.WEB_ORIGIN;
  if (raw) return raw.split(",").map((s) => s.trim()).filter(Boolean);
  return ["http://localhost:3000", "http://127.0.0.1:3000"];
}

async function parseBody<T>(c: Context, schema: ZodType<T, ZodTypeDef, unknown>, options: { allowEmpty?: boolean } = {}): Promise<T> {
  const text = await c.req.text();
  let raw: unknown = {};
  if (text.trim().length > 0) {
    try {
      raw = JSON.parse(text);
    } catch {
      throw invalid("request body must be valid JSON");
    }
  } else if (!options.allowEmpty) {
    throw invalid("request body is required");
  }
  const result = schema.safeParse(raw);
  if (!result.success) throw new ApiError("validation_error", "request validation failed", zodDetails(result.error));
  return result.data;
}

function takeIdParam(c: Context): string {
  const parsed = TakeIdSchema.safeParse(c.req.param("id"));
  if (!parsed.success) throw invalid("invalid take id (expected a bytes32 hex string)");
  return parsed.data;
}

/** Builds the Hono app (no listening). */
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const digest = (text: string): Buffer => createHash("sha256").update(text, "utf8").digest();

/** Middleware: reads pass; any other method needs `Authorization: Bearer <key>` (constant-time compare), else 401 unauthorized. */
export function ownerGate(key: string): MiddlewareHandler {
  const expected = digest(key);
  return async (c, next) => {
    if (READ_METHODS.has(c.req.method)) return next();
    const header = c.req.header("authorization") ?? "";
    const given = /^bearer\s+/i.test(header) ? header.replace(/^bearer\s+/i, "").trim() : "";
    if (given && timingSafeEqual(digest(given), expected)) return next();
    throw new ApiError("unauthorized", given ? "wrong owner key" : "this API is read-only for visitors: creating or changing anything needs the owner key (set it on /profile)");
  };
}

export function createApi(deps: ApiDeps): Hono {
  const logger = deps.logger ?? createLogger("api");
  const network = deps.network ?? deps.env.NETWORK;
  const repo = deps.repo ?? createPgTakeRepo(deps.db);
  const devUser = deps.userId ?? "default";
  const userOf = async (c: Context): Promise<string> => (deps.resolveUser ? await deps.resolveUser(c) : devUser);

  const profileOf = deps.getProfile ?? ((userId: string) => getProfile(deps.db, userId));
  const profileSaver = deps.saveProfile ?? ((profile: Profile) => saveProfile(deps.db, profile));
  const readTimeline = deps.readTimeline ?? ((topicId: string) => readTopicTimeline(deps.mirror, topicId));

  const conditionalStore = deps.conditionalStore ?? (deps.repo ? createMemoryConditionalStore() : createPgConditionalStore(deps.db));
  const sodaxAdapter = network === "mainnet" && !deps.conditional ? getVenueAdapters(network, { env: deps.env, mirror: deps.mirror }).find((v) => v.id === "sodax") : undefined;
  const conditional =
    deps.conditional ??
    createConditionalTakes({
      repo,
      store: conditionalStore,
      network,
      catalog: getCatalog(network),
      events: deps.events,
      clock: deps.clock,
      logger,
      ...(sodaxAdapter ? { limit: createSodaxLimitOrders({ adapter: sodaxAdapter, catalog: getCatalog(network), liveTx: deps.env.LIVE_TX }) } : {}),
    });

  const stockGate = stockGateFromEnv(deps.env, deps.db);
  // Agent steps of every run (GET /takes/:id/activity). Injected repos (tests) get the memory store, like the conditional store.
  const activityStore = deps.activity === null ? undefined : (deps.activity ?? (deps.repo ? createMemoryActivityStore() : createPgActivityStore(deps.db)));
  const service = createTakeService({
    repo,
    executor: deps.executor,
    events: deps.events,
    hcs: deps.hcs,
    network,
    liveTx: deps.env.LIVE_TX,
    compileThesis:
      deps.compileThesis ?? ((input) => compileThesis(input, { llm: deps.llm, catalog: getCatalog(network), clock: deps.clock, ...(deps.tools ? { tools: deps.tools } : {}) })),
    planBasket:
      deps.planBasket ??
      ((input) =>
        Promise.resolve(stockGate.eligible(input.profile.userId)).then((stocksEligible) =>
          planBasket(
            { ...input, stocksEligible },
            {
              llm: deps.llm,
              catalog: getCatalog(network),
              venues: getVenueAdapters(network, { env: deps.env, mirror: deps.mirror }),
              clock: deps.clock,
              stocks: { enabled: stockGate.enabled && network === "mainnet", failureMode: deps.env.STOCK_FAILURE_MODE },
              polymarket: { enabled: deps.env.POLYMARKET_ENABLED && network === "mainnet", budgetUsd: deps.env.POLY_TAKE_BUDGET_USD },
            },
          ),
        )),
    getProfile: profileOf,
    sanitize: deps.sanitize ?? sanitizeUntrusted,
    clock: deps.clock,
    logger,
    conditional,
      ...(deps.skeptic ? { skeptic: deps.skeptic } : {}),
    ...(deps.morphs ? { morphs: deps.morphs } : {}),
  });

  const app = new Hono();

  app.use(
    "*",
    cors({
      origin: deps.webOrigins ?? defaultOrigins(),
      allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
      allowHeaders: ["Content-Type", "Last-Event-ID", "Authorization"],
      maxAge: 600,
    }),
  );
  // A public API (API_ACCESS_TOKEN set) is read-only for visitors: anything that changes state or spends (compose, confirm, exit,
  // profile, approvals, bindings...) needs the owner key. Single-user mode: every caller acts as the owner, so this gate is the auth.
  const accessToken = deps.accessToken ?? deps.env.API_ACCESS_TOKEN;
  if (accessToken) app.use("*", ownerGate(accessToken));
  app.onError((err, c) => errorResponse(c, err, logger));
  app.notFound((c) => c.json({ error: { code: "not_found", message: `no route ${c.req.method} ${c.req.path}` } }, 404));

  app.get("/health", (c) => c.json({ ok: true }));
  // The check cost moves with the gas price and HBAR/USD: computed at most once a minute.
  let checks: { at: number; value?: { hbarPerCheck: number; reserveHbar: number; usdPerHbar?: number } } | undefined;
  const checkCost = async () => {
    const now = Date.now();
    if (!deps.checkCost || (checks && now - checks.at < 60_000)) return checks?.value;
    const value = await deps.checkCost().catch((err: unknown) => {
      logger.warn("check cost unavailable", { err: String(err) });
      return undefined;
    });
    checks = { at: now, ...(value ? { value } : {}) };
    return value;
  };
  app.get("/meta", async (c) => {
    const cost = await checkCost();
    return c.json({ network, liveTx: deps.env.LIVE_TX, dryRun: !deps.env.LIVE_TX, ...(cost ? { checks: cost } : {}) });
  });

  // --- takes ------------------------------------------------------------------------------------------------------------
  // Agent runs are recorded (every step on the take's event bus and in the activity store); the /stream variants also stream them.
  const runDeps = { events: deps.events, ...(activityStore ? { activity: activityStore } : {}), logger, heartbeatMs: deps.heartbeatMs ?? 15_000 };
  registerStreamRoutes(app, {
    ...runDeps,
    compose: async (c) => {
      const body = await parseBody(c, ComposeBodySchema);
      const userId = await userOf(c);
      return () => service.compose(userId, body);
    },
    clarify: async (c) => {
      const { answer } = await parseBody(c, ClarifyBodySchema);
      const userId = await userOf(c);
      const takeId = (await service.loadTake(userId, takeIdParam(c))).id;
      return { takeId, run: () => service.clarify(userId, takeId, answer) };
    },
    confirm: async (c) => {
      const { acknowledgeSkeptic } = await parseBody(c, ConfirmBodySchema, { allowEmpty: true });
      const userId = await userOf(c);
      const takeId = (await service.loadTake(userId, takeIdParam(c))).id;
      return { takeId, run: () => service.confirm(userId, takeId, { acknowledgeSkeptic }) };
    },
    takeIdOf: async (c) => (await service.loadTake(await userOf(c), takeIdParam(c))).id,
  });
  app.post("/takes", async (c) => {
    const body = await parseBody(c, ComposeBodySchema);
    const userId = await userOf(c);
    return c.json(await recordedRun(runDeps, undefined, () => service.compose(userId, body)), 201);
  });
  // Conditional takes ("buy X when its price crosses Y"): arm, list, cancel. Registered before /takes/:id.
  app.post("/takes/conditional", async (c) => {
    const body = await parseBody(c, ArmBodySchema);
    return c.json(await armConditionalTake({ service, clock: deps.clock }, { ...body, userId: await userOf(c), source: "app" }), 201);
  });
  app.get("/takes/conditional", async (c) => {
    const userId = await userOf(c);
    const armed = await service.list(userId, { status: "armed", limit: 200 });
    const pending = (await service.list(userId, { status: "draft", limit: 200 })).filter((t) => t.displayStatus !== "awaiting_approval");
    const entries = await Promise.all(
      [...armed, ...pending].map(async (take) => {
        const trigger = (await conditionalStore.get(take.id)) ?? undefined;
        const condition = trigger?.spec ?? (await repo.getTake(take.id))?.intake.condition;
        return condition ? { take, condition, state: trigger?.state ?? "armed", mechanism: trigger?.mechanism ?? "watcher", intentId: trigger?.intentId, detail: trigger?.detail } : undefined;
      }),
    );
    return c.json({ triggers: entries.filter((e) => e !== undefined) });
  });
  app.post("/takes/:id/cancel", async (c) => c.json(await service.cancel(await userOf(c), takeIdParam(c))));
  app.get("/takes", async (c) => {
    const query = ListQuerySchema.safeParse(c.req.query());
    if (!query.success) throw new ApiError("validation_error", "invalid query", zodDetails(query.error));
    return c.json({ takes: await service.list(await userOf(c), { status: query.data.status, limit: query.data.limit }) });
  });
  app.get("/takes/:id", async (c) => c.json({ take: await service.get(await userOf(c), takeIdParam(c)) }));
  app.post("/takes/:id/clarify", async (c) => {
    const { answer } = await parseBody(c, ClarifyBodySchema);
    const userId = await userOf(c);
    const takeId = takeIdParam(c);
    return c.json(await recordedRun(runDeps, takeId, () => service.clarify(userId, takeId, answer)));
  });
  app.post("/takes/:id/confirm", async (c) => {
    const { acknowledgeSkeptic } = await parseBody(c, ConfirmBodySchema, { allowEmpty: true });
    const userId = await userOf(c);
    const takeId = takeIdParam(c);
    return c.json(await recordedRun(runDeps, takeId, () => service.confirm(userId, takeId, { acknowledgeSkeptic })));
  });
  app.get("/takes/:id/skeptic", async (c) => c.json({ skeptic: (await service.get(await userOf(c), takeIdParam(c))).skeptic ?? null }));
  app.post("/takes/:id/approve", async (c) => c.json(await service.approve(await userOf(c), takeIdParam(c))));
  app.post("/takes/:id/exit", async (c) => {
    const { reason } = await parseBody(c, ExitBodySchema, { allowEmpty: true });
    return c.json(await service.exit(await userOf(c), takeIdParam(c), reason));
  });

  app.get("/takes/:id/graph", async (c) => {
    const userId = await userOf(c);
    const take = await service.loadTake(userId, takeIdParam(c));
    const [graph, profile] = await Promise.all([repo.graph(take.id), profileOf(userId)]);
    return c.json({
      takeId: take.id,
      nodes: graph.nodes,
      edges: graph.edges,
      conviction: graph.conviction,
      history: graph.history,
      thresholds: { tauTrim: profile.tauTrim, tauExit: profile.tauExit },
    });
  });

  app.get("/takes/:id/hcs", async (c) => {
    const take = await service.loadTake(await userOf(c), takeIdParam(c));
    const local = await repo.localHcs(take.id);
    const topicId = take.hcsTopic ?? local[0]?.topic;
    const entries: HcsTimelineEntry[] = local.map((m) => {
      const envelope = m.envelope as HcsEnvelope | undefined;
      return {
        seq: m.seq,
        type: m.type,
        timestamp: m.createdAt,
        source: "local",
        dryRun: m.dryRun,
        hash: m.hash,
        hashes: envelope?.hashes,
        body: envelope?.body,
        valid: true,
      };
    });
    let mirrorError: string | undefined;
    // Dry-run messages only exist locally (their topic is synthetic); ask the mirror node when something may be on-chain.
    const mayBeOnChain = topicId !== undefined && (local.length === 0 || local.some((m) => !m.dryRun));
    if (topicId && mayBeOnChain) {
      try {
        const known = new Set(entries.filter((e) => !e.dryRun).map((e) => e.seq));
        for (const e of await readTimeline(topicId)) {
          if (known.has(e.seq)) {
            const existing = entries.find((x) => !x.dryRun && x.seq === e.seq);
            if (existing) {
              existing.source = "mirror";
              existing.timestamp = e.consensusTimestamp;
            }
            continue;
          }
          entries.push({
            seq: e.seq,
            type: e.envelope?.type ?? "UNKNOWN",
            timestamp: e.consensusTimestamp,
            source: "mirror",
            dryRun: false,
            hash: e.envelope ? envelopeHash(e.envelope) : undefined,
            hashes: e.envelope?.hashes,
            body: e.envelope?.body,
            valid: e.envelope !== undefined,
          });
        }
      } catch (err) {
        mirrorError = err instanceof Error ? err.message : String(err);
        logger.warn("hcs timeline read failed", { takeId: take.id, topicId, err });
      }
    }
    entries.sort((a, b) => a.seq - b.seq);
    return c.json({
      takeId: take.id,
      topicId: topicId ?? null,
      topicUrl: topicId && entries.some((e) => !e.dryRun) ? hashscanTopicUrl(take.network, topicId) : undefined,
      entries,
      mirrorError,
    });
  });

  registerEventRoutes(app, {
    events: deps.events,
    loadTake: async (c, takeId) => {
      await service.loadTake(await userOf(c), takeId);
    },
    takeIdParam,
    heartbeatMs: deps.heartbeatMs ?? 15_000,
  });

  // --- morphs: each take's live panel (src/morphs) ------------------------------------------------------------------------
  registerMorphRoutes(app, {
    ...(deps.morphs ? { morphs: deps.morphs } : {}),
    userOf,
    takeIdOf: async (c) => (await service.loadTake(await userOf(c), takeIdParam(c))).id,
    exit: (userId, takeId, reason) => service.exit(userId, takeId, reason),
  });

  // --- profile ----------------------------------------------------------------------------------------------------------
  app.get("/profile", async (c) => {
    const userId = await userOf(c);
    await repo.ensureUser(userId);
    return c.json({ profile: await profileOf(userId) });
  });
  app.put("/profile", async (c) => {
    const userId = await userOf(c);
    const body = await parseBody(c, ProfileUpdateSchema);
    await repo.ensureUser(userId);
    const existing = await profileOf(userId);
    const next = ProfileSchema.parse({ ...body, userId, version: existing.version });
    try {
      return c.json({ profile: await profileSaver(next) });
    } catch (err) {
      if (err instanceof Error && /owner.?sig/i.test(err.message)) throw new ApiError("owner_signature_required", err.message);
      throw err;
    }
  });

  // --- parked conviction decisions (S6) ---------------------------------------------------------------------------------
  registerPendingRoutes(app, {
    agent: deps.agent ?? { listPending: async () => [], approveDecision: async () => undefined, reject: async () => undefined },
    takeIdOf: async (c) => (await service.loadTake(await userOf(c), takeIdParam(c))).id,
  });

  // --- memory consolidation (S5) ----------------------------------------------------------------------------------------
  registerMemoryRoutes(app, {
    memory: deps.memory ?? createMemoryApi({ db: deps.db, llm: deps.llm, hcs: deps.hcs, embeddings: deps.embeddings, clock: deps.clock, logger }),
    userOf,
  });

  // --- X handle binding (N1) --------------------------------------------------------------------------------------------
  registerBindRoutes(app, {
    binding: deps.binding ?? createBindingService({ db: deps.db, mirror: deps.mirror, env: deps.env, clock: deps.clock }),
    userOf,
  });

  // --- approval inbox (N7) ----------------------------------------------------------------------------------------------------
  registerApprovalRoutes(app, {
    approvals:
      deps.approvals ??
      createApprovalService({
        env: deps.env,
        network,
        store: createPgApprovalStore(deps.db),
        hcs: deps.hcs,
        mirror: deps.mirror,
        ...(deps.clock ? { clock: deps.clock } : {}),
        ownerOf: createOwnerResolver(deps.db, deps.env, network),
        logger,
      }),
    authorize: async (c, takeId) => {
      try {
        await service.loadTake(await userOf(c), takeId);
        return true;
      } catch {
        return false;
      }
    },
  });

  // --- tokenized-stock eligibility (N2) ---------------------------------------------------------------------------------------
  registerStocksRoutes(app, { stocks: deps.stocks ?? createStocksApi({ env: deps.env, db: deps.db, mirror: deps.mirror, ...(deps.clock ? { clock: deps.clock } : {}) }), userOf });

  // --- ERC-8004 identity + reputation (N5) ------------------------------------------------------------------------------------
  registerIdentityRoutes(app, {
    identity:
      deps.identity ??
      createIdentityService({
        env: deps.env,
        network,
        store: createPgIdentityStore(deps.db),
        hcs: deps.hcs,
        mirror: deps.mirror,
        outcomes: createPgOutcomeSource(deps.db),
        ...(deps.clock ? { clock: deps.clock } : {}),
        logger,
      }),
  });

  // --- leaderboard (N11): GET /leaderboard, computed from HCS only ----------------------------------------------------------
  registerLeaderboardRoutes(app, {
    leaderboard:
      deps.leaderboard ??
      createLeaderboardService({
        env: deps.env,
        network,
        db: deps.db,
        mirrorFor: (n) => (n === network ? deps.mirror : mirrorClientFor(deps.env, n)),
      }),
  });

  // --- macro skills (N9) ------------------------------------------------------------------------------------------------
  registerSkillsRoutes(app, {
    skills:
      deps.skills ??
      createSkills({
        db: deps.db,
        executor: deps.executor,
        network,
        venues: getVenueAdapters(network, { env: deps.env, mirror: deps.mirror }),
        catalog: getCatalog(network),
        hcs: deps.hcs,
        clock: deps.clock,
        repo,
        logger,
      }),
    userOf,
  });

  // --- x402-gated evidence feed (N4): GET /x402/takes/:id/evidence, off unless X402_SELL_ENABLED=1 ------------------------------
  registerX402SellRoutes(app, {
    env: deps.env,
    db: deps.db,
    network,
    hcs: deps.hcs,
    ...(deps.clock ? { clock: deps.clock } : {}),
    logger,
    payTo: operatorFor(deps.env, network)?.accountId,
    ...(deps.x402 ?? {}),
  });

  return app;
}

export interface HcsTimelineEntry {
  seq: number;
  type: string;
  timestamp: string;
  source: "mirror" | "local";
  dryRun: boolean;
  hash?: string;
  hashes?: Record<string, string>;
  body?: unknown;
  valid: boolean;
}

/** Listens on options.port (default API_PORT or 8787) via @hono/node-server. */
export async function startApi(deps: ApiDeps, options: { port?: number } = {}): Promise<ApiServer> {
  const port = options.port ?? (process.env.API_PORT ? Number(process.env.API_PORT) : DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new RangeError(`invalid API port: ${port}`);
  const repo = deps.repo ?? createPgTakeRepo(deps.db);
  // Seed the single dev user so takes (FK users.id) can be inserted.
  await repo.ensureUser(deps.userId ?? "default");
  // `deps` goes through unchanged: createApi reads an injected repo as "test wiring" and then keeps conditional triggers and agent
  // steps in memory, so handing it the pg repo built here put both in memory in production.
  const app = createApi(deps);
  const logger = deps.logger ?? createLogger("api");

  return new Promise<ApiServer>((resolve, reject) => {
    const server = serve({ fetch: app.fetch, port }, (info) => {
      logger.info("api listening", { port: info.port });
      resolve({
        port: info.port,
        async stop() {
          await new Promise<void>((done) => {
            server.close(() => done());
            // SSE connections never end on their own.
            if ("closeAllConnections" in server) server.closeAllConnections();
          });
        },
      });
    });
    server.once("error", reject);
  });
}
