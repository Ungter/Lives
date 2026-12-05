// Approval service (N7): turns a policy needs_approval into a scheduled transaction the owner signs in HashPack.
//
// Dry-run by default: the ScheduleCreate is built, frozen and hashed and the approval stored as pending, but nothing is submitted.
// Only LIVE_TX=1 on a non-dry-run request calls the ScheduleSubmitter. The schedule IS the execution: once it ran, the step is settled
// from the approval and is never sent again; an expired / deleted / rejected approval fails the step without a transaction id.
import type { PublicKey } from "@hiero-ledger/sdk";
import { borrowerFor, operatorFor, type Env } from "../config/env.js";
import { networkInfo } from "../config/networks.js";
import type { Db } from "../db/client.js";
import { buildEnvelope } from "../hcs/envelope.js";
import { systemClock } from "../lib/clock.js";
import { parseEcdsaKey } from "../lib/hedera.js";
import { sha256Hex } from "../lib/hash.js";
import { createLogger, type Logger } from "../lib/log.js";
import { getMirrorSchedule, type MirrorSchedule } from "../lib/mirror.js";
import { decodeCalldata } from "../policy/abis.js";
import type { Clock, HcsPublisher } from "../shared/ports.js";
import type { HcsMessageType, JsonObject, Network } from "../shared/schemas.js";
import {
  clampExpirySec,
  createSdkScheduleSubmitter,
  freezeScheduleCreate,
  freezeScheduleDelete,
  freezeScheduleSign,
  innerTxHash,
  scheduleMemo,
  toBase64,
  type ScheduleSpec,
  type ScheduleSubmitter,
} from "./schedule.js";
import {
  ApprovalUnavailableError,
  isResolved,
  type ApprovalFilter,
  type ApprovalPayload,
  type ApprovalRecord,
  type ApprovalRequestInput,
  type ApprovalStore,
  type ApprovalTicket,
  type ExecutorApprovals,
} from "./types.js";

export class ApprovalNotFoundError extends Error {
  constructor(id: string) {
    super(`approval ${id} not found`);
    this.name = "ApprovalNotFoundError";
  }
}

/** The approval is not in a state that allows the operation (already resolved, no schedule yet, expired). */
export class ApprovalStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApprovalStateError";
  }
}

export interface ScheduleReader {
  get(scheduleId: string): Promise<MirrorSchedule | undefined>;
}

export interface ApprovalServiceDeps {
  env: Env;
  network: Network;
  store: ApprovalStore;
  hcs: HcsPublisher;
  /** Mirror node schedule lookup. Default: GET {mirror}/api/v1/schedules/{id}. */
  schedules?: ScheduleReader;
  /** Needed for the default schedule reader. */
  mirror?: { baseUrl: string };
  /** Live submission. Default: the SDK submitter (only ever called with LIVE_TX=1). */
  submitter?: ScheduleSubmitter;
  clock?: Clock;
  logger?: Logger;
  /** Account that signs approvals for a take. Default: users.hedera_account of the take's user (see createOwnerResolver). */
  ownerOf?: (takeId: string) => Promise<string | undefined>;
  /** Operator account and admin key. Default: the network's operator from env. */
  operator?: { accountId: string; adminKey: PublicKey };
  /** Resumes the saga of a take whose approval resolved (executor.executePlan with resume). */
  resume?: (record: ApprovalRecord) => Promise<void>;
}

export interface ApprovalView {
  id: string;
  takeId: string;
  stepId: string;
  status: ApprovalRecord["status"];
  dryRun: boolean;
  scheduleId?: string;
  hashscanUrl?: string;
  owner: string;
  operator: string;
  memo: string;
  innerTxHash: string;
  scheduleCreateHash: string;
  createdAt: string;
  expiresAt: string;
  resolvedAt?: string;
  resolvedReason?: string;
  executedTimestamp?: string;
  source: ApprovalPayload["source"];
  stage: ApprovalPayload["stage"];
  reasons: ApprovalPayload["reasons"];
  venue?: string;
  stepAction?: string;
  usdValue?: number;
  assets?: string[];
  /** Planned in/out amounts of the step. */
  amounts?: Record<string, string>;
  /** Vault owner action (N8). */
  ownerAction?: ApprovalPayload["ownerAction"];
  /** Threshold-key owner: signatures collected so far (N8). */
  signatures?: ApprovalPayload["signatures"];
  /** The wrapped transaction in readable form. */
  inner: JsonObject;
}

