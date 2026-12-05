// `npm run demo:dry [-- --mock-llm] [--text="..."] [--amount=50] [--risk=1]`
// End-to-end, dry-run, testnet: take -> thesis -> basket -> policy (planner dry-evaluates every leg) -> simulation (mirror node, read-only)
// -> dry-run execution -> HCS envelopes (printed, never sent) -> watcher sees a synthetic price cross the kill level -> exit in dry-run.
// Nothing is sent to Hedera: LIVE_TX is forced to 0, HCS runs dry, and the executor is called with dryRun. State lives in a throwaway
// Postgres schema that is dropped at the end. `--mock-llm` replaces the model with scripted answers (no paid calls).
import { createApi } from "../../src/api/index.js";
import { parseEnv } from "../../src/config/env.js";
import { createTestDb } from "../../src/db/testing.js";
import { createHcsPublisherFromEnv } from "../../src/hcs/index.js";
import { createLlmClient, createMockLlm } from "../../src/llm/index.js";
import { getProfile, saveProfile } from "../../src/memory/index.js";
import { defaultProfile, type KillCondition } from "../../src/shared/schemas.js";
import type { LlmClient } from "../../src/shared/ports.js";
import { buildApiDeps } from "../../src/services/api.js";
import { createEvidenceAgent } from "../../src/services/agent.js";
import { createManualPriceSource } from "../../src/services/prices.js";
import { createRuntime } from "../../src/services/runtime.js";
import { startWatcher } from "../../src/watcher/index.js";

try {
  process.loadEnvFile();
} catch {
  // no .env: the process environment is used
}

function arg(name: string): string | undefined {
  const hit = process.argv.slice(2).find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (hit === undefined) return undefined;
  return hit.includes("=") ? hit.slice(hit.indexOf("=") + 1) : "true";
}

const MOCK = arg("mock-llm") !== undefined;
const TEXT = arg("text") ?? "HBAR is going to the moon";
const AMOUNT = Number(arg("amount") ?? "50");
const RISK = Number(arg("risk") ?? "1");

const line = (s = "") => process.stdout.write(`${s}\n`);
const section = (title: string) => line(`\n=== ${title} ${"=".repeat(Math.max(3, 74 - title.length))}`);
const short = (s: string, n = 14) => (s.length > n * 2 + 3 ? `${s.slice(0, n)}…${s.slice(-n)}` : s);
const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

/** Scripted model: a bullish HBAR draft, then equal weights over whatever candidates the planner lists. */
function scriptedLlm(): LlmClient {
  return createMockLlm({
    objects: [
      {
        stance: "bullish",
        exposures: [{ factor: "HBAR price", sign: 1, assets: ["HBAR"] }],
        horizonDays: 14,
        confidence: 0.6,
        assumptions: ["HBAR holds above its recent support", "Ecosystem activity keeps growing", "No major unlock or exploit hits the network"],
        killConditions: [{ kind: "priceCross", pair: "HBAR/USD", op: "<", level: 0.09 }],
        clarifyingQuestions: [],
      },
      (options: { prompt: string }) => {
        const ids = [...options.prompt.matchAll(/^- (\S+) \|/gm)].map((m) => m[1]!);
        return { legs: ids.map((id) => ({ id, weight: 1 / Math.max(ids.length, 1), rationale: "scripted: equal weight" })), summary: "scripted" };
      },
        // Skeptic review (N6): no objections.
      { objections: [] },
    ],
  });
}

interface Counted {
  llm: LlmClient;
  calls: () => number;
}
function counting(inner: LlmClient): Counted {
  let n = 0;
  return {
    calls: () => n,
    llm: {
      generateObject: (o) => ((n += 1), inner.generateObject(o)),
      generateText: (o) => ((n += 1), inner.generateText(o)),
    },
  };
}

