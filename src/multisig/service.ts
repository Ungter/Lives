// Threshold-key owner service (N8, treasury-agent flow). The agent PROPOSES an owner action (setLimits, setAdapter, approveRuleTemplate,
// withdraw, revokeOperator, pause, ...) as a scheduled ContractExecuteTransaction from the threshold account (N7's schedule builder and
// approvals rows); the key holders each send a ScheduleSign; the schedule executes once the key's threshold is met. Signature progress is
// read from the mirror node's schedule signatures and stored on the approval row.
//
// Dry-run first: every send goes through the approvals service, which only submits with LIVE_TX=1.
import { PublicKey } from "@hiero-ledger/sdk";
import type { Env } from "../config/env.js";
import { systemClock } from "../lib/clock.js";
import { sha256Hex } from "../lib/hash.js";
import { createLogger, type Logger } from "../lib/log.js";
import { getMirrorSchedule, type MirrorClient, type MirrorSchedule } from "../lib/mirror.js";
import { toEvmAddress } from "../lib/rpc.js";
import { diffProfile } from "../memory/profile.js";
import { compileProfileToPolicy } from "../policy/params.js";
import type { Clock } from "../shared/ports.js";
import type { Network, Profile } from "../shared/schemas.js";
import {
  clampExpirySec,
  decodeScheduleCreate,
  freezeScheduleCreate,
  freezeScheduleSign,
  innerTxHash,
  scheduleMemo,
  toBase64,
  type DecodedSchedule,
  type ScheduleSpec,
} from "../approvals/schedule.js";
import type { ApprovalService, ApprovalView, ScheduleReader } from "../approvals/service.js";
import type { ApprovalRecord, ApprovalStore, ApprovalTicket, ScheduledAction, SignatureProgress } from "../approvals/types.js";
import { describeOwnerAction, ownerActionTx, ownerScheduledAction, parseOwnerAction, VAULT_FUNCTION, type OwnerAction, type OwnerActionInput } from "./actions.js";
import { vaultAddressFor } from "../vault/client.js";
import { vaultLimitActions, type LimitToken } from "./limits.js";
import type { OwnerRecord, OwnerStore } from "./store.js";
import { isThresholdKey, keyNodeFromMirror, signatureStatus, type KeyNode, type SignatureStatus } from "./threshold.js";

export class MultisigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MultisigError";
  }
}

/** Approvals of vault owner actions use this scope as their take id (the Postgres store keeps it in `approvals.scope`, migration 036). */
export const vaultScope = (vault: string): string => `vault:${vault.toLowerCase()}`;

/** Admin key stand-in for offline previews when no operator key is configured (the ED25519 base point: a public constant, not a secret). */
const PREVIEW_ADMIN_KEY = "5866666666666666666666666666666666666666666666666666666666666666";
export const PREVIEW_OPERATOR = "0.0.2";

export interface MultisigServiceDeps {
  env: Env;
  network: Network;
  approvals: ApprovalService;
  /** The store behind `approvals` (signature progress is written to its rows). */
  approvalStore: Pick<ApprovalStore, "setSignatures">;
  owners: OwnerStore;
  mirror: Pick<MirrorClient, "getAccount"> & { baseUrl?: string };
  /** Mirror schedule lookup. Default: GET {mirror.baseUrl}/api/v1/schedules/{id}. */
  schedules?: ScheduleReader;
  /** The vault the owner actions target. Default: TAKE_VAULT_<NETWORK>. */
  vault?: string;
  clock?: Clock;
  logger?: Logger;
}

export type ScheduledProposal = {
  mode: "scheduled";
  approval: ApprovalView;
  ticket: ApprovalTicket;
  /** True when a LIVE schedule exists on the network (false: dry-run record, nothing was submitted). */
  submitted: boolean;
};

export type DirectProposal = {
  mode: "direct";
  owner: string;
  /** What the (single-key) owner's wallet sends. The agent cannot: it is not the owner. */
  tx: { target: string; calldata: string; value: string };
  gas: number;
  summary: string;
};

export type Proposal = ScheduledProposal | DirectProposal;

export type SignatureState = "dry_run" | "unknown" | "collecting" | "ready" | "executed" | "deleted" | "expired";

export interface ScheduleSignatureStatus {
  state: SignatureState;
  scheduleId?: string;
  approvalId?: string;
  owner?: string;
  action?: string;
  required?: number;
  total?: number;
  collected?: number;
  signed: string[];
  pending: string[];
  executedTimestamp?: string;
  expiresAt?: string;
}

export interface OwnerKind {
  kind: "threshold" | "single";
  required: number;
  total: number;
  node: KeyNode;
}

