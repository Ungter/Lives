import { afterAll, describe, expect, it } from "vitest";
import { createTestDb } from "../db/testing.js";
import { createFakeEmbeddings } from "../llm/embeddings.js";
import { createMockLlm } from "../llm/models.js";
import { createMockHcsPublisher } from "../hcs/mock.js";
import { diffHash } from "../memory/consolidate.js";
import { MemoryDiffError, renderDiff, type DiffRecord } from "../memory/diffs.js";
import { OwnerConfirmationRequired } from "../memory/profile.js";
import type { MemoryApi } from "./memory-routes.js";
import { createTestApi } from "./testing.js";

const post = (body?: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const DAY = "2026-12-04";

function record(over: Partial<DiffRecord> = {}): DiffRecord {
  const diff = {
    added: [{ kind: "lesson" as const, text: "Cut losers at the kill level", confidence: 0.6, provenance: "inferred" as const, outcome: -0.3 }],
    updated: [],
    superseded: [],
    pruned: [],
    profileChanges: [{ field: "riskDial" as const, value: 2, reason: "asked", current: 1 }],
  };
  return {
    id: "7",
    userId: "default",
    day: DAY,
    hash: diffHash("default", DAY, diff),
    diff,
    result: { rejected: [], items: { "profile:riskDial": { status: "pending" } } },
    hcsSeq: 3,
    appliedAt: "2026-12-05T03:00:00.000Z",
    confirmedAt: null,
    createdAt: "2026-12-05T03:00:00.000Z",
    proposals: diff.profileChanges,
    pendingConfirmation: true,
    ...over,
  };
}

function fakeMemory() {
  const calls: { consolidate: unknown[]; confirm: unknown[] } = { consolidate: [], confirm: [] };
  let stored = record();
  const memory: MemoryApi = {
    async consolidate(userId, options) {
      calls.consolidate.push({ userId, ...options });
      if (options.day === "2026-01-01") throw new MemoryDiffError("unavailable", "embeddings are required");
      return options.dry
        ? { status: "dry_run", userId, day: options.day ?? DAY, hash: stored.hash, diff: stored.diff, rejected: [], rendered: renderDiff(stored) }
        : { status: "created", userId, day: options.day ?? DAY, hash: stored.hash, diff: stored.diff, rejected: [], record: stored, rendered: renderDiff(stored) };
    },
    async list(_userId, options) {
      return options.pending && !stored.pendingConfirmation ? [] : [stored];
    },
    async get(_userId, id) {
      return id === stored.id ? stored : undefined;
    },
    async confirm(userId, id, ownerSig) {
      calls.confirm.push({ userId, id, ownerSig });
      if (id !== stored.id) throw new MemoryDiffError("not_found", `memory diff ${id} not found`);
      if (!ownerSig?.trim()) throw new OwnerConfirmationRequired(["riskDial"]);
      stored = { ...stored, confirmedAt: "2026-12-05T10:00:00.000Z", proposals: [], pendingConfirmation: false };
      return stored;
    },
  };
  return { memory, calls };
}

describe("/memory routes", () => {
  it("lists summaries and filters pending ones", async () => {
    const { memory } = fakeMemory();
    const t = createTestApi({ overrides: { memory } });
    const res = await t.app.request("/memory/diffs");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      diffs: [
        {
          id: "7",
          day: DAY,
          hash: record().hash,
          hcsSeq: 3,
          appliedAt: "2026-12-05T03:00:00.000Z",
          confirmedAt: null,
          createdAt: "2026-12-05T03:00:00.000Z",
          pendingConfirmation: true,
          counts: { added: 1, updated: 0, superseded: 0, pruned: 0, proposals: 1, rejected: 0 },
        },
      ],
    });
    expect((await t.app.request("/memory/diffs?pending=1")).status).toBe(200);
    expect((await t.app.request("/memory/diffs?limit=0")).status).toBe(400);
  });

  it("returns one diff with its git-style text, 404 for unknown ids, 400 for malformed ones", async () => {
    const t = createTestApi({ overrides: { memory: fakeMemory().memory } });
    const res = await t.app.request("/memory/diffs/7");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { diff: DiffRecord; text: string; counts: Record<string, number> };
    expect(body.diff).toMatchObject({ id: "7", day: DAY, pendingConfirmation: true });
    expect(body.text).toContain("@@ added (1) @@");
    expect(body.text).toContain("+ lesson [inferred c=0.60 outcome=-0.30] Cut losers at the kill level");
    expect(body.text).toContain("+ riskDial: 2  # asked  # PROPOSAL (not applied)");
    expect(body.counts.proposals).toBe(1);
    expect((await t.app.request("/memory/diffs/8")).status).toBe(404);
    expect((await t.app.request("/memory/diffs/abc")).status).toBe(400);
  });

  it("confirm needs ownerSig exactly like hard-rule profile saves", async () => {
    const { memory, calls } = fakeMemory();
    const t = createTestApi({ overrides: { memory } });
    const none = await t.app.request("/memory/diffs/7/confirm", post());
    expect(none.status).toBe(403);
    expect(await none.json()).toMatchObject({ error: { code: "owner_signature_required", details: { fields: ["riskDial"] } } });
    expect((await t.app.request("/memory/diffs/7/confirm", post({ ownerSig: "  " }))).status).toBe(403);
    expect((await t.app.request("/memory/diffs/7/confirm", post({ other: 1 }))).status).toBe(400);
    expect((await t.app.request("/memory/diffs/9/confirm", post({ ownerSig: "0xsig" }))).status).toBe(404);

    const ok = await t.app.request("/memory/diffs/7/confirm", post({ ownerSig: "0xsig" }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ diff: { confirmedAt: "2026-12-05T10:00:00.000Z", pendingConfirmation: false, proposals: [] } });
    expect(calls.confirm.at(-1)).toEqual({ userId: "default", id: "7", ownerSig: "0xsig" });
  });

  it("triggers a consolidation: 201 when created, dry runs return the text only, errors map to the API error shape", async () => {
    const { memory, calls } = fakeMemory();
    const t = createTestApi({ overrides: { memory } });
    const created = await t.app.request("/memory/consolidate", post({ day: DAY }));
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ status: "created", day: DAY, hash: record().hash, record: { id: "7" }, text: expect.stringContaining("@@ added (1) @@") });

    const dry = await t.app.request("/memory/consolidate", post({ dry: true }));
    expect(dry.status).toBe(200);
    const dryBody = (await dry.json()) as Record<string, unknown>;
    expect(dryBody).toMatchObject({ status: "dry_run" });
    expect(dryBody.record).toBeUndefined();
    expect(calls.consolidate).toEqual([
      { userId: "default", day: DAY },
      { userId: "default", dry: true },
    ]);

    expect((await t.app.request("/memory/consolidate", post())).status).toBe(201);
    expect((await t.app.request("/memory/consolidate", post({ day: "yesterday" }))).status).toBe(400);
    expect((await t.app.request("/memory/consolidate", post({ dry: "yes" }))).status).toBe(400);
    const unavailable = await t.app.request("/memory/consolidate", post({ day: "2026-01-01" }));
    expect(unavailable.status).toBe(502);
    expect(await unavailable.json()).toMatchObject({ error: { code: "upstream_error" } });
  });

  it("acts for the resolved user", async () => {
    const { memory, calls } = fakeMemory();
    const t = createTestApi({ overrides: { memory, resolveUser: () => "alice" } });
    await t.app.request("/memory/consolidate", post({ dry: true }));
    expect(calls.consolidate).toEqual([{ userId: "alice", dry: true }]);
  });
});

