import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb } from "../db/testing.js";
import { createPgRuleStore } from "../rules/store.js";
import { makeTakeId } from "../shared/ids.js";
import { createPgFactoryStore, templateSkillId } from "./store.js";
import type { FactoryJobResult } from "./types.js";

const db = await createTestDb();
afterAll(() => db?.drop());

const MODULE = "0x00000000000000000000000000000000000c10E1";

describe.skipIf(!db)("pg factory store (migration 011)", () => {
  const takeId = makeTakeId("factory-pg");

  beforeAll(async () => {
    await db!.pool.query("INSERT INTO users (id, autonomy_level) VALUES ('default', 'auto')");
    await db!.pool.query("INSERT INTO profiles (user_id) VALUES ('default')");
    await db!.pool.query("INSERT INTO takes (id, user_id, text, network, amount_usd, status) VALUES ($1, 'default', 'HBAR down', 'testnet', 40, 'open')", [takeId]);
    await db!.pool.query("INSERT INTO kill_conditions (take_id, kind, params, enforcement) VALUES ($1, 'timeAfter', $2::jsonb, 'onchain')", [takeId, JSON.stringify({ kind: "timeAfter", unix: 1_900_000_000 })]);
  });

  const job = (over: Partial<FactoryJobResult> = {}): FactoryJobResult => ({
    jobId: "20261205120000-abcd1234",
    takeId,
    path: "composition",
    variant: "exit",
    outcome: "dry_run",
    steps: [{ name: "halmos", status: "passed", iteration: 0, durationMs: 12, report: "reports/halmos.json", hash: `sha256:${"ab".repeat(32)}` }],
    iterations: 0,
    reports: { halmos: { path: "reports/halmos.json", hash: `sha256:${"ab".repeat(32)}` } },
    dryRun: true,
    dir: ".factory/x",
    ...over,
  });

  it("logs a job (steps and report hashes as JSON) and updates it on a re-run", async () => {
    const store = createPgFactoryStore(db!.pool);
    await store.recordJob(job());
    await store.recordJob(job({ outcome: "rejected", reason: "halmos counterexample" }));
    const { rows } = await db!.pool.query<{ outcome: string; reason: string; steps: { name: string }[]; reports: { halmos: { hash: string } }; dry_run: boolean }>("SELECT outcome, reason, steps, reports, dry_run FROM factory_jobs");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: "rejected", reason: "halmos counterexample", dry_run: true });
    expect(rows[0]!.steps[0]!.name).toBe("halmos");
    expect(rows[0]!.reports.halmos.hash).toBe(`sha256:${"ab".repeat(32)}`);
  });

  it("saves the template as a rule_template skill once", async () => {
    const store = createPgFactoryStore(db!.pool);
    const id = templateSkillId(`0x${"77".repeat(32)}`, { kinds: ["timeAfter"] });
    await store.saveTemplate({ id, codehash: `0x${"77".repeat(32)}`, definition: { kinds: ["timeAfter"] } });
    await store.saveTemplate({ id, codehash: `0x${"77".repeat(32)}`, definition: { kinds: ["other"] } });
    const { rows } = await db!.pool.query<{ kind: string; codehash: string; definition: { kinds: string[] }; user_id: string | null }>("SELECT kind, codehash, definition, user_id FROM skills WHERE id = $1", [id]);
    expect(rows).toEqual([{ kind: "rule_template", codehash: `0x${"77".repeat(32)}`, definition: { kinds: ["timeAfter"] }, user_id: null }]);
  });

  it("the module row carries the factory's hashes; a re-write without them keeps them", async () => {
    const rules = createPgRuleStore(db!.pool);
    await rules.upsertModule({
      address: MODULE,
      takeId,
      codehash: `0x${"11".repeat(32)}`,
      templateId: "rule-module-v2",
      halmosHash: `sha256:${"cd".repeat(32)}`,
      testHash: `sha256:${"ee".repeat(32)}`,
      auditHash: `sha256:${"ff".repeat(32)}`,
      auditReportUri: "reports/audit.md",
      codeHash: `sha256:${"12".repeat(32)}`,
      factoryJobId: "20261205120000-abcd1234",
    });
    await rules.upsertModule({ address: MODULE, takeId, codehash: `0x${"11".repeat(32)}`, templateId: "rule-module-v2" });
    expect(await rules.moduleOf(takeId)).toEqual({
      address: MODULE.toLowerCase(),
      takeId,
      codehash: `0x${"11".repeat(32)}`,
      templateId: "rule-module-v2",
      testHash: `sha256:${"ee".repeat(32)}`,
      auditHash: `sha256:${"ff".repeat(32)}`,
      auditReportUri: "reports/audit.md",
      codeHash: `sha256:${"12".repeat(32)}`,
      factoryJobId: "20261205120000-abcd1234",
    });
  });

  it("a rejected job puts the take's active conditions back on off-chain monitoring", async () => {
    const rules = createPgRuleStore(db!.pool);
    await rules.markOffchain(takeId);
    expect((await rules.conditions(takeId)).map((c) => [c.enforcement, c.moduleAddress])).toEqual([["offchain", undefined]]);
  });
});