export interface ProfileLimitSync {
  changed: boolean;
  policyHash?: string;
  proposals: Proposal[];
  skipped: { id: string; reason: string }[];
  reason?: string;
}

export interface BuiltOwnerSchedule {
  scheduled: ScheduledAction;
  spec: ScheduleSpec;
  hash: `sha256:${string}`;
  innerHash: `sha256:${string}`;
  bytes: Uint8Array;
  decoded: DecodedSchedule;
  placeholderOperator: boolean;
}

/** Offline ScheduleCreate of an owner action (no database, no network): what a dry run shows. */
export function buildOwnerSchedule(input: {
  vault: string;
  owner: string;
  action: OwnerAction;
  nowMs: number;
  expirySec?: number;
  operator?: { accountId: string; adminKey: PublicKey };
}): BuiltOwnerSchedule {
  const scheduled = ownerScheduledAction(input.vault, input.action);
  const operator = input.operator ?? { accountId: PREVIEW_OPERATOR, adminKey: PublicKey.fromStringED25519(PREVIEW_ADMIN_KEY) };
  const step = stepIdOf(input.action);
  const spec: ScheduleSpec = {
    action: scheduled,
    owner: input.owner,
    operator: operator.accountId,
    adminKey: operator.adminKey,
    memo: scheduleMemo(vaultScope(input.vault), step),
    expiresAtMs: input.nowMs + clampExpirySec(input.expirySec ?? 86_400) * 1000,
  };
  const frozen = freezeScheduleCreate(spec, input.nowMs);
  return { scheduled, spec, hash: frozen.hash, innerHash: innerTxHash(scheduled, input.owner), bytes: frozen.bytes, decoded: decodeScheduleCreate(frozen.bytes), placeholderOperator: !input.operator };
}

/** Same action, same id; the first 12 hex of the hash of its calldata. */
export function stepIdOf(action: OwnerAction): string {
  return `${action.kind}:${sha256Hex(`${VAULT_FUNCTION[action.kind]}:${JSON.stringify(action)}`).slice(0, 12)}`;
}

const isApprovalId = (ref: string): boolean => ref.startsWith("apr_");

