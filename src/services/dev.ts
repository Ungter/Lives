// `npm run dev`: API + kill-condition watcher + evidence agent (+ liquidation monitor with LIQUIDATION_MONITOR=1) in one process.
// `--only=api|watcher|cron|xbot` starts just one part (npm run dev:api / dev:watcher / dev:xbot); graph events then travel through Postgres LISTEN/NOTIFY.
// Monitoring (rule watcher, market sampler, paid x402 news for open takes) lives in the watcher part: `--only=api` alone composes takes
// (the thesis compiler and the Skeptic can still call buy_news) but never monitors them; run `npm run dev` or add `--only=watcher`.
// The X bot (N1) also runs in the all-in-one mode, but only when X_BEARER_TOKEN and X_BOT_USER_ID are set.
// The cron part (src/services/cron.ts) also runs in the all-in-one mode; lanes register their jobs there.
import { pathToFileURL } from "node:url";
import { createApprovalResumer } from "../approvals/index.js";
import { loadEnv } from "../config/env.js";
import { getProfile } from "../memory/index.js";
import { createLogger } from "../lib/log.js";
import { migrate } from "../db/migrate.js";
import { startApiService } from "./api.js";
import { createEvidenceAgent, withEvidenceSeeding, withPolymarketExit } from "./agent.js";
import { buildPolymarket, startPolymarketJobs } from "./polymarket.js";
import { buildRules } from "./rules.js";
import { withRuleModules } from "../rules/wire.js";
import { createCron, registerConsolidationJob, registerRuleScheduleJob } from "./cron.js";
import { buildIdentity } from "./identity.js";
import { installMultisig } from "./multisig.js";
import { createRuntime } from "./runtime.js";
import { startWatcherServices } from "./watcher.js";
import { startXbotService, xbotConfigured } from "./xbot.js";
import { createPgActivityStore } from "../agent/activity-store.js";
import { recordedRun } from "../api/stream-routes.js";

export type DevPart = "api" | "watcher" | "cron" | "xbot" | "all";

