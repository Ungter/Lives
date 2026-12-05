// N5 on Postgres (skipped when the local database is unreachable): stores, the closed-take outcome source and the sweep.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb } from "../db/testing.js";
import { TAKE_ID, insertTake } from "../executor/testkit.js";
import { createMockHcsPublisher } from "../hcs/mock.js";
import { createManualClock } from "../lib/clock.js";
import { evmAddressFromPrivateKey } from "../lib/rpc.js";
import { parseEnv } from "../config/env.js";
import { registriesFor } from "./registries.js";
import { createPgOutcomeSource, realizedFrom } from "./outcomes.js";
import { createIdentityService } from "./service.js";
import { createPgIdentityStore } from "./store.js";

const db = await createTestDb();
afterAll(() => db?.drop());

const KEY = `0x${"11".repeat(32)}`;
const REPORTER = evmAddressFromPrivateKey(`0x${"22".repeat(32)}`);
const THESIS = `sha256:${"cd".repeat(32)}`;
const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

beforeEach(async () => {
  await db?.pool.query("TRUNCATE takes CASCADE");
  await db?.pool.query("TRUNCATE identities");
});

function service() {
  const env = parseEnv({ NETWORK: "testnet", HEDERA_TESTNET_OPERATOR_ID: "0.0.1001", HEDERA_TESTNET_OPERATOR_KEY: KEY, HCS_AGENT_TOPIC_ID: "0.0.5005", AGENT_PUBLIC_URL: "https://agent.example.com" });
  const hcs = createMockHcsPublisher("0.0.5005");
  const store = createPgIdentityStore(db!.pool);
  const svc = createIdentityService({ env, store, hcs, clock: createManualClock(Date.parse("2026-03-01T12:00:00Z")), logger: silent, outcomes: createPgOutcomeSource(db!.pool), reporter: { address: REPORTER } });
  return { svc, hcs, store, env };
}

describe("outcome source", () => {
  it("sums cost and exit proceeds over closed legs only", () => {
    expect(realizedFrom([{ costUsdMicros: "100000000", exitUsdMicros: "96800000" }, { costUsdMicros: "50000000" }, null])).toEqual({ costUsd: 100, pnlUsd: -3.2 });
    expect(realizedFrom([{ costUsdMicros: "0", exitUsdMicros: "1" }])).toBeUndefined();
  });
});

describe.skipIf(!db)("identity on postgres", () => {
  it("stores an identity row and replaces it on save", async () => {
    const { svc, store } = service();
    const view = await svc.describe("agent");
    const row = { key: "agent", network: "testnet" as const, uaid: view.uaid, agentUri: view.agentUri, registration: view.registration, registrationHash: view.registrationHash, dryRun: true, updatedAt: "2026-03-01T12:00:00.000Z" };
    await store.saveIdentity(row);
    await store.saveIdentity({ ...row, agentId: "9", registeredUri: view.agentUri, dryRun: false });
    expect(await store.getIdentity("agent", "testnet")).toMatchObject({ agentId: "9", registeredUri: view.agentUri, dryRun: false, registration: view.registration });
    expect((await store.listIdentities("testnet")).map((r) => r.key)).toEqual(["agent"]);
    expect((await svc.describe("agent")).agentId).toBe("9");
  });

  it("register --dry persists the registration, and the signed IDENTITY record is stored with its HCS position", async () => {
    const { svc, store } = service();
    const out = await svc.register("agent");
    expect(out).toMatchObject({ action: "register", sent: false });
    const published = await svc.publishIdentity("agent");
    const row = await store.getIdentity("agent", "testnet");
    expect(row).toMatchObject({ agentUri: out.agentUri, hcs: { topicId: "0.0.5005", seq: published.seq } });
    expect(row?.signedRecord?.signature.value).toBe(published.record.signature.value);
  });

  it("closed take -> outcome from legs, thesis, EXIT envelope -> one reputation row and one REPUTATION envelope; sweep skips it afterwards", async () => {
    const { svc, hcs, store } = service();
    const pool = db!.pool;
    await insertTake(pool, TAKE_ID, "closed");
    await pool.query("UPDATE takes SET closed_at = created_at + interval '4 days' WHERE id = $1", [TAKE_ID]);
    await pool.query("INSERT INTO theses (take_id, json, hash) VALUES ($1, '{}'::jsonb, $2)", [TAKE_ID, THESIS]);
    await pool.query("INSERT INTO legs (take_id, id, venue, action, asset, weight, status, entry_amounts) VALUES ($1, 'l1', 'saucerswap_v2', 'swap', 'SAUCE', 1, 'exited', $2::jsonb)", [
      TAKE_ID,
      JSON.stringify({ costUsdMicros: "100000000", exitUsdMicros: "96800000" }),
    ]);
    await pool.query("INSERT INTO hcs_messages (topic, seq, type, take_id, hash, dry_run, envelope) VALUES ('0.0.7', 1, 'EXIT', $1, 'sha256:x', true, $2::jsonb)", [
      TAKE_ID,
      JSON.stringify({ v: 1, type: "EXIT", body: { reason: "kill condition priceCross", source: "rule" } }),
    ]);
    // the agent is registered (id 7), so the record is complete
    const view = await svc.describe("agent");
    await store.saveIdentity({ key: "agent", network: "testnet", agentId: "7", uaid: view.uaid, agentUri: view.agentUri, registration: view.registration, registrationHash: view.registrationHash, dryRun: false, updatedAt: "2026-03-01T12:00:00.000Z" });

    const outcomes = createPgOutcomeSource(pool);
    expect(await outcomes.pendingTakeIds("agent", 10)).toEqual([TAKE_ID]);
    expect(await outcomes.outcomeOf(TAKE_ID)).toMatchObject({ takeId: TAKE_ID, thesisHash: THESIS, pnlUsd: expect.closeTo(-3.2, 6), costUsd: 100, killReason: "kill condition priceCross", exitSource: "rule" });

    expect(await svc.sweep()).toEqual({ recorded: 1, retried: 0, failed: 0 });
    const [record] = await svc.reputation({ takeId: TAKE_ID });
    expect(record).toMatchObject({ status: "dry_run", agentId: "7", outcome: "loss", feedback: { value: "-320", tag1: "tradingYield", tag2: "week" } });
    expect(hcs.ofType("REPUTATION")).toHaveLength(1);
    expect((await pool.query("SELECT status, dry_run FROM reputation_records WHERE take_id = $1", [TAKE_ID])).rows).toEqual([{ status: "dry_run", dry_run: true }]);
    expect(await outcomes.pendingTakeIds("agent", 10)).toEqual([]);
    expect(await svc.sweep()).toEqual({ recorded: 0, retried: 0, failed: 0 });
    expect(registriesFor(parseEnv({ NETWORK: "testnet" }))?.chainId).toBe(296);
  });

  it("an open take has no outcome and is never pending", async () => {
    await insertTake(db!.pool, TAKE_ID, "open");
    const outcomes = createPgOutcomeSource(db!.pool);
    expect(await outcomes.pendingTakeIds("agent", 10)).toEqual([]);
    expect(await outcomes.outcomeOf(TAKE_ID)).toBeUndefined();
  });
});
