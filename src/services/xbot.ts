// X bot service (N1): the runtime's collaborators wired into src/xbot. Two take services share the repo and executor: the normal one
// and a "fade" one whose thesis compiler takes the other side of the post (compileThesis `fade: true`, see agent/thesis/fade.ts).
// Posting needs LIVE_TX=1 AND X_POSTING_ENABLED=1; otherwise replies are logged and nothing is posted.
import { sanitizeUntrusted } from "../agent/evidence/index.js";
import { compileThesis } from "../agent/thesis/index.js";
import { createPgTakeRepo } from "../api/repo.pg.js";
import { createTakeService, type ServiceDeps } from "../api/service.js";
import { createLogger } from "../lib/log.js";
import type { ExecutorPort, Stoppable } from "../shared/ports.js";
import type { CompileThesisInput } from "../shared/schemas.js";
import { createXBot, type XBot } from "../xbot/bot.js";
import { createXClient } from "../xbot/client.js";
import { createPgXbotStore, type XbotStore } from "../xbot/store.js";
import { createPgTokenStore } from "../xbot/tokens.js";
import { buildApiDeps, memoriesFor } from "./api.js";
import type { Runtime } from "./runtime.js";

export interface XbotServiceOptions {
  /** Executor for new takes (pass the evidence-seeding wrapper so the graph is seeded when a take opens). */
  executor?: ExecutorPort;
  /** Force dry-run replies whatever the env says (the `xbot:once` CLI). */
  noPosting?: boolean;
  store?: XbotStore;
  fetchImpl?: typeof fetch;
}

export function xbotConfigured(rt: Pick<Runtime, "env">): boolean {
  return Boolean(rt.env.X_BEARER_TOKEN && rt.env.X_BOT_USER_ID);
}

export function buildXbot(rt: Runtime, options: XbotServiceOptions = {}): XBot {
  const { env } = rt;
  if (!env.X_BEARER_TOKEN || !env.X_BOT_USER_ID) throw new Error("the X bot needs X_BEARER_TOKEN and X_BOT_USER_ID");
  const logger = createLogger("xbot");
  const executor = options.executor ?? rt.executor;
  const api = buildApiDeps(rt, { executor });
  const repo = createPgTakeRepo(rt.db);
  const store = options.store ?? createPgXbotStore(rt.db);

  const base: Omit<ServiceDeps, "compileThesis"> = {
    repo,
    executor,
    events: rt.events,
    hcs: rt.hcs,
    network: rt.network,
    liveTx: env.LIVE_TX,
    planBasket: api.planBasket!,
    getProfile: api.getProfile!,
    sanitize: sanitizeUntrusted,
    ...(api.conditional ? { conditional: api.conditional } : {}),
    // The same Skeptic as the HTTP API (N6): an X-originated take is reviewed before it runs too. SKEPTIC_ENABLED=0 leaves it out.
    ...(api.skeptic ? { skeptic: api.skeptic } : {}),
    logger: createLogger("xbot-takes"),
  };
  const compile = (fade: boolean) => async (input: CompileThesisInput) =>
    compileThesis(
      { ...input, memories: input.memories.length > 0 ? input.memories : await memoriesFor(rt, input.text) },
      { llm: rt.llm, catalog: rt.catalog },
      fade ? { fade: true } : {},
    );

  const postingEnabled = !options.noPosting && env.X_POSTING_ENABLED;
  const x = createXClient({
    bearerToken: env.X_BEARER_TOKEN,
    ...(env.X_CLIENT_ID ? { clientId: env.X_CLIENT_ID } : {}),
    ...(env.X_CLIENT_SECRET ? { clientSecret: env.X_CLIENT_SECRET } : {}),
    tokens: createPgTokenStore(rt.db, env.X_USER_ACCESS_TOKEN ? { accessToken: env.X_USER_ACCESS_TOKEN, ...(env.X_USER_REFRESH_TOKEN ? { refreshToken: env.X_USER_REFRESH_TOKEN } : {}) } : undefined),
    canPost: () => env.LIVE_TX && postingEnabled,
    logger,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    onCost: (c) => store.recordCost({ usd: c.usd, kind: c.kind, endpoint: c.endpoint, ...(c.tweetId ? { tweetId: c.tweetId } : {}) }),
  });

  return createXBot({
    store,
    x,
    service: createTakeService({ ...base, compileThesis: compile(false) }),
    fadeService: createTakeService({ ...base, compileThesis: compile(true) }),
    repo,
    trimTake: (takeId, pct, reason, requestId) => rt.executor.trimTake(takeId, pct, reason, requestId),
    hcs: rt.hcs,
    catalog: rt.catalog,
    botUserId: env.X_BOT_USER_ID,
    liveTx: env.LIVE_TX,
    postingEnabled,
    pollMs: env.XBOT_POLL_MS,
    logger,
  });
}

export interface XbotService extends Stoppable {
  bot: XBot;
}

export function startXbotService(rt: Runtime, options: XbotServiceOptions = {}): XbotService {
  const bot = buildXbot(rt, options);
  const loop = bot.start();
  return { bot, stop: () => loop.stop() };
}