export function parseOnly(argv: readonly string[]): DevPart {
  const arg = argv.find((a) => a.startsWith("--only="))?.slice("--only=".length);
  if (arg === undefined) return "all";
  if (arg === "api" || arg === "watcher" || arg === "cron" || arg === "xbot") return arg;
  throw new Error(`--only must be api, watcher, cron or xbot (got "${arg}")`);
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const log = createLogger("dev");
  const part = parseOnly(argv);
  const env = loadEnv();
  const rt = await createRuntime({ env });
  await migrate(rt.db);

  // Polymarket legs (N12): built only when POLYMARKET_ENABLED=1 on mainnet; orders stay dry-run unless LIVE_TX=1 and a Session Key is set.
  const poly = rt.polymarket.enabled ? buildPolymarket(rt) : undefined;
  const agent = createEvidenceAgent({
    ...(poly ? { onConviction: (info: { takeId: string; conviction: number; tauExit: number }) => poly.service.onConviction(info) } : {}),
    db: rt.db,
    llm: rt.llm,
    hcs: rt.hcs,
    events: rt.events,
    executor: rt.executor,
    getProfile: (userId) => getProfile(rt.db, userId),
    policy: rt.policy,
    network: rt.network,
    guard: {
      cooldownMs: env.AGENT_TRIM_COOLDOWN_MIN * 60_000,
      rearmBand: env.AGENT_TRIM_REARM_BAND,
      minRemainingFraction: env.AGENT_MIN_POSITION_PCT / 100,
    },
    pendingTtlMs: env.AGENT_PENDING_TTL_MIN * 60_000,
    // Monitoring passes are recorded agent runs: the take page shows what the agent read and decided.
    recordRun: (takeId, run) => recordedRun({ events: rt.events, activity: createPgActivityStore(rt.db), logger: log.child("activity"), heartbeatMs: 0 }, takeId, run),
  });
  const stops: (() => Promise<void>)[] = [];

  const seeded = withEvidenceSeeding(rt.executor, agent);
  // Rule modules (S2): a take that opens on the vault gets an on-chain rule for the kill conditions the chain can decide (dry-run unless LIVE_TX=1).
  const rules = buildRules(rt);
  const ruled = rules ? withRuleModules(seeded, rules.service) : seeded;
  const executor = poly ? withPolymarketExit(ruled, poly.service) : ruled;
  // A resumed saga (approval resolved) seeds the evidence graph like a fresh take does.
  rt.approvals.setResumer(createApprovalResumer({ executor, logger: log.child("approvals") }));
  if (part === "api" || part === "all") {
    // Profile cap changes become scheduled vault setLimits owner actions (N8) when a TakeVault is configured; dry-run unless LIVE_TX=1.
    const multisig = installMultisig(rt);
    if (multisig) log.info("multisig owner wiring on", { vault: multisig.service.vaultAddress(), liveTx: env.LIVE_TX });
    const api = await startApiService(rt, { executor, agent });
    stops.push(() => api.stop());
    log.info("api up", { port: api.port, network: rt.network, liveTx: env.LIVE_TX });
  }
  if (part === "watcher" || part === "all") {
    const services = startWatcherServices(rt, { agent, executor });
    stops.push(() => services.stop());
    log.info("watcher up", { network: rt.network, liquidation: services.liquidation !== undefined, liveTx: env.LIVE_TX });
  }
  if (part === "cron" || part === "all") {
    // Jobs registered below: nightly memory consolidation (S5), pending-decision expiry, approvals sync, reputation sweep (N5), Polymarket jobs (N12).
    const cron = createCron({ logger: log.child("cron") });
    registerConsolidationJob(cron, rt);
    cron.registerJob({ name: "pending-decision-expiry", everyMs: 60_000, run: async () => void (await agent.expirePending()) });
    cron.registerJob({ name: "approvals-sync", everyMs: 30_000, run: async () => void (await rt.approvals.sync()) });
    // ERC-8004 reputation (N5): one outcome record per closed take (dry run unless LIVE_TX=1; policy-gated).
    const identity = buildIdentity(rt);
    cron.registerJob({ name: "reputation-sweep", everyMs: 120_000, run: async () => void (await identity.sweep()) });
    // Rule modules (S2): poke the modules whose on-chain rule fired (permissionless; dry run unless LIVE_TX=1).
    if (rules) cron.registerJob({ name: "rule-keeper", everyMs: env.RULE_POKE_INTERVAL_SEC * 1000, run: async () => void (await rules.keep()) });
    // Rule modules' HSS self-schedules (S4): re-arm the missed ones, reconcile the vault against the database, reclaim closed modules' reserves.
    if (rules) registerRuleScheduleJob(cron, rules.schedule, { everyMs: env.RULE_SCHEDULE_CHECK_SEC * 1000 });
    // Polymarket float refill / sweep / redemption jobs and the user order stream (N12).
    if (poly) {
      const jobs = startPolymarketJobs(rt, poly, cron);
      stops.push(() => jobs.stop());
    }
    cron.start();
    stops.push(() => cron.stop());
    log.info("cron up", { jobs: cron.jobs() });
  }
  // X bot: always for --only=xbot (fails clearly when unconfigured); in the all-in-one mode only when X_BEARER_TOKEN is set.
  if (part === "xbot" || (part === "all" && xbotConfigured(rt))) {
    const bot = startXbotService(rt, { executor });
    stops.push(() => bot.stop());
    log.info("xbot up", { pollMs: env.XBOT_POLL_MS, posting: env.LIVE_TX && env.X_POSTING_ENABLED });
  }
  if (env.LIVE_TX) log.warn("LIVE_TX=1: transactions will be sent");
  else log.info("dry-run mode (LIVE_TX unset): nothing is sent to Hedera");

  let stopping = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    log.info("shutting down", { signal });
    await Promise.allSettled(stops.map((s) => s()));
    await rt.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((err: unknown) => {
    process.stderr.write(`dev failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
