import * as proto from "@hiero-ledger/proto";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { parseEnv } from "../config/env.js";
import { errorResponse } from "../api/errors.js";
import { parseEcdsaKey } from "../lib/hedera.js";
import type { MirrorSchedule } from "../lib/mirror.js";
import { FIXTURE_ROUTER } from "../policy/fixtures.js";
import { fastClock, mockHcs, envFor, TAKE_ID } from "../executor/testkit.js";
import { runCommand, parseArgs } from "./cli-core.js";
import { registerApprovalRoutes } from "./routes.js";
import {
  DEFAULT_NODE,
  MAX_SCHEDULE_EXPIRY_SEC,
  clampExpirySec,
  decodeScheduleCreate,
  freezeScheduleCreate,
  freezeScheduleSign,
  innerTxHash,
  scheduleMemo,
  signBytes,
  type ScheduleSpec,
  type ScheduleSubmitter,
} from "./schedule.js";
import { ApprovalStateError, createApprovalService } from "./service.js";
import { createMemoryApprovalStore } from "./store.js";
import { ApprovalUnavailableError, type ApprovalRecord, type ApprovalRequestInput, type ScheduledAction } from "./types.js";

const OWNER = "0.0.2002";
const OPERATOR = "0.0.1001";
const operatorKey = parseEcdsaKey("11".repeat(32));
const ownerKey = parseEcdsaKey("22".repeat(32));
const SWAP: ScheduledAction = { kind: "evm", tx: { target: FIXTURE_ROUTER, calldata: "0x38ed1739aabbccdd", value: "0" }, gas: 400_000 };
const TRANSFER: ScheduledAction = { kind: "native", action: { kind: "transferHbar", to: "0.0.3003", tinybars: "500000000" } };

const spec = (action: ScheduledAction = SWAP, expiresAtMs = 1_800_086_400_000): ScheduleSpec => ({
  action,
  owner: OWNER,
  operator: OPERATOR,
  adminKey: operatorKey.publicKey,
  memo: scheduleMemo(TAKE_ID, "s1"),
  expiresAtMs,
});

