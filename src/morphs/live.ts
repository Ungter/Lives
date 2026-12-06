// Live data behind a morph's bindings and blocks, read on every GET (the "pulses"). Each piece is best effort: a missing price feed,
// graph, rule store or activity store leaves its fields empty and is listed in `missing`, never failing the panel.
import type { TakeRepo } from "../api/repo.js";
import type { TakeRecord } from "../api/types.js";
import type { Logger } from "../lib/log.js";
import type { RuleStore } from "../rules/store.js";
import type { Clock, ExecutorPort, GraphEvents, PriceSource } from "../shared/ports.js";
import type { AgentStep, Leg, Profile, TakeStatus, TakeStatusReport } from "../shared/schemas.js";
import { describeKill } from "./generate.js";
import type { LiveActionState, LiveData, LiveLeg, LiveStep, Morph } from "./schema.js";

export interface ActivitySource {
  /** Recorded steps of the take, oldest first. */
  list(takeId: string, limit: number): Promise<AgentStep[]>;
}

export interface LiveDeps {
  repo: Pick<TakeRepo, "killConditions" | "graph">;
  prices?: PriceSource;
  executor?: Pick<ExecutorPort, "status">;
  events?: Pick<GraphEvents, "replay">;
  rules?: Pick<RuleStore, "moduleOf" | "scheduleRows">;
  activity?: ActivitySource;
  liveTx: boolean;
  clock: Clock;
  logger: Logger;
  /** Per price read (ms). Default 2500. */
  priceTimeoutMs?: number;
}

const WITH_POSITIONS: readonly TakeStatus[] = ["open", "partial", "closed"];
const STEP_LIMIT = 10;

const isStable = (asset: string) => /^(USD|DAI)/i.test(asset);
const signOf = (leg: Pick<Leg, "action">): 1 | -1 => (/borrow|short/i.test(leg.action) ? -1 : 1);

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms)))]).finally(() => clearTimeout(timer));
}

/** USD prices of the assets (stablecoins at 1). Assets without a feed are left out. */
export async function readPrices(prices: PriceSource | undefined, assets: readonly string[], timeoutMs = 2_500): Promise<{ prices: Record<string, number>; failed: string[] }> {
  const out: Record<string, number> = {};
  const failed: string[] = [];
  await Promise.all(
    [...new Set(assets)].map(async (asset) => {
      if (isStable(asset)) {
        out[asset] = 1;
        return;
      }
      if (!prices) {
        failed.push(asset);
        return;
      }
      try {
        const tick = await withTimeout(prices.latest(`${asset.toUpperCase()}/USD`), timeoutMs);
        if (Number.isFinite(tick.price) && tick.price > 0) out[asset] = tick.price;
        else failed.push(asset);
      } catch {
        failed.push(asset);
      }
    }),
  );
  return { prices: out, failed };
}

/** The latest state of each step (steps are re-sent on every change), newest first. */
export function latestSteps(steps: readonly AgentStep[], limit = STEP_LIMIT): LiveStep[] {
  const byId = new Map<string, AgentStep>();
  for (const s of steps) byId.set(s.id, s);
  return [...byId.values()]
    .filter((s) => s.kind !== "phase" || s.status !== "running")
    .sort((a, b) => (a.ts === b.ts ? b.seq - a.seq : b.ts.localeCompare(a.ts)))
    .slice(0, limit)
    .map((s) => ({ id: s.id, kind: s.kind, title: s.title, ...(s.summary ? { summary: s.summary } : {}), status: s.status, ts: s.ts }));
}

export interface ActionContext {
  status: TakeStatus;
  canTrim: boolean;
}

/** Whether each declared action can run now, with the reason when it cannot. */
export function actionStates(morph: Pick<Morph, "actions">, ctx: ActionContext): Record<string, LiveActionState> {
  const open = ctx.status === "open" || ctx.status === "partial";
  const ended = ctx.status === "closed" || ctx.status === "rejected" || ctx.status === "expired";
  const out: Record<string, LiveActionState> = {};
  for (const a of morph.actions) {
    switch (a.kind) {
      case "trim":
        out[a.id] = !open ? { enabled: false, reason: `nothing to trim while the take is ${ctx.status}` } : ctx.canTrim ? { enabled: true } : { enabled: false, reason: "trimming is not available on this executor" };
        break;
      case "exit":
        out[a.id] = ended ? { enabled: false, reason: `the take is already ${ctx.status}` } : { enabled: true };
        break;
      case "setCheckInterval":
        out[a.id] = ended ? { enabled: false, reason: `the take is ${ctx.status}` } : { enabled: true };
        break;
      case "regenerate":
        out[a.id] = { enabled: true };
        break;
    }
  }
  return out;
}

export interface LiveInput {
  take: TakeRecord;
  displayStatus: string;
  morph: Morph;
  profile: Pick<Profile, "tauTrim" | "tauExit" | "checkIntervalSec">;
  canTrim: boolean;
}

