// API service: the HTTP API with every default replaced by the runtime's real collaborators.
import { SKEPTIC_NOTE } from "../agent/skeptic/index.js";
import { compileThesis } from "../agent/thesis/index.js";
import { planBasket } from "../agent/planner/index.js";
import { buildConditionalTakes } from "../conditional/runtime.js";
import { createLogger } from "../lib/log.js";
import { systemClock } from "../lib/clock.js";
import { createResearchTools } from "../agent/tools/index.js";
import { DEFAULT_CHECK_INTERVAL_SEC, FALLBACK_GAS_PRICE_TINYBAR, MIN_RESERVE_HBAR, estimateCheckCost } from "../rules/cost.js";
import { getProfile, retrieve } from "../memory/index.js";
import type { ExecutorPort } from "../shared/ports.js";
import type { CompileThesisInput } from "../shared/schemas.js";
import { startApi, type ApiDeps, type ApiServer } from "../api/index.js";
import type { Runtime } from "./runtime.js";
import { buildIdentity } from "./identity.js";
import { buildSkeptic } from "./skeptic.js";
import { buildSkills } from "./skills.js";
import { stockGateFromEnv } from "../stocks/index.js";
import { createPgTakeRepo } from "../api/repo.pg.js";
import type { MorphPanel } from "../morphs/port.js";
import { createMorphService, type MorphExecutor } from "../morphs/service.js";
import { createPgMorphStore } from "../morphs/store.js";
import { createPgRuleStore } from "../rules/store.js";
import { createPgActivityStore } from "../agent/activity-store.js";

/** Lessons relevant to the take, rendered for the thesis prompt. Best effort: no embeddings or a failed call means no memories. */
export async function memoriesFor(rt: Pick<Runtime, "db" | "embeddings" | "userId" | "logger">, text: string): Promise<string[]> {
  if (!rt.embeddings) return [];
  try {
    const hits = await retrieve({ db: rt.db, embeddings: rt.embeddings }, { userId: rt.userId, query: text, k: 5 });
    return hits.map((h) => `[${h.memory.kind}${h.memory.provenance === "untrusted_source" ? ", untrusted" : ""}] ${h.memory.text}`);
  } catch (err) {
    rt.logger.warn("memory retrieval failed; compiling without memories", { err: String(err) });
    return [];
  }
}

/**
 * The morph service (each take's live panel) over the runtime: pg stores, the small model for layouts, the runtime's prices, the
 * executor (status for PnL, trimTake for the panel's trim) and the rule store for module addresses and next on-chain checks.
 */
export function buildMorphs(rt: Runtime, executor: MorphExecutor): MorphPanel {
  return createMorphService({
    repo: createPgTakeRepo(rt.db),
    store: createPgMorphStore(rt.db),
    getProfile: (userId) => (userId === rt.userId ? rt.getProfile() : getProfile(rt.db, userId)),
    llm: rt.llm,
    prices: rt.prices,
    executor,
    events: rt.events,
    rules: createPgRuleStore(rt.db),
    activity: createPgActivityStore(rt.db),
    liveTx: rt.env.LIVE_TX,
    logger: createLogger("morphs"),
  });
}

/**
 * ApiDeps over the runtime. `executor` may be a wrapped executor (see agent.ts: seeds the evidence graph when a take opens).
 * The planner gets the policy engine, so a leg the engine would deny is noted and dropped at proposal time, not at execution time.
 */
/** What one scheduled on-chain check costs at today's gas price, and the HBAR a module must hold to run one (for /meta). */
export async function checkCostFor(rt: Pick<Runtime, "rpc" | "prices">): Promise<{ hbarPerCheck: number; reserveHbar: number; usdPerHbar?: number }> {
  const gasPriceWeibar = await rt.rpc.getGasPrice().catch(() => FALLBACK_GAS_PRICE_TINYBAR * 10_000_000_000n);
  const cost = estimateCheckCost({ gasPriceWeibar, intervalSec: DEFAULT_CHECK_INTERVAL_SEC, horizonSec: 0 });
  const usdPerHbar = await rt.prices
    .latest("HBAR/USD" as Parameters<typeof rt.prices.latest>[0])
    .then((t) => t.price)
    .catch(() => undefined);
  return { hbarPerCheck: cost.hbarPerCheck, reserveHbar: Math.max(MIN_RESERVE_HBAR, cost.upfrontHbar), ...(usdPerHbar ? { usdPerHbar } : {}) };
}

export function buildApiDeps(rt: Runtime, overrides: { executor?: ExecutorPort; agent?: ApiDeps["agent"]; skeptic?: ApiDeps["skeptic"] } = {}): ApiDeps {
  const identity = buildIdentity(rt);
  // Research tools for the thesis compiler and the Skeptic: web search (when a provider is configured), page fetch, oracle prices.
  const tools = createResearchTools({ env: rt.env, prices: rt.prices, clock: systemClock });
  // The Skeptic's paper fades are attributed to its ERC-8004 identity once registered (else SKEPTIC_IDENTITY).
  const skeptic = overrides.skeptic ?? buildSkeptic(rt, { identity: () => identity.skepticIdentity(), tools });
  return {
    identity,
    ...(skeptic ? { skeptic } : {}),
    skills: buildSkills(rt, { executor: overrides.executor }),
    ...(overrides.agent ? { agent: overrides.agent } : {}),
    approvals: rt.approvals,
    x402: { prices: rt.prices },
    env: rt.env,
    db: rt.db,
    executor: overrides.executor ?? rt.executor,
    events: rt.events,
    hcs: rt.hcs,
    llm: rt.llm,
    mirror: rt.mirror,
    network: rt.network,
    userId: rt.userId,
    logger: createLogger("api"),
    getProfile: (userId) => getProfile(rt.db, userId),
    saveProfile: (profile) => rt.saveProfile(profile),
    ...(rt.embeddings ? { embeddings: rt.embeddings } : {}),
    conditional: buildConditionalTakes(rt),
    morphs: buildMorphs(rt, overrides.executor ?? rt.executor),
    compileThesis: async (input: CompileThesisInput) =>
      compileThesis(
        // Skeptic revision rounds pass their objections as memories: lessons are still retrieved alongside them.
        { ...input, memories: input.memories.some((m) => !m.startsWith(SKEPTIC_NOTE)) ? input.memories : [...(await memoriesFor(rt, input.text)), ...input.memories] },
        { llm: rt.llm, catalog: rt.catalog, tools },
      ),
    tools,
    checkCost: () => checkCostFor(rt),
    planBasket: async (input) =>
      planBasket(
        { ...input, fundingAsset: rt.fundingAsset, stocksEligible: await stockGateFromEnv(rt.env, rt.db).eligible(input.profile.userId) },
        { llm: rt.llm, catalog: rt.catalog, venues: rt.venues, policy: rt.policy, stocks: { enabled: rt.env.STOCKS_ENABLED && rt.network === "mainnet", failureMode: rt.env.STOCK_FAILURE_MODE }, polymarket: { enabled: rt.polymarket.enabled, budgetUsd: rt.env.POLY_TAKE_BUDGET_USD } },
      ),
    ...(rt.env.WEB_ORIGIN ? { webOrigins: rt.env.WEB_ORIGIN.split(",").map((s) => s.trim()).filter(Boolean) } : {}),
  };
}

export async function startApiService(rt: Runtime, options: { executor?: ExecutorPort; agent?: ApiDeps["agent"]; port?: number } = {}): Promise<ApiServer> {
  return startApi(buildApiDeps(rt, { executor: options.executor, agent: options.agent }), { port: options.port ?? rt.env.API_PORT });
}