export interface SignBytes {
  approvalId: string;
  scheduleId: string;
  /** The account that must sign. */
  signer: string;
  transactionId: string;
  validStart: string;
  /** Frozen ScheduleSignTransaction, base64 (HAK RETURN_BYTES shape: the wallet signs and submits). */
  bytes: string;
  hash: string;
  expiresAt: string;
  /** True when the approval is a dry-run record: the bytes name a placeholder schedule and must not be signed. */
  preview: boolean;
  note: string;
}

export interface RejectResult {
  record: ApprovalRecord;
  /** True when a ScheduleDelete went to the network. */
  submitted: boolean;
  dryRun: boolean;
  delete?: { bytes: string; hash: string };
}

export interface SyncSummary {
  checked: number;
  executed: number;
  expired: number;
  deleted: number;
  resumed: number;
  errors: number;
}

export interface ApprovalService {
  request(input: ApprovalRequestInput): Promise<ApprovalTicket>;
  get(id: string): Promise<ApprovalRecord | undefined>;
  list(filter?: ApprovalFilter): Promise<ApprovalRecord[]>;
  /** Readable approval with the decoded inner transaction. */
  view(record: ApprovalRecord): ApprovalView;
  /** Re-reads the schedule on the mirror node and resolves the approval when it executed, was deleted or expired. */
  refresh(id: string): Promise<ApprovalRecord>;
  /** Frozen ScheduleSign bytes for the owner to sign in HashPack. `preview` allows a dry-run record (placeholder schedule, never signable). */
  bytes(id: string, options?: { preview?: boolean }): Promise<SignBytes>;
  /** ScheduleDelete (admin key = operator). Without LIVE_TX the delete is only built and hashed; a record that never reached the chain is rejected outright. */
  reject(id: string, options?: { dryRun?: boolean }): Promise<RejectResult>;
  /** Refreshes every pending approval and resumes the saga of resolved ones. */
  sync(): Promise<SyncSummary>;
  setResumer(resume: ApprovalServiceDeps["resume"]): void;
  forExecutor(): ExecutorApprovals;
}

const PLACEHOLDER_SCHEDULE = "0.0.0";

export const approvalId = (idempotencyKey: string, attempt: number): string => `apr_${sha256Hex(`${idempotencyKey}:${attempt}`).slice(0, 20)}`;

/** Owner of a take's approvals: the bound HashPack account of its user, else (testnet) the borrower account as a stand-in. */
export function createOwnerResolver(db: Db, env: Env, network: Network): (takeId: string) => Promise<string | undefined> {
  return async (takeId) => {
    const { rows } = await db.query<{ hedera_account: string | null }>(
      "SELECT u.hedera_account FROM takes t JOIN users u ON u.id = t.user_id WHERE t.id = $1",
      [takeId],
    );
    return rows[0]?.hedera_account ?? (network === "testnet" ? borrowerFor(env)?.accountId : undefined);
  };
}

const ticketOf = (r: ApprovalRecord, created: boolean): ApprovalTicket => ({
  id: r.id,
  status: r.status,
  dryRun: r.dryRun,
  ...(r.scheduleId ? { scheduleId: r.scheduleId } : {}),
  expiresAt: r.expiresAt,
  innerTxHash: r.innerTxHash,
  ...(r.executedTimestamp ? { executedTimestamp: r.executedTimestamp } : {}),
  ...(r.resolvedReason ? { resolvedReason: r.resolvedReason } : {}),
  ...(r.payload.amounts ? { amounts: r.payload.amounts } : {}),
  created,
});

const bigintJson = (v: unknown): unknown =>
  typeof v === "bigint" ? v.toString() : Array.isArray(v) ? v.map(bigintJson) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, bigintJson(x)])) : v;

function describeInner(p: ApprovalPayload): JsonObject {
  const a = p.action;
  if (a.kind === "native") return { kind: "native", ...(a.action as unknown as JsonObject) };
  let decoded: unknown;
  try {
    decoded = decodeCalldata(a.tx.target, a.tx.calldata as `0x${string}`);
  } catch {
    decoded = undefined;
  }
  return {
    kind: "evm",
    type: "ContractExecuteTransaction",
    target: a.tx.target,
    valueTinybar: a.tx.value,
    gas: a.gas,
    calldata: a.tx.calldata,
    ...(decoded ? { decoded: bigintJson(decoded) as JsonObject } : {}),
  };
}