const db = await createTestDb();
afterAll(() => db?.drop());

describe.skipIf(!db)("/memory routes over postgres", () => {
  it("consolidates, lists, renders and confirms end to end", async () => {
    const pool = db!.pool;
    const userId = `api${Date.now().toString(36)}`;
    const takeId = `0x${"c".repeat(64)}`;
    await pool.query("INSERT INTO users (id) VALUES ($1)", [userId]);
    await pool.query("INSERT INTO takes (id, user_id, text, status, network, amount_usd, closed_at) VALUES ($1,$2,'long HBAR','closed','testnet',50,'2026-12-04T10:00:00Z')", [takeId, userId]);
    await pool.query("INSERT INTO legs (take_id, id, venue, action, asset, weight, entry_amounts, status) VALUES ($1,'l1','saucerswap_v2','swap','HBAR',1,$2::jsonb,'exited')", [takeId, JSON.stringify({ costUsdMicros: "50000000", exitUsdMicros: "56250000" })]);
    const hcs = createMockHcsPublisher();
    const llm = createMockLlm({
      objects: [
        {
          added: [{ kind: "lesson", text: "Trim into strength on HBAR rallies", confidence: 0.7, provenance: "inferred", takeId }],
          profileChanges: [{ field: "maxLeverage", value: 3, reason: "user wants more leverage" }],
        },
      ],
    });
    const t = createTestApi({ overrides: { db: pool, llm, hcs, embeddings: createFakeEmbeddings(), userId, getProfile: undefined, saveProfile: undefined } });

    const created = await t.app.request("/memory/consolidate", post({ day: DAY }));
    expect(created.status).toBe(201);
    const body = (await created.json()) as { record: DiffRecord; text: string };
    expect(body.record.hcsSeq).toBe(1);
    expect(body.text).toContain("+ lesson [inferred c=0.70 outcome=+0.50");

    const again = await t.app.request("/memory/consolidate", post({ day: DAY }));
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ status: "existing", hash: body.record.hash });
    expect(llm.objectCalls).toHaveLength(1);

    const list = (await (await t.app.request("/memory/diffs?pending=true")).json()) as { diffs: { id: string }[] };
    expect(list.diffs.map((d) => d.id)).toEqual([body.record.id]);

    expect((await t.app.request(`/memory/diffs/${body.record.id}/confirm`, post({}))).status).toBe(403);
    const profileBefore = await pool.query("SELECT max_leverage FROM profiles WHERE user_id = $1", [userId]);
    expect(profileBefore.rowCount).toBe(0);
    const confirmed = await t.app.request(`/memory/diffs/${body.record.id}/confirm`, post({ ownerSig: "0xowner" }));
    expect(confirmed.status).toBe(200);
    expect(Number((await pool.query("SELECT max_leverage FROM profiles WHERE user_id = $1", [userId])).rows[0].max_leverage)).toBe(3);
    const detail = (await (await t.app.request(`/memory/diffs/${body.record.id}`)).json()) as { text: string; diff: DiffRecord };
    expect(detail.diff.confirmedAt).not.toBeNull();
    expect(detail.text).toContain("# confirmed");
  });
});