describe("schedule construction (offline)", () => {
  it("wraps a ContractExecuteTransaction: operator creates, owner is the scheduled payer, admin key is the operator's, expiry set", () => {
    const frozen = freezeScheduleCreate(spec(), 1_800_000_000_000);
    const d = decodeScheduleCreate(frozen.bytes);
    expect(d.type).toBe("ScheduleCreateTransaction");
    expect(d.transactionId?.startsWith(`${OPERATOR}@`)).toBe(true);
    expect(d.payerAccountId).toBe(OWNER);
    expect(d.memo).toBe(scheduleMemo(TAKE_ID, "s1"));
    expect(d.memo).toContain(TAKE_ID.slice(0, 18));
    expect(d.memo).toContain("s1");
    // the SDK does not restore expiry on decode: read it from the protobuf body that would go to the network
    const list = proto.proto.TransactionList.decode(frozen.bytes);
    const body = proto.proto.TransactionBody.decode(proto.proto.SignedTransaction.decode(list.transactionList[0]!.signedTransactionBytes!).bodyBytes!);
    expect(Number(body.scheduleCreate!.expirationTime!.seconds)).toBe(1_800_086_400);
    expect(body.scheduleCreate!.waitForExpiry).toBe(false);
    expect(d.adminKey).toBe(operatorKey.publicKey.toString());
    expect(d.inner).toMatchObject({ type: "ContractExecuteTransaction", contractId: "0.0.19264", gas: "400000", functionParameters: "38ed1739aabbccdd" });
    expect(frozen.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("wraps a native transfer from the owner", () => {
    const d = decodeScheduleCreate(freezeScheduleCreate(spec(TRANSFER), 1_800_000_000_000).bytes);
    expect(d.inner.type).toBe("TransferTransaction");
    expect(d.payerAccountId).toBe(OWNER);
  });

  it("is deterministic for the same clock, and the inner hash depends on the action and owner only", () => {
    expect(freezeScheduleCreate(spec(), 1_800_000_000_000).hash).toBe(freezeScheduleCreate(spec(), 1_800_000_000_000).hash);
    expect(freezeScheduleCreate(spec(), 1_800_000_000_000).hash).not.toBe(freezeScheduleCreate(spec(), 1_800_000_001_000).hash);
    expect(innerTxHash(SWAP, OWNER)).toBe(innerTxHash(SWAP, OWNER));
    expect(innerTxHash(SWAP, OWNER)).not.toBe(innerTxHash({ ...SWAP, gas: 400_001 }, OWNER));
    expect(innerTxHash(TRANSFER, OWNER)).not.toBe(innerTxHash(TRANSFER, "0.0.9"));
  });

  it("memo is at most 100 bytes and expiry is clamped to the network maximum", () => {
    expect(Buffer.byteLength(scheduleMemo(TAKE_ID, "x".repeat(300)))).toBeLessThanOrEqual(100);
    expect(clampExpirySec(86_400)).toBe(86_400);
    expect(clampExpirySec(10 ** 9)).toBe(MAX_SCHEDULE_EXPIRY_SEC);
    expect(clampExpirySec(0)).toBe(1);
  });

  it("ScheduleSign bytes are frozen for the owner and can be signed locally", async () => {
    const sign = freezeScheduleSign("0.0.7001", OWNER, 1_800_000_000_000);
    expect(sign.transactionId.startsWith(`${OWNER}@`)).toBe(true);
    const signed = await signBytes(sign.bytes, ownerKey);
    expect(signed.signatures).toBe(1);
    expect(signed.hash).not.toBe(sign.hash);
    expect(DEFAULT_NODE).toBe("0.0.3");
  });
});

function make(live = false, over: { ownerOf?: (t: string) => Promise<string | undefined> } = {}) {
  const clock = fastClock();
  const hcs = mockHcs();
  const store = createMemoryApprovalStore();
  const chain = new Map<string, MirrorSchedule>();
  const created: ScheduleSpec[] = [];
  const deleted: string[] = [];
  const resumed: ApprovalRecord[] = [];
  const failures = { resume: 0 };
  const submitter: ScheduleSubmitter = {
    async create(s) {
      created.push(s);
      const scheduleId = `0.0.${7000 + created.length}`;
      chain.set(scheduleId, { schedule_id: scheduleId, executed_timestamp: null, deleted: false });
      return { scheduleId, transactionId: `${OPERATOR}@1.1` };
    },
    async delete(id) {
      deleted.push(id);
      chain.set(id, { schedule_id: id, executed_timestamp: null, deleted: true });
      return { transactionId: `${OPERATOR}@2.2` };
    },
  };
  const service = createApprovalService({
    env: envFor(live),
    network: "testnet",
    store,
    hcs,
    clock,
    submitter,
    schedules: { get: async (id) => chain.get(id) },
    ownerOf: over.ownerOf ?? (async () => OWNER),
    resume: async (r) => {
      if (failures.resume > 0) {
        failures.resume -= 1;
        throw new Error("executor down");
      }
      resumed.push(r);
    },
    logger: { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } },
  });
  return { service, clock, hcs, store, chain, created, deleted, resumed, failures };
}

const input = (over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput => ({
  takeId: TAKE_ID,
  stepId: "s1",
  idempotencyKey: `${TAKE_ID}:s1`,
  dryRun: true,
  action: SWAP,
  stage: "postCore",
  reasons: [{ rule: "approval_required", message: "step of $150 exceeds the approval threshold", severity: "block" }],
  venue: "saucerswap_v1",
  stepAction: "swap",
  usdValue: 150,
  assets: ["USDC", "SAUCE"],
  amounts: { "out:USDC": "150000000", "in:SAUCE": "2900000000" },
  ...over,
});

describe("approval lifecycle (mocked mirror)", () => {
  it("dry run: builds, hashes and stores a pending approval; nothing is submitted; a retry returns the same one", async () => {
    const t = make(true);
    const a = await t.service.request(input({ dryRun: true }));
    expect(a).toMatchObject({ status: "pending", dryRun: true, created: true });
    expect(a.scheduleId).toBeUndefined();
    expect(t.created).toHaveLength(0);
    const rec = (await t.service.get(a.id))!;
    expect(rec.payload).toMatchObject({ owner: OWNER, operator: OPERATOR, stage: "postCore", usdValue: 150 });
    expect(rec.payload.scheduleCreateHash).toMatch(/^sha256:/);
    expect(rec.innerTxHash).toBe(innerTxHash(SWAP, OWNER));
    expect(Date.parse(rec.expiresAt) - Date.parse(rec.createdAt)).toBe(86_400_000); // APPROVAL_EXPIRY_SEC
    // LIVE_TX=1 but the run is a dry run: no HCS write either
    expect(t.hcs.ofType("APPROVAL_REQUESTED")).toHaveLength(0);
    const again = await t.service.request(input({ dryRun: true }));
    expect(again).toMatchObject({ id: a.id, created: false });
  });

  it("without LIVE_TX every request is a dry run and APPROVAL_REQUESTED is recorded", async () => {
    const t = make(false);
    const a = await t.service.request(input({ dryRun: false }));
    expect(a.dryRun).toBe(true);
    expect(t.created).toHaveLength(0);
    expect(t.hcs.ofType("APPROVAL_REQUESTED")).toHaveLength(1);
    expect(t.hcs.ofType("APPROVAL_REQUESTED")[0]!.body).toMatchObject({ approvalId: a.id, owner: OWNER, usdValue: 150, dryRun: true });
  });

  it("live: one ScheduleCreate per step, however often the step asks", async () => {
    const t = make(true);
    const a = await t.service.request(input({ dryRun: false }));
    expect(a).toMatchObject({ status: "pending", dryRun: false, scheduleId: "0.0.7001", created: true });
    expect(t.created).toHaveLength(1);
    expect(t.created[0]).toMatchObject({ owner: OWNER, operator: OPERATOR, memo: scheduleMemo(TAKE_ID, "s1") });
    const again = await t.service.request(input({ dryRun: false }));
    expect(again).toMatchObject({ id: a.id, created: false, scheduleId: "0.0.7001" });
    expect(t.created).toHaveLength(1);
    expect(t.hcs.ofType("APPROVAL_REQUESTED")).toHaveLength(1);
  });

  it("a live request replaces the dry-run record of the same step", async () => {
    const t = make(true);
    const dry = await t.service.request(input({ dryRun: true }));
    const live = await t.service.request(input({ dryRun: false }));
    expect(live.id).not.toBe(dry.id);
    expect(live.scheduleId).toBe("0.0.7001");
    expect((await t.service.get(dry.id))!.status).toBe("deleted");
  });

  it("executed on the mirror: resolves once, APPROVAL_RESOLVED, resumes the saga exactly once", async () => {
    const t = make(true);
    const a = await t.service.request(input({ dryRun: false }));
    expect((await t.service.refresh(a.id)).status).toBe("pending");
    t.chain.set("0.0.7001", { schedule_id: "0.0.7001", executed_timestamp: "1800000100.000000001", deleted: false });
    const done = await t.service.refresh(a.id);
    expect(done).toMatchObject({ status: "executed", executedTimestamp: "1800000100.000000001" });
    expect((await t.service.refresh(a.id)).status).toBe("executed");
    expect(t.hcs.ofType("APPROVAL_RESOLVED")).toHaveLength(1);
    expect(t.hcs.ofType("APPROVAL_RESOLVED")[0]!.body).toMatchObject({ status: "executed", executedTimestamp: "1800000100.000000001" });
    const first = await t.service.sync();
    expect(first.resumed).toBe(1);
    expect(t.resumed.map((r) => r.id)).toEqual([a.id]);
    expect((await t.service.sync()).resumed).toBe(0);
    expect(t.resumed).toHaveLength(1);
    // an executed approval is still the active one for its step: the step is never scheduled again
    expect((await t.service.request(input({ dryRun: false }))).id).toBe(a.id);
    expect(t.created).toHaveLength(1);
  });

  it("a failed resume is retried by the next sync", async () => {
    const t = make(true);
    const a = await t.service.request(input({ dryRun: false }));
    t.chain.set("0.0.7001", { schedule_id: "0.0.7001", executed_timestamp: "1800000100.000000001" });
    t.failures.resume = 1;
    const s1 = await t.service.sync();
    expect(s1).toMatchObject({ executed: 1, resumed: 0, errors: 1 });
    expect((await t.service.sync()).resumed).toBe(1);
    expect(t.resumed[0]!.id).toBe(a.id);
  });

  it("not signed before expiry: expired; executed wins when both are true", async () => {
    const t = make(true);
    const a = await t.service.request(input({ dryRun: false }));
    t.clock.t += 86_400_001;
    expect((await t.service.refresh(a.id)).status).toBe("expired");
    expect(t.hcs.ofType("APPROVAL_RESOLVED")[0]!.body).toMatchObject({ status: "expired" });

    const u = make(true);
    const b = await u.service.request(input({ dryRun: false }));
    u.clock.t += 86_400_001;
    u.chain.set("0.0.7001", { schedule_id: "0.0.7001", executed_timestamp: "1800086399.000000000" });
    expect((await u.service.refresh(b.id)).status).toBe("executed");
  });

  it("a schedule deleted on the network resolves as deleted; a new request may then schedule the step again", async () => {
    const t = make(true);
    const a = await t.service.request(input({ dryRun: false }));
    t.chain.set("0.0.7001", { schedule_id: "0.0.7001", deleted: true });
    expect((await t.service.refresh(a.id)).status).toBe("deleted");
    const b = await t.service.request(input({ dryRun: false }));
    expect(b.id).not.toBe(a.id);
    expect(b.scheduleId).toBe("0.0.7002");
  });

  it("RETURN_BYTES: frozen ScheduleSign for the owner; a dry-run record is only previewable", async () => {
    const t = make(true);
    const dry = await t.service.request(input({ dryRun: true }));
    await expect(t.service.bytes(dry.id)).rejects.toBeInstanceOf(ApprovalStateError);
    const preview = await t.service.bytes(dry.id, { preview: true });
    expect(preview.preview).toBe(true);

    const live = await t.service.request(input({ stepId: "s2", idempotencyKey: `${TAKE_ID}:s2`, dryRun: false }));
    const out = await t.service.bytes(live.id);
    expect(out).toMatchObject({ approvalId: live.id, scheduleId: live.scheduleId, signer: OWNER, preview: false });
    const signed = await signBytes(Buffer.from(out.bytes, "base64"), ownerKey);
    expect(signed.signatures).toBe(1);
    t.chain.set(live.scheduleId!, { schedule_id: live.scheduleId!, executed_timestamp: "1800000100.000000001" });
    await expect(t.service.bytes(live.id)).rejects.toThrow(/executed/);
  });

  it("reject: a dry-run record is rejected outright; a live schedule is deleted only with LIVE_TX", async () => {
    const t = make(true);
    const dry = await t.service.request(input({ dryRun: true }));
    expect(await t.service.reject(dry.id)).toMatchObject({ submitted: false, record: { status: "rejected" } });

    const live = await t.service.request(input({ stepId: "s2", idempotencyKey: `${TAKE_ID}:s2`, dryRun: false }));
    const preview = await t.service.reject(live.id, { dryRun: true });
    expect(preview).toMatchObject({ submitted: false, dryRun: true, record: { status: "pending" } });
    expect(preview.delete?.hash).toMatch(/^sha256:/);
    expect(t.deleted).toHaveLength(0);
    const out = await t.service.reject(live.id);
    expect(out).toMatchObject({ submitted: true, record: { status: "rejected" } });
    expect(t.deleted).toEqual([live.scheduleId]);

    const off = make(false);
    const rec = await off.service.request(input({ dryRun: false }));
    expect(rec.dryRun).toBe(true);
  });

  it("no owner account: the request is unavailable (the executor falls back to the plain block)", async () => {
    const t = make(true, { ownerOf: async () => undefined });
    await expect(t.service.request(input())).rejects.toBeInstanceOf(ApprovalUnavailableError);
    const explicit = await t.service.request(input({ owner: "0.0.4004" }));
    expect((await t.service.get(explicit.id))!.payload.owner).toBe("0.0.4004");
  });

  it("view decodes the inner transaction and carries the policy reasons and amounts", async () => {
    const t = make(true);
    const a = await t.service.request(input({ dryRun: false }));
    const v = t.service.view((await t.service.get(a.id))!);
    expect(v.inner).toMatchObject({ kind: "evm", type: "ContractExecuteTransaction", target: FIXTURE_ROUTER, gas: 400_000 });
    expect(v.reasons[0]).toMatchObject({ rule: "approval_required" });
    expect(v.amounts).toEqual({ "out:USDC": "150000000", "in:SAUCE": "2900000000" });
    expect(v.hashscanUrl).toBe("https://hashscan.io/testnet/schedule/0.0.7001");
    expect(v.owner).toBe(OWNER);
  });
});

describe("approval routes", () => {
  function app(t: ReturnType<typeof make>, allow = true) {
    const hono = new Hono();
    hono.onError((err, c) => errorResponse(c, err));
    registerApprovalRoutes(hono, { approvals: t.service, authorize: async () => allow });
    return hono;
  }
  const post = (a: Hono, path: string, body: unknown = {}) => a.request(path, { method: "POST", body: JSON.stringify(body) });

  it("lists, shows, returns sign bytes, rejects", async () => {
    const t = make(true);
    const a = await t.service.request(input({ dryRun: false }));
    const h = app(t);
    const list = (await (await h.request("/approvals?status=pending")).json()) as { approvals: { id: string }[] };
    expect(list.approvals.map((x) => x.id)).toEqual([a.id]);
    const one = (await (await h.request(`/approvals/${a.id}`)).json()) as { approval: { inner: { kind: string }; reasons: unknown[] } };
    expect(one.approval.inner.kind).toBe("evm");
    expect(one.approval.reasons).toHaveLength(1);
    const bytes = await post(h, `/approvals/${a.id}/bytes`);
    expect(bytes.status).toBe(200);
    expect(((await bytes.json()) as { scheduleId: string }).scheduleId).toBe("0.0.7001");
    const rej = await post(h, `/approvals/${a.id}/reject`);
    expect(rej.status).toBe(200);
    expect(((await rej.json()) as { approval: { status: string } }).approval.status).toBe("rejected");
    expect((await post(h, `/approvals/${a.id}/bytes`)).status).toBe(409);
  });

  it("hides approvals of other users and validates input", async () => {
    const t = make(false);
    const a = await t.service.request(input());
    const h = app(t, false);
    expect((await h.request(`/approvals/${a.id}`)).status).toBe(404);
    expect(((await (await h.request("/approvals")).json()) as { approvals: unknown[] }).approvals).toEqual([]);
    expect((await app(t).request("/approvals/bad%20id")).status).toBe(400);
    expect((await post(app(t), `/approvals/${a.id}/bytes`, { nope: 1 })).status).toBe(400);
    expect((await app(t).request("/approvals/apr_unknown")).status).toBe(404);
  });
});

describe("approvals CLI", () => {
  const cliEnv = (live = false) =>
    parseEnv({
      NETWORK: "testnet",
      LIVE_TX: live ? "1" : "0",
      HEDERA_TESTNET_OPERATOR_ID: OPERATOR,
      HEDERA_TESTNET_OPERATOR_KEY: "11".repeat(32),
      HEDERA_TESTNET_BORROWER_ID: OWNER,
      HEDERA_TESTNET_BORROWER_KEY: "22".repeat(32),
    });

  it("parses arguments", () => {
    expect(parseArgs(["sign", "apr_1", "--dry"])).toEqual({ command: "sign", id: "apr_1", flags: { dry: true } });
    expect(parseArgs(["list", "--status=pending"]).flags).toEqual({ status: "pending" });
    expect(parseArgs(["bogus"]).command).toBeUndefined();
  });

  it("sign --dry signs locally and sends nothing; sign needs the owner's key", async () => {
    const t = make(true);
    const a = await t.service.request(input({ dryRun: false }));
    const out: unknown[] = [];
    let submitted = 0;
    const ctx = { approvals: t.service, env: cliEnv(true), network: "testnet" as const, print: (v: unknown) => out.push(v), submit: async () => (submitted++, { status: "SUCCESS", transactionId: "x" }) };
    expect(await runCommand(parseArgs(["sign", a.id, "--dry"]), ctx)).toBe(0);
    expect(out[0]).toMatchObject({ approvalId: a.id, signer: OWNER, signatures: 1, submitted: false, dryRun: true });
    expect(submitted).toBe(0);
    // live: LIVE_TX=1 and no --dry
    expect(await runCommand(parseArgs(["sign", a.id]), ctx)).toBe(0);
    expect(submitted).toBe(1);
    expect(out[1]).toMatchObject({ submitted: true, status: "SUCCESS" });
    // without LIVE_TX a plain `sign` is still a dry run
    out.length = 0;
    expect(await runCommand(parseArgs(["sign", a.id]), { ...ctx, env: cliEnv(false) })).toBe(0);
    expect(out[0]).toMatchObject({ submitted: false, reason: "LIVE_TX is not 1" });
    expect(submitted).toBe(1);

    const wrong = make(false, { ownerOf: async () => "0.0.4004" });
    const b = await wrong.service.request(input());
    await expect(runCommand(parseArgs(["sign", b.id, "--preview"]), { ...ctx, approvals: wrong.service })).rejects.toThrow(/must be signed by 0.0.4004/);
  });

  it("list and show", async () => {
    const t = make(false);
    const a = await t.service.request(input());
    const out: { approvals?: { id: string }[]; approval?: { id: string } }[] = [];
    const ctx = { approvals: t.service, env: cliEnv(), network: "testnet" as const, print: (v: unknown) => out.push(v as never) };
    expect(await runCommand(parseArgs(["list"]), ctx)).toBe(0);
    expect(out[0]!.approvals![0]!.id).toBe(a.id);
    expect(await runCommand(parseArgs(["show", a.id]), ctx)).toBe(0);
    expect(out[1]!.approval!.id).toBe(a.id);
    expect(await runCommand(parseArgs(["show", "apr_missing"]), ctx)).toBe(1);
  });
});