export function createMultisigService(deps: MultisigServiceDeps) {
  const { env, network, approvals, owners } = deps;
  const clock = deps.clock ?? systemClock;
  const logger = deps.logger ?? createLogger("multisig");
  const nowIso = (): string => new Date(clock.now()).toISOString();
  const schedules: ScheduleReader =
    deps.schedules ?? (deps.mirror.baseUrl ? { get: (id) => getMirrorSchedule(deps.mirror.baseUrl!, id) } : { get: async () => undefined });

  function vaultAddress(override?: string): string {
    const ref = override ?? deps.vault ?? vaultAddressFor(env, network);
    if (!ref) throw new MultisigError(`no TakeVault configured for ${network}: set TAKE_VAULT_${network.toUpperCase()} or pass a vault`);
    return toEvmAddress(ref);
  }

  async function ownerKind(accountId: string): Promise<OwnerKind> {
    const account = await deps.mirror.getAccount(accountId);
    const node = keyNodeFromMirror(account.key ?? undefined);
    return isThresholdKey(node)
      ? { kind: "threshold", required: node.threshold, total: node.children.length, node }
      : { kind: "single", required: 1, total: 1, node };
  }

  /** One approval per distinct action: a pending identical proposal is reused; an executed one does not block proposing it again. */
  async function idempotencyKey(scope: string, action: OwnerAction): Promise<string> {
    const base = `owner:${scope}:${stepIdOf(action)}`;
    const mine = (await approvals.list({ takeId: scope, limit: 500 })).filter((r) => r.idempotencyKey.startsWith(`${base}:`));
    const pending = mine.find((r) => r.status === "pending");
    return pending ? pending.idempotencyKey : `${base}:${mine.length}`;
  }

  /** Proposes `action` as a scheduled ContractExecute from the threshold account `owner`. Dry-run unless LIVE_TX=1 and `dryRun` is false. */
  async function propose(input: OwnerActionInput | OwnerAction, options: { owner: string; vault?: string; dryRun?: boolean }): Promise<ScheduledProposal> {
    const action = parseOwnerAction(input);
    const vault = vaultAddress(options.vault);
    const scope = vaultScope(vault);
    const summary = describeOwnerAction(action);
    const scheduled = ownerScheduledAction(vault, action);
    const ticket = await approvals.request({
      takeId: scope,
      stepId: stepIdOf(action),
      idempotencyKey: await idempotencyKey(scope, action),
      dryRun: options.dryRun ?? true,
      action: scheduled,
      stage: "preTool",
      reasons: [{ rule: "owner_action", message: `${summary}: only the vault owner may do this`, severity: "info" }],
      venue: "vault",
      stepAction: VAULT_FUNCTION[action.kind],
      source: "owner",
      owner: options.owner,
      ownerAction: { name: action.kind, summary, vault },
    });
    const record = await approvals.get(ticket.id);
    if (!record) throw new MultisigError(`approval ${ticket.id} vanished after it was created`);
    return { mode: "scheduled", approval: approvals.view(record), ticket, submitted: !ticket.dryRun };
  }

  /** The direct call a single-key owner's wallet would send. */
  function direct(action: OwnerAction, owner: string, vault?: string): DirectProposal {
    const { tx, gas } = ownerActionTx(vaultAddress(vault), action);
    return { mode: "direct", owner, tx, gas, summary: describeOwnerAction(action) };
  }

  /** Threshold owner: a scheduled owner transaction; single-key owner: the direct call for its wallet. */
  async function route(input: OwnerActionInput | OwnerAction, options: { owner: string; vault?: string; dryRun?: boolean }): Promise<Proposal> {
    const action = parseOwnerAction(input);
    const known = await owners.get(network, options.owner);
    const threshold = known ? known.threshold > 0 && known.keys.length > 1 : (await ownerKind(options.owner)).kind === "threshold";
    return threshold ? propose(action, options) : direct(action, options.owner, options.vault);
  }

  async function findApproval(ref: string): Promise<ApprovalRecord | undefined> {
    if (isApprovalId(ref)) return approvals.get(ref);
    return (await approvals.list({ limit: 500 })).find((r) => r.scheduleId === ref);
  }

  /** Signature collection status of a schedule or approval, read from the mirror node and stored on the approval row. */
  async function status(ref: string): Promise<ScheduleSignatureStatus> {
    let rec = await findApproval(ref);
    if (isApprovalId(ref) && !rec) throw new MultisigError(`approval ${ref} not found`);
    const scheduleId = rec?.scheduleId ?? (isApprovalId(ref) ? undefined : ref);
    const base = {
      ...(rec ? { approvalId: rec.id, owner: rec.payload.owner, expiresAt: rec.expiresAt } : {}),
      ...(rec?.payload.ownerAction ? { action: rec.payload.ownerAction.name } : {}),
    };
    if (!scheduleId) return { state: "dry_run", ...base, signed: [], pending: [] };
    const schedule: MirrorSchedule | undefined = await schedules.get(scheduleId);
    if (!schedule) return { state: "unknown", scheduleId, ...base, signed: [], pending: [] };

    const owner = rec?.payload.owner ?? schedule.payer_account_id;
    if (!owner) throw new MultisigError(`schedule ${scheduleId} has no payer account on the mirror node`);
    const kind = await ownerKind(owner);
    const sig: SignatureStatus = signatureStatus(kind.node, schedule.signatures ?? []);
    if (rec) {
      const progress: SignatureProgress = { required: sig.required, total: sig.total, collected: sig.collected, signed: sig.signed, updatedAt: nowIso() };
      rec = (await deps.approvalStore.setSignatures(rec.id, progress)) ?? rec;
      rec = await approvals.refresh(rec.id);
      if (rec.status === "executed" && rec.payload.ownerAction?.name === "acceptOwnership") {
        await owners.setStatus(network, owner, "owner", nowIso());
      }
    }
    const state: SignatureState = schedule.executed_timestamp
      ? "executed"
      : schedule.deleted || rec?.status === "deleted" || rec?.status === "rejected"
        ? "deleted"
        : rec?.status === "expired"
          ? "expired"
          : sig.satisfied
            ? "ready"
            : "collecting";
    return {
      state,
      scheduleId,
      ...(rec ? { approvalId: rec.id, expiresAt: rec.expiresAt } : {}),
      ...(rec?.payload.ownerAction ? { action: rec.payload.ownerAction.name } : {}),
      owner,
      required: sig.required,
      total: sig.total,
      collected: sig.collected,
      signed: sig.signed,
      pending: sig.pending,
      ...(schedule.executed_timestamp ? { executedTimestamp: schedule.executed_timestamp } : {}),
    };
  }

  /** Refreshes every pending owner-action approval that has a schedule. */
  async function sync(): Promise<{ checked: number; executed: number; ready: number; errors: number }> {
    const out = { checked: 0, executed: 0, ready: 0, errors: 0 };
    for (const rec of await approvals.list({ status: "pending", limit: 500 })) {
      if (rec.payload.source !== "owner" || !rec.scheduleId) continue;
      out.checked += 1;
      try {
        const s = await status(rec.id);
        if (s.state === "executed") out.executed += 1;
        if (s.state === "ready") out.ready += 1;
      } catch (err) {
        out.errors += 1;
        logger.warn("owner approval status failed", { approvalId: rec.id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return out;
  }

  /** ScheduleSign bytes for ONE key holder (`signer` pays the fee and signs with its own key). Refuses a signer whose key is not in the owner's list. */
  async function signBytesFor(approvalId: string, signer: string): Promise<{ approvalId: string; scheduleId: string; signer: string; transactionId: string; validStart: string; bytes: string; hash: string; expiresAt: string }> {
    const rec = await approvals.refresh(approvalId);
    if (rec.status !== "pending") throw new MultisigError(`approval ${approvalId} is ${rec.status}; there is nothing left to sign`);
    if (!rec.scheduleId) throw new MultisigError(`approval ${approvalId} was recorded in dry-run mode: no schedule exists on the network yet (LIVE_TX=1 creates it)`);
    const ownerNode = (await ownerKind(rec.payload.owner)).node;
    const signerKey = (await deps.mirror.getAccount(signer)).key;
    const signerNode = keyNodeFromMirror(signerKey ?? undefined);
    if (signerNode.kind !== "key") throw new MultisigError(`signer ${signer} must be a single-key account`);
    const allowed = leafRaws(ownerNode);
    if (!allowed.includes(signerNode.raw)) throw new MultisigError(`account ${signer}'s key is not one of the keys of owner ${rec.payload.owner}`);
    const frozen = freezeScheduleSign(rec.scheduleId, signer, clock.now());
    return { approvalId: rec.id, scheduleId: rec.scheduleId, signer, transactionId: frozen.transactionId, validStart: frozen.validStart, bytes: toBase64(frozen.bytes), hash: frozen.hash, expiresAt: rec.expiresAt };
  }

  /**
   * Hands the vault to a threshold account: (1) `transferOwnership(newOwner)` by the current owner, then (2) `acceptOwnership()` from the
   * threshold account through a schedule its key holders sign. `currentOwner` is the vault's present owner account.
   */
  async function planOwnershipTransfer(input: { newOwner: string; currentOwner?: string; vault?: string; dryRun?: boolean }): Promise<{ transfer: Proposal | { mode: "direct"; calldata: string; target: string; note: string }; accept: ScheduledProposal }> {
    const vault = vaultAddress(input.vault);
    const newEvm = toEvmAddress(input.newOwner);
    const transferAction: OwnerAction = { kind: "transferOwnership", newOwner: newEvm };
    const transfer: Proposal | { mode: "direct"; calldata: string; target: string; note: string } = input.currentOwner
      ? await route(transferAction, { owner: input.currentOwner, vault, ...(input.dryRun !== undefined ? { dryRun: input.dryRun } : {}) })
      : { mode: "direct", ...(({ target, calldata }) => ({ target, calldata }))(ownerActionTx(vault, transferAction).tx), note: "send from the current owner's wallet (the agent is not the owner)" };
    const accept = await propose({ kind: "acceptOwnership" }, { owner: input.newOwner, vault, ...(input.dryRun !== undefined ? { dryRun: input.dryRun } : {}) });
    return { transfer, accept };
  }

  /**
   * Profile hard-rule changes -> vault limits. When the profile's caps changed (or there is no previous profile), the compiled policy's
   * per-tx / per-day USD caps become `setLimits` owner actions: scheduled transactions for a threshold owner, direct calls otherwise.
   */
  async function syncProfileLimits(input: { profile: Profile; previous?: Profile; tokens: readonly LimitToken[]; owner: string; vault?: string; dryRun?: boolean }): Promise<ProfileLimitSync> {
    if (input.previous && !diffProfile(input.previous, input.profile).hard.includes("caps")) {
      return { changed: false, proposals: [], skipped: [], reason: "the caps did not change" };
    }
    const params = compileProfileToPolicy(input.profile, network);
    const plan = vaultLimitActions(params, input.tokens);
    const proposals: Proposal[] = [];
    for (const action of plan.actions) {
      proposals.push(await route(action, { owner: input.owner, ...(input.vault ? { vault: input.vault } : {}), ...(input.dryRun !== undefined ? { dryRun: input.dryRun } : {}) }));
    }
    return { changed: true, policyHash: params.hash, proposals, skipped: plan.skipped };
  }

  async function registerOwner(owner: Parameters<OwnerStore["upsert"]>[0]): Promise<OwnerRecord> {
    return owners.upsert(owner, nowIso());
  }

  return { vaultAddress, ownerKind, propose, direct, route, status, sync, signBytesFor, planOwnershipTransfer, syncProfileLimits, registerOwner, owners };
}

export type MultisigService = ReturnType<typeof createMultisigService>;

function leafRaws(node: KeyNode): string[] {
  return node.kind === "key" ? [node.raw] : node.children.flatMap(leafRaws);
}