async function main(): Promise<number> {
  const env = parseEnv({ ...process.env, LIVE_TX: "0", NETWORK: "testnet" });
  const db = await createTestDb();
  if (!db) {
    process.stderr.write("demo:dry needs the local Postgres (DATABASE_URL, container lives-pg). Start it and retry.\n");
    return 2;
  }
  let failed = false;
  const fail = (step: string, err: unknown): void => {
    failed = true;
    line(`  FAILED at ${step}: ${err instanceof Error ? err.message : String(err)}`);
  };
  try {
    section("setup");
    const counted = counting(MOCK ? scriptedLlm() : createLlmClient({ env }));
    const prices = createManualPriceSource();
    const rt = await createRuntime({
      env,
      network: "testnet",
      db: db.pool,
      llm: counted.llm,
      prices,
      hcs: createHcsPublisherFromEnv(env, { network: "testnet", db: db.pool }),
      pgEvents: false,
    });
    await db.pool.query("INSERT INTO users (id) VALUES ($1) ON CONFLICT DO NOTHING", [rt.userId]);
    await saveProfile(db.pool, { ...defaultProfile(rt.userId), riskDial: RISK });
    const profile = await getProfile(db.pool, rt.userId);
    line(`network=${rt.network} LIVE_TX=${env.LIVE_TX} (dry-run) llm=${MOCK ? "scripted mock" : `${env.AGENT_MODEL} (real)`} schema=${db.schema}`);
    line(`venues: ${rt.venues.map((v) => v.id).join(", ")}   operator account: ${rt.account ?? "(none: simulations need one)"}`);
    line(`profile: riskDial=${profile.riskDial} perTxUsd=${profile.caps.perTxUsd} autonomyThresholdUsd=${profile.autonomyThresholdUsd} tauTrim=${profile.tauTrim} tauExit=${profile.tauExit}`);

    // The API drives the pipeline exactly as the web app does: compose (thesis + basket + policy), confirm (execute).
    const app = createApi(buildApiDeps(rt));
    const call = async (path: string, init?: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> => {
      const res = await app.request(path, init);
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };

    section(`1. take: "${TEXT}"  $${AMOUNT}  risk dial ${RISK}`);
    const composed = await call("/takes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: TEXT, amountUsd: AMOUNT, riskDial: RISK }) });
    if (composed.status >= 300 || composed.body.kind !== "draft") {
      line(`  compose did not produce a draft: ${json(composed.body).slice(0, 600)}`);
      return 1;
    }
    const draft = composed.body.take as { id: string; thesis: { direction: string; exposures: { factor: string; sign: number; assets: string[] }[]; horizonDays: number; killConditions: KillCondition[] }; legs: { id: string; venue: string; action: string; asset: string; weight: number; amountUsd?: number; reason: string }[] };
    const takeId = draft.id;
    line(`take ${short(takeId, 10)}`);
    line(`thesis: ${draft.thesis.direction}, ${draft.thesis.exposures.map((e) => `${e.sign > 0 ? "+" : "-"}${e.factor} [${e.assets.join(",")}]`).join("; ")}, horizon ${draft.thesis.horizonDays}d`);
    line(`kill conditions: ${draft.thesis.killConditions.map((k) => json(k)).join("  ")}`);

    section("2. basket (planner; every leg dry-evaluated by the policy engine at postNormalize)");
    for (const leg of draft.legs) line(`  ${leg.id.padEnd(10)} ${leg.action.padEnd(8)} ${leg.asset.padEnd(7)} ${leg.venue.padEnd(14)} w=${leg.weight.toFixed(3)} $${(leg.amountUsd ?? 0).toFixed(2)}  ${leg.reason}`);

    section("3. confirm: simulation (mirror node, read-only) + dry-run execution");
    const confirmed = await call(`/takes/${takeId}/confirm`, { method: "POST" });
    if (confirmed.status >= 300) {
      line(`  confirm failed: ${json(confirmed.body).slice(0, 600)}`);
      return 1;
    }
    line(`outcome: ${String(confirmed.body.kind)}`);
    const report = confirmed.body.report as { status: string; dryRun: boolean; steps: { stepId: string; status: string; dryRun: boolean; error?: string; simulation?: unknown }[] } | undefined;
    if (report) {
      line(`execution: status=${report.status} dryRun=${report.dryRun}`);
      for (const s of report.steps) line(`  step ${s.stepId.padEnd(14)} ${s.status.padEnd(10)} dryRun=${s.dryRun}${s.error ? `  ${s.error}` : ""}`);
    } else {
      line(`  no execution report (take is ${String((confirmed.body.take as { status?: string })?.status)}); the policy asked for approval or the take is armed`);
      return 1;
    }

    section("4. HCS envelopes (dry-run: printed, not sent)");
    const printHcs = async (from = 0): Promise<number> => {
      const rows = await db.pool.query<{ id: string; topic: string; seq: string; type: string; dry_run: boolean; hash: string; envelope: { body?: unknown; hashes?: unknown } }>("SELECT id, topic, seq, type, dry_run, hash, envelope FROM hcs_messages WHERE id > $1 ORDER BY id", [from]);
      for (const r of rows.rows) line(`  #${r.seq} ${r.type.padEnd(13)} topic=${r.topic} dryRun=${r.dry_run} hash=${short(r.hash, 12)} ${json(r.envelope?.body ?? {}).slice(0, 200)}`);
      return rows.rows.length === 0 ? from : Number(rows.rows.at(-1)!.id);
    };
    let hcsCursor = await printHcs();

    section("5. watcher: synthetic price crosses the kill level");
    const priceCross = draft.thesis.killConditions.find((k): k is Extract<KillCondition, { kind: "priceCross" }> => k.kind === "priceCross");
    const pair = priceCross?.pair ?? "HBAR/USD";
    const level = priceCross?.level ?? 0.09;
    const op = priceCross?.op ?? "<";
    if (!priceCross) {
      await db.pool.query("INSERT INTO kill_conditions (take_id, kind, params) VALUES ($1, 'priceCross', $2::jsonb)", [takeId, JSON.stringify({ pair, op, level })]);
      line(`  the thesis has no priceCross kill condition: added a demo one (${pair} ${op} ${level})`);
    }
    const entry = op === "<" ? level * 1.2 : level * 0.8;
    const crossed = op === "<" ? level * 0.95 : level * 1.05;
    const agent = createEvidenceAgent({ db: db.pool, llm: rt.llm, hcs: rt.hcs, events: rt.events, executor: rt.executor, getProfile: (u) => getProfile(db.pool, u) });
    const fired: string[] = [];
    prices.set(pair, entry);
    line(`  ${pair} = ${entry.toFixed(4)} (entry, kill level ${op} ${level})`);
    const watcher = startWatcher({
      network: "testnet",
      db: db.pool,
      prices,
      executor: rt.executor,
      hcs: rt.hcs,
      events: rt.events,
      intervalMs: 60_000,
      onFire: async (info) => {
        fired.push(info.reason);
        await agent.recordRuleExit(info);
      },
    });
    try {
      await watcher.refresh();
      await watcher.evaluateAll();
      await watcher.idle();
      line(`  watching ${watcher.watched().length} take(s); fired so far: ${fired.length}`);
      prices.set(pair, crossed);
      line(`  ${pair} = ${crossed.toFixed(4)} -> crossed`);
      await new Promise((r) => setTimeout(r, 50));
      await watcher.idle();
      await watcher.evaluateAll();
      await watcher.idle();
    } finally {
      await watcher.stop();
    }
    line(`  rule fired: ${fired.length > 0 ? fired.join(" | ") : "NO"}`);
    if (fired.length === 0) failed = true;

    section("6. exit (dry-run) and final state");
    const take = await call(`/takes/${takeId}`);
    const t = take.body.take as { status: string; legs: { id: string; status: string }[]; executions: { stepId: string; status: string; dryRun: boolean }[] };
    line(`take status: ${t.status}   legs: ${t.legs.map((l) => `${l.id}=${l.status}`).join(", ")}`);
    hcsCursor = await printHcs(hcsCursor);
    const graph = await call(`/takes/${takeId}/graph`);
    line(`evidence graph: ${(graph.body.nodes as unknown[]).length} node(s), conviction ${String(graph.body.conviction)}`);
    const exitRows = await db.pool.query<{ n: string }>("SELECT count(*)::text AS n FROM hcs_messages WHERE type = 'EXIT'");
    line(`EXIT envelopes: ${exitRows.rows[0]?.n}`);
    line(`(a dry-run exit sends nothing, so the take row keeps status "${t.status}"; the EXIT envelope above reports the status it would reach)`);
    if (exitRows.rows[0]?.n === "0") failed = true;

    section("summary");
    line(`LLM calls: ${counted.calls()} (${MOCK ? "scripted" : "real"})   transactions sent: 0   result: ${failed ? "INCOMPLETE" : "OK"}`);
    await rt.close();
  } catch (err) {
    fail("pipeline", err);
  } finally {
    await db.drop();
  }
  return failed ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    process.stderr.write(`demo failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    process.exit(1);
  },
);
