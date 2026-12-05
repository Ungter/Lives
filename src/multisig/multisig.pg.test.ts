// N8 on Postgres: owner-action approvals live under a vault scope (no take), signature progress is stored on the row, and the owner
// registry survives upserts. Skipped without a database (createTestDb returns undefined).
import { KeyList, PrivateKey } from "@hiero-ledger/sdk";
import * as proto from "@hiero-ledger/proto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApprovalService } from "../approvals/service.js";
import { createPgApprovalStore } from "../approvals/store.js";
import type { ScheduleSubmitter } from "../approvals/schedule.js";
import { createTestDb } from "../db/testing.js";
import { fastClock, mockHcs, envFor, OPERATOR_ID } from "../executor/testkit.js";
import type { MirrorAccount, MirrorSchedule } from "../lib/mirror.js";
import { FIXTURE_VAULT } from "../policy/fixtures.js";
import { createMultisigService, vaultScope } from "./service.js";
import { rawKeyHex } from "./keys.js";
import { createPgOwnerStore } from "./store.js";

const db = await createTestDb();
afterAll(() => db?.drop());

const OWNER = "0.0.7001";
const keys = [1, 2, 3].map((n) => PrivateKey.fromStringED25519(n.toString(16).padStart(2, "0").repeat(32)).publicKey);
const list = new KeyList(keys, 2);
const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

beforeEach(async () => {
  await db?.pool.query("TRUNCATE takes CASCADE");
  await db?.pool.query("DELETE FROM approvals");
  await db?.pool.query("DELETE FROM multisig_owners");
});

function build() {
  const clock = fastClock();
  const chain = new Map<string, MirrorSchedule>();
  const submitter: ScheduleSubmitter = {
    async create() {
      const scheduleId = `0.0.${9000 + chain.size + 1}`;
      chain.set(scheduleId, { schedule_id: scheduleId, payer_account_id: OWNER, executed_timestamp: null, deleted: false, signatures: [] });
      return { scheduleId, transactionId: `${OPERATOR_ID}@1.1` };
    },
    async delete(id) {
      chain.set(id, { ...chain.get(id)!, deleted: true });
      return { transactionId: `${OPERATOR_ID}@2.2` };
    },
  };
  const store = createPgApprovalStore(db!.pool);
  const approvals = createApprovalService({ env: envFor(true), network: "testnet", store, hcs: mockHcs(), clock, submitter, schedules: { get: async (id) => chain.get(id) }, logger: silent });
  const account: MirrorAccount = { account: OWNER, balance: { balance: 1 }, key: { _type: "ProtobufEncoded", key: Buffer.from(proto.proto.Key.encode(list._toProtobufKey() as proto.proto.IKey).finish()).toString("hex") } };
  const service = createMultisigService({
    env: envFor(true),
    network: "testnet",
    approvals,
    approvalStore: store,
    owners: createPgOwnerStore(db!.pool),
    mirror: { getAccount: async () => account },
    schedules: { get: async (id) => chain.get(id) },
    vault: FIXTURE_VAULT,
    clock,
    logger: silent,
  });
  return { service, store, chain };
}

describe.skipIf(!db)("threshold owner on Postgres", () => {
  it("stores a vault-scoped approval (no take), lists it by scope, and keeps the signature progress", async () => {
    const { service, store, chain } = build();
    const p = await service.propose({ kind: "pause", paused: true }, { owner: OWNER, dryRun: false });
    const scope = vaultScope(FIXTURE_VAULT);
    expect(p.approval).toMatchObject({ takeId: scope, status: "pending", dryRun: false, source: "owner" });
    const { rows } = await db!.pool.query<{ take_id: string | null; scope: string | null }>("SELECT take_id, scope FROM approvals");
    expect(rows).toEqual([{ take_id: null, scope }]);
    expect((await store.list({ takeId: scope })).map((r) => r.id)).toEqual([p.approval.id]);
    expect(await store.list({ takeId: "0x" + "ab".repeat(32) })).toEqual([]);

    const sid = p.approval.scheduleId!;
    chain.set(sid, { ...chain.get(sid)!, signatures: [{ public_key_prefix: Buffer.from(keys[0]!.toBytesRaw()).subarray(0, 8).toString("base64") }] });
    expect(await service.status(sid)).toMatchObject({ state: "collecting", collected: 1, required: 2, total: 3 });
    expect((await store.get(p.approval.id))!.payload.signatures).toMatchObject({ collected: 1, required: 2, signed: [rawKeyHex(keys[0]!)] });

    chain.set(sid, { ...chain.get(sid)!, executed_timestamp: "1800000100.000000001" });
    expect(await service.status(sid)).toMatchObject({ state: "executed" });
    expect((await store.get(p.approval.id))!.status).toBe("executed");
  });

  it("the owner registry upserts by (network, account) and prefers the account that owns the vault", async () => {
    const owners = createPgOwnerStore(db!.pool);
    const base = { userId: "u1", network: "testnet" as const, evmAddress: "0x0000000000000000000000000000000000001b59", threshold: 2, keys: keys.map(rawKeyHex) };
    const a = await owners.upsert({ ...base, accountId: "0.0.7001", status: "created" }, "2026-12-05T10:00:00.000Z");
    await owners.upsert({ ...base, accountId: "0.0.7002", status: "planned" }, "2026-12-05T11:00:00.000Z");
    expect((await owners.forUser("u1", "testnet"))!.accountId).toBe("0.0.7001");
    await owners.setStatus("testnet", "0.0.7002", "owner", "2026-12-05T12:00:00.000Z");
    expect((await owners.forUser("u1", "testnet"))!.accountId).toBe("0.0.7002");
    const again = await owners.upsert({ ...base, accountId: "0.0.7001", vault: "0x00000000000000000000000000000000000000a1", status: "created" }, "2026-12-05T13:00:00.000Z");
    expect(again).toMatchObject({ id: a.id, vault: "0x00000000000000000000000000000000000000a1", keys: base.keys, threshold: 2 });
    expect(again.createdAt).toBe(a.createdAt);
    expect(await owners.get("mainnet", "0.0.7001")).toBeUndefined();
  });
});