export async function resolveLive(deps: LiveDeps, input: LiveInput): Promise<LiveData> {
  const { take, morph, profile } = input;
  const missing: string[] = [];
  const safe = async <T>(name: string, fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (err) {
      missing.push(name);
      deps.logger.debug("morph live data unavailable", { takeId: take.id, piece: name, err: String(err) });
      return undefined;
    }
  };

  const [kills, graph, report, module, scheduleRows, steps, priced] = await Promise.all([
    safe("rules", () => deps.repo.killConditions(take.id)),
    safe("conviction", () => deps.repo.graph(take.id)),
    WITH_POSITIONS.includes(take.status) && deps.executor ? safe("status", () => deps.executor!.status(take.id) as Promise<TakeStatusReport>) : Promise.resolve(undefined),
    deps.rules ? safe("module", () => deps.rules!.moduleOf(take.id)) : Promise.resolve(undefined),
    deps.rules ? safe("schedule", () => deps.rules!.scheduleRows()) : Promise.resolve(undefined),
    // the activity store when there is one (and it answers), else the steps still on the take's event bus
    (deps.activity ? safe("activity", () => deps.activity!.list(take.id, 200)) : Promise.resolve(undefined)).then(
      (stored) => stored ?? (deps.events?.replay ? (deps.events.replay(take.id) ?? []).flatMap((e) => (e.kind === "agent_step" ? [e.step] : [])) : undefined),
    ),
    readPrices(deps.prices, take.legs.map((l) => l.asset), deps.priceTimeoutMs),
  ]);
  if (priced.failed.length) missing.push("prices");

  const reportLegs = new Map((report?.legs ?? []).map((l) => [l.id, l]));
  const legs: LiveLeg[] = take.legs.map((stored) => {
    const leg = reportLegs.get(stored.id) ?? stored;
    const sign = signOf(leg);
    const priceUsd = priced.prices[leg.asset];
    const baselineUsd = morph.baseline.prices[leg.asset];
    const changePct = priceUsd !== undefined && baselineUsd ? priceUsd / baselineUsd - 1 : undefined;
    const pnlUsd = changePct !== undefined && leg.amountUsd !== undefined ? leg.amountUsd * changePct * sign : undefined;
    return {
      id: leg.id,
      asset: leg.asset,
      venue: leg.venue,
      action: leg.action,
      weight: leg.weight,
      ...(leg.amountUsd !== undefined ? { amountUsd: leg.amountUsd } : {}),
      status: leg.status,
      sign,
      ...(priceUsd !== undefined ? { priceUsd } : {}),
      ...(baselineUsd !== undefined ? { baselineUsd } : {}),
      ...(changePct !== undefined ? { changePct } : {}),
      ...(pnlUsd !== undefined ? { pnlUsd } : {}),
      reason: leg.reason,
      gainsIfRight: leg.gainsIfRight,
    };
  });

  const estimates = legs.filter((l) => l.pnlUsd !== undefined && l.status !== "exited" && l.status !== "failed");
  let pnlUsd: number | undefined;
  let pnlSource: LiveData["pnlSource"] = "none";
  if (report?.pnlUsd !== undefined) {
    pnlUsd = report.pnlUsd;
    pnlSource = "executor";
  } else if (estimates.length > 0) {
    pnlUsd = estimates.reduce((sum, l) => sum + (l.pnlUsd ?? 0), 0);
    pnlSource = "estimate";
  }
  // The stored status is authoritative (the take service and the executor write it), as on the take page.
  const status = take.status;

  const rules = (kills ?? []).map((k) => ({
    id: k.id,
    kind: k.condition.kind,
    text: describeKill(k.condition),
    enforcement: k.enforcement,
    status: k.status,
    ...(k.moduleAddress ? { moduleAddress: k.moduleAddress } : {}),
    ...(k.triggeredAt ? { triggeredAt: k.triggeredAt } : {}),
  }));
  const moduleAddress = module?.address ?? rules.find((r) => r.moduleAddress)?.moduleAddress;
  const schedule = scheduleRows?.find((r) => r.takeId === take.id);
  const checkIntervalSec = take.intake.checkIntervalSec ?? profile.checkIntervalSec;
  const nowMs = deps.clock.now();
  let nextCheckAt: string | undefined;
  if (schedule?.scheduleNext) nextCheckAt = new Date(schedule.scheduleNext).toISOString();
  else if (moduleAddress && schedule?.lastPokeAt) nextCheckAt = new Date(schedule.lastPokeAt + checkIntervalSec * 1000).toISOString();

  const history = (graph?.history ?? []).map((h) => ({ at: h.at, value: h.value }));
  const last = graph?.history.at(-1);
  const legsInPlay = legs.filter((l) => l.status !== "exited" && l.status !== "failed");
  const notional = legsInPlay.reduce((s, l) => s + (l.amountUsd ?? 0), 0);

  return {
    asOf: new Date(nowMs).toISOString(),
    status,
    displayStatus: input.displayStatus,
    network: take.network,
    dryRun: !deps.liveTx,
    amountUsd: take.amountUsd,
    ...(take.thesis ? { direction: take.thesis.direction, horizonDays: take.thesis.horizonDays } : {}),
    ...(pnlUsd !== undefined ? { pnlUsd, pnlPct: take.amountUsd > 0 ? pnlUsd / take.amountUsd : undefined, valueUsd: (notional || take.amountUsd) + pnlUsd } : notional ? { valueUsd: notional } : {}),
    pnlSource,
    legs,
    legCount: legs.length,
    openLegs: legs.filter((l) => l.status === "open").length,
    ...(graph ? { conviction: graph.conviction, ...(last ? { convictionDelta: last.delta } : {}) } : {}),
    convictionHistory: history.slice(-60),
    tauTrim: profile.tauTrim,
    tauExit: profile.tauExit,
    rules,
    activeRules: rules.filter((r) => r.status === "active").length,
    onchainRules: rules.filter((r) => r.enforcement === "onchain").length,
    ...(moduleAddress ? { moduleAddress } : {}),
    ...(module?.templateId ? { moduleTemplate: module.templateId } : {}),
    checkIntervalSec,
    ...(nextCheckAt ? { nextCheckAt } : {}),
    ...(schedule?.scheduleStatus ? { scheduleStatus: schedule.scheduleStatus } : {}),
    steps: latestSteps(steps ?? []),
    actions: actionStates(morph, { status, canTrim: input.canTrim }),
    missing,
  };
}