export function createApprovalService(deps: ApprovalServiceDeps): ApprovalService {
  const { env, network, store, hcs } = deps;
  const clock = deps.clock ?? systemClock;
  const logger = deps.logger ?? createLogger("approvals");
  const schedules: ScheduleReader =
    deps.schedules ?? (deps.mirror ? { get: (id) => getMirrorSchedule(deps.mirror!.baseUrl, id) } : { get: async () => undefined });
  let submitter = deps.submitter;
  const getSubmitter = (): ScheduleSubmitter => (submitter ??= createSdkScheduleSubmitter(env, network));
  let resume = deps.resume;
  const nowIso = (): string => new Date(clock.now()).toISOString();

  function operator(): { accountId: string; adminKey: PublicKey } {
    if (deps.operator) return deps.operator;
    const creds = operatorFor(env, network);
    if (!creds) throw new ApprovalUnavailableError(`no operator configured for ${network}: cannot build a ScheduleCreate`);
    return { accountId: creds.accountId, adminKey: parseEcdsaKey(creds.privateKeyHex).publicKey };
  }

  const specOf = (r: ApprovalRecord, adminKey: PublicKey): ScheduleSpec => ({
    action: r.payload.action,
    owner: r.payload.owner,
    operator: r.payload.operator,
    adminKey,
    memo: r.payload.memo,
    expiresAtMs: Date.parse(r.expiresAt),
  });

  async function publish(type: HcsMessageType, r: ApprovalRecord, body: JsonObject): Promise<void> {
    if (r.dryRun && env.LIVE_TX) return;
    // Vault owner actions (N8) belong to no take: they go to the agent topic, with the vault scope in the body.
    const scoped = r.payload.source !== "owner";
    try {
      if (scoped) await hcs.createTakeTopic(r.takeId);
      await hcs.publish(
        buildEnvelope({
          type,
          ...(scoped ? { takeId: r.takeId } : {}),
          ts: clock.now(),
          hashes: { innerTx: r.innerTxHash as `sha256:${string}` },
          body: { approvalId: r.id, stepId: r.stepId, dryRun: r.dryRun, ...(scoped ? {} : { scope: r.takeId }), ...(r.scheduleId ? { scheduleId: r.scheduleId } : {}), ...body },
        }),
      );
    } catch (err) {
      logger.warn("approval envelope not published", { type, approvalId: r.id, error: err instanceof Error ? err.message : String(err) });
    }
  }

  /** Submits the ScheduleCreate of a stored live approval (retry safe: an identical schedule is found, not duplicated). */
  async function ensureSchedule(r: ApprovalRecord): Promise<ApprovalRecord> {
    const created = await getSubmitter().create(specOf(r, operator().adminKey));
    const updated = await store.setSchedule(r.id, { scheduleId: created.scheduleId, scheduleTxId: created.transactionId });
    if (!updated) throw new ApprovalStateError(`approval ${r.id} was resolved while its schedule was being created`);
    return updated;
  }

  async function resolveWith(r: ApprovalRecord, status: "executed" | "expired" | "deleted" | "rejected", patch: { reason?: string; executedTimestamp?: string }): Promise<ApprovalRecord> {
    const resolved = await store.resolve(r.id, status, { ...patch, at: nowIso() });
    if (!resolved) return (await store.get(r.id)) ?? r;
    await publish("APPROVAL_RESOLVED", resolved, {
      status,
      ...(patch.reason ? { reason: patch.reason } : {}),
      ...(patch.executedTimestamp ? { executedTimestamp: patch.executedTimestamp } : {}),
    });
    return resolved;
  }

  async function request(input: ApprovalRequestInput): Promise<ApprovalTicket> {
    const dryRun = input.dryRun || !env.LIVE_TX;
    const op = operator();
    const owner = input.owner ?? (await deps.ownerOf?.(input.takeId));
    if (!owner) throw new ApprovalUnavailableError(`no owner account for take ${input.takeId}: bind a HashPack account first`);
    const now = clock.now();
    const expirySec = clampExpirySec(env.APPROVAL_EXPIRY_SEC);
    const expiresAtMs = now + expirySec * 1000;
    const memo = scheduleMemo(input.takeId, input.stepId);
    const spec: ScheduleSpec = { action: input.action, owner, operator: op.accountId, adminKey: op.adminKey, memo, expiresAtMs };
    const frozen = freezeScheduleCreate(spec, now);
    const payload: ApprovalPayload = {
      action: input.action,
      owner,
      operator: op.accountId,
      memo,
      source: input.source ?? "step",
      ...(input.decisionId ? { decisionId: input.decisionId } : {}),
      ...(input.decision ? { decision: input.decision } : {}),
      stage: input.stage,
      reasons: input.reasons.map((r) => ({ rule: r.rule, message: r.message, severity: r.severity })),
      ...(input.venue ? { venue: input.venue } : {}),
      ...(input.stepAction ? { stepAction: input.stepAction } : {}),
      ...(input.usdValue !== undefined ? { usdValue: input.usdValue } : {}),
      ...(input.assets ? { assets: [...input.assets] } : {}),
      ...(input.amounts ? { amounts: input.amounts } : {}),
      ...(input.plan ? { plan: input.plan } : {}),
      ...(input.ownerAction ? { ownerAction: input.ownerAction } : {}),
      scheduleCreateHash: frozen.hash,
      expirySec,
    };
    const attempt = await store.countForKey(input.idempotencyKey);
    const { record, created } = await store.insert({
      id: approvalId(input.idempotencyKey, attempt),
      takeId: input.takeId,
      stepId: input.stepId,
      idempotencyKey: input.idempotencyKey,
      innerTxHash: innerTxHash(input.action, owner),
      dryRun,
      payload,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
    });

    if (!created) {
      // A dry-run record does not stand in for a live request: replace it.
      if (record.status === "pending" && record.dryRun && !dryRun) {
        await store.resolve(record.id, "deleted", { reason: "superseded by a live request", at: nowIso() });
        return request(input);
      }
      if (record.status === "pending" && !record.dryRun && !record.scheduleId) return ticketOf(await ensureSchedule(record), false);
      return ticketOf(record, false);
    }

    let stored = record;
    if (!dryRun) stored = await ensureSchedule(record);
    await publish("APPROVAL_REQUESTED", stored, {
      owner,
      operator: op.accountId,
      expiresAt: stored.expiresAt,
      memo,
      stage: input.stage,
      reasons: payload.reasons.map((r) => `${r.rule}: ${r.message}`),
      ...(input.usdValue !== undefined ? { usdValue: input.usdValue } : {}),
      ...(input.venue ? { venue: input.venue } : {}),
      ...(input.stepAction ? { action: input.stepAction } : {}),
      scheduleCreateHash: frozen.hash,
    });
    return ticketOf(stored, true);
  }

  async function refresh(id: string): Promise<ApprovalRecord> {
    const rec = await store.get(id);
    if (!rec) throw new ApprovalNotFoundError(id);
    if (isResolved(rec.status)) return rec;
    if (!rec.dryRun && rec.scheduleId) {
      const s = await schedules.get(rec.scheduleId);
      // Executed wins over expired: a signature that landed in the last second counts.
      if (s?.executed_timestamp) return resolveWith(rec, "executed", { executedTimestamp: s.executed_timestamp, reason: "schedule executed" });
      if (s?.deleted) return resolveWith(rec, "deleted", { reason: "schedule deleted on chain" });
    }
    if (clock.now() >= Date.parse(rec.expiresAt)) return resolveWith(rec, "expired", { reason: "not signed before expiry" });
    return rec;
  }

  async function bytes(id: string, options: { preview?: boolean } = {}): Promise<SignBytes> {
    const rec = await refresh(id);
    if (rec.status !== "pending") throw new ApprovalStateError(`approval ${id} is ${rec.status}; there is nothing left to sign`);
    const preview = !rec.scheduleId;
    if (preview && !options.preview) {
      throw new ApprovalStateError(`approval ${id} was recorded in dry-run mode: no schedule exists on the network yet (LIVE_TX=1 creates it)`);
    }
    const scheduleId = rec.scheduleId ?? PLACEHOLDER_SCHEDULE;
    const frozen = freezeScheduleSign(scheduleId, rec.payload.owner, clock.now());
    return {
      approvalId: rec.id,
      scheduleId,
      signer: rec.payload.owner,
      transactionId: frozen.transactionId,
      validStart: frozen.validStart,
      bytes: toBase64(frozen.bytes),
      hash: frozen.hash,
      expiresAt: rec.expiresAt,
      preview,
      note: preview
        ? "PREVIEW: dry-run approval, placeholder schedule id. Do not sign."
        : "Frozen ScheduleSignTransaction for the owner account. Sign it in HashPack within about 3 minutes of validStart; the schedule executes on the signature.",
    };
  }

  async function reject(id: string, options: { dryRun?: boolean } = {}): Promise<RejectResult> {
    const rec = await refresh(id);
    if (rec.status !== "pending") throw new ApprovalStateError(`approval ${id} is ${rec.status}`);
    if (!rec.scheduleId) {
      // Never reached the network: nothing to delete.
      const record = await resolveWith(rec, "rejected", { reason: "rejected by the owner" });
      return { record, submitted: false, dryRun: true };
    }
    const op = operator();
    const del = freezeScheduleDelete(rec.scheduleId, op.accountId, clock.now());
    const detail = { bytes: toBase64(del.bytes), hash: del.hash };
    if (!env.LIVE_TX || options.dryRun) {
      // The schedule is live on the network: without a send it stays signable, so the approval stays pending.
      return { record: rec, submitted: false, dryRun: true, delete: detail };
    }
    try {
      await getSubmitter().delete(rec.scheduleId);
    } catch (err) {
      const after = await refresh(id);
      if (after.status !== "pending") throw new ApprovalStateError(`approval ${id} is ${after.status}: the schedule could not be deleted`);
      throw err;
    }
    const record = await resolveWith(rec, "rejected", { reason: "rejected by the owner (ScheduleDelete)" });
    return { record, submitted: true, dryRun: false, delete: detail };
  }

  async function sync(): Promise<SyncSummary> {
    const out: SyncSummary = { checked: 0, executed: 0, expired: 0, deleted: 0, resumed: 0, errors: 0 };
    for (const rec of await store.list({ status: "pending", limit: 500 })) {
      out.checked += 1;
      try {
        const after = await refresh(rec.id);
        if (after.status === "executed") out.executed += 1;
        else if (after.status === "expired") out.expired += 1;
        else if (after.status === "deleted") out.deleted += 1;
      } catch (err) {
        out.errors += 1;
        logger.warn("approval refresh failed", { approvalId: rec.id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    if (resume) {
      for (const rec of await store.list({ unresumed: true, limit: 500 })) {
        try {
          await resume(rec);
          await store.markResumed(rec.id, nowIso());
          out.resumed += 1;
        } catch (err) {
          out.errors += 1;
          logger.warn("saga resume failed; will retry", { approvalId: rec.id, error: err instanceof Error ? err.message : String(err) });
        }
      }
    }
    return out;
  }

  return {
    request,
    get: (id) => store.get(id),
    list: (filter) => store.list(filter),
    view(r) {
      const info = networkInfo(network);
      const p = r.payload;
      return {
        id: r.id,
        takeId: r.takeId,
        stepId: r.stepId,
        status: r.status,
        dryRun: r.dryRun,
        ...(r.scheduleId ? { scheduleId: r.scheduleId, hashscanUrl: `${info.hashscanBase}/schedule/${r.scheduleId}` } : {}),
        owner: p.owner,
        operator: p.operator,
        memo: p.memo,
        innerTxHash: r.innerTxHash,
        scheduleCreateHash: p.scheduleCreateHash,
        createdAt: r.createdAt,
        expiresAt: r.expiresAt,
        ...(r.resolvedAt ? { resolvedAt: r.resolvedAt } : {}),
        ...(r.resolvedReason ? { resolvedReason: r.resolvedReason } : {}),
        ...(r.executedTimestamp ? { executedTimestamp: r.executedTimestamp } : {}),
        source: p.source,
        stage: p.stage,
        reasons: p.reasons,
        ...(p.venue ? { venue: p.venue } : {}),
        ...(p.stepAction ? { stepAction: p.stepAction } : {}),
        ...(p.usdValue !== undefined ? { usdValue: p.usdValue } : {}),
        ...(p.assets ? { assets: p.assets } : {}),
        ...(p.amounts ? { amounts: p.amounts } : {}),
        ...(p.ownerAction ? { ownerAction: p.ownerAction } : {}),
        ...(p.signatures ? { signatures: p.signatures } : {}),
        inner: describeInner(p),
      };
    },
    refresh,
    bytes,
    reject,
    sync,
    setResumer(fn) {
      resume = fn;
    },
    forExecutor() {
      return {
        request,
        ownerOf: async (takeId) => deps.ownerOf?.(takeId),
        async refresh(id) {
          return ticketOf(await refresh(id), false);
        },
      };
    },
  };
}
