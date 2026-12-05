// Builders for the Hedera transactions behind an approval (N7). Everything here is offline and pure: it constructs and freezes
// transactions (and hashes the bytes) without a client, so dry runs and tests never touch the network. Only the SDK submitter at
// the bottom talks to Hedera, and the service calls it only when LIVE_TX=1 and the run is not a dry run.
//
// Who is who in the schedule:
//   ScheduleCreate payer (transaction id) = the OPERATOR: the agent pays for creating the schedule and holds the admin key,
//                                          so it can ScheduleDelete (reject / clean up).
//   scheduled transaction payer           = the OWNER (`payerAccountId`): the inner ContractExecute / transfer acts from the owner
//                                          account, so it cannot execute before the owner signs with ScheduleSign (HashPack).
import {
  AccountId,
  ContractExecuteTransaction,
  ContractId,
  PublicKey,
  ReceiptStatusError,
  ScheduleCreateTransaction,
  ScheduleDeleteTransaction,
  ScheduleId,
  ScheduleSignTransaction,
  Status,
  Timestamp,
  TokenAssociateTransaction,
  TopicMessageSubmitTransaction,
  Transaction,
  TransactionId,
  TransferTransaction,
  type PrivateKey,
} from "@hiero-ledger/sdk";
import type { Env } from "../config/env.js";
import { createHederaClient } from "../lib/hedera.js";
import { hashBytes } from "../lib/hash.js";
import { buildEvmTransaction, buildNativeTransaction } from "../executor/sender.js";
import type { Network } from "../shared/schemas.js";
import type { ScheduledAction } from "./types.js";

/** Node used when a transaction is frozen without a client. Wallets re-freeze with their own node list. */
export const DEFAULT_NODE = "0.0.3";
/** HIP-423: a schedule may expire at most 62 days ahead (`scheduling.maxExpirationFutureSeconds`). */
export const MAX_SCHEDULE_EXPIRY_SEC = 62 * 24 * 3600;
/** Hedera memos are at most 100 bytes. */
const MEMO_BYTES = 100;
/** Validity window of the transactions handed to a wallet (the network maximum). */
const SIGN_VALID_SEC = 180;

const node = (id: string): AccountId[] => [AccountId.fromString(id)];
const at = (ms: number): Timestamp => Timestamp.fromDate(new Date(ms));

export const toBase64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");

/** `lt:<takeId prefix>:<stepId>` cut to 100 bytes. The full ids are in the approval row; the memo is for people reading HashScan. */
export function scheduleMemo(takeId: string, stepId: string): string {
  const head = `lt:${takeId.slice(0, 18)}:`;
  let memo = `${head}${stepId}`;
  while (Buffer.byteLength(memo, "utf8") > MEMO_BYTES) memo = memo.slice(0, -1);
  return memo;
}

export function clampExpirySec(sec: number): number {
  return Math.max(1, Math.min(Math.floor(sec), MAX_SCHEDULE_EXPIRY_SEC));
}

/** The inner transaction, unfrozen: ContractExecuteTransaction for an EVM step, the native transaction otherwise, from `owner`. */
export function innerTransaction(action: ScheduledAction, owner: string): Transaction {
  return action.kind === "evm" ? buildEvmTransaction(action.tx, action.gas) : buildNativeTransaction(action.action, owner);
}

/** Hash of the inner transaction bytes (frozen with the owner as payer and a fixed validStart, so it depends on the action only). */
export function innerTxHash(action: ScheduledAction, owner: string): `sha256:${string}` {
  const tx = innerTransaction(action, owner)
    .setTransactionId(TransactionId.withValidStart(AccountId.fromString(owner), at(0)))
    .setNodeAccountIds(node(DEFAULT_NODE))
    .freeze();
  return hashBytes(tx.toBytes());
}

export interface ScheduleSpec {
  action: ScheduledAction;
  owner: string;
  operator: string;
  /** Operator public key: the schedule's admin key, so the operator can delete it. */
  adminKey: PublicKey;
  memo: string;
  expiresAtMs: number;
}

/** The unfrozen ScheduleCreateTransaction. waitForExpiry is false: it executes as soon as the owner's signature arrives. */
export function buildScheduleCreate(spec: ScheduleSpec): ScheduleCreateTransaction {
  return new ScheduleCreateTransaction()
    .setScheduledTransaction(innerTransaction(spec.action, spec.owner))
    .setPayerAccountId(AccountId.fromString(spec.owner))
    .setAdminKey(spec.adminKey)
    .setScheduleMemo(spec.memo)
    .setExpirationTime(at(spec.expiresAtMs))
    .setWaitForExpiry(false);
}

/** ScheduleCreate frozen offline (transaction id from the operator at `nowMs`): the bytes a dry run would have submitted. */
export function freezeScheduleCreate(spec: ScheduleSpec, nowMs: number): { tx: ScheduleCreateTransaction; bytes: Uint8Array; hash: `sha256:${string}` } {
  const tx = buildScheduleCreate(spec)
    .setTransactionId(TransactionId.withValidStart(AccountId.fromString(spec.operator), at(nowMs)))
    .setNodeAccountIds(node(DEFAULT_NODE))
    .freeze();
  const bytes = tx.toBytes();
  return { tx, bytes, hash: hashBytes(bytes) };
}

export interface FrozenSign {
  tx: ScheduleSignTransaction;
  bytes: Uint8Array;
  hash: `sha256:${string}`;
  transactionId: string;
  validStart: string;
}

/** ScheduleSign for the owner, frozen: the bytes a wallet signs (HAK RETURN_BYTES / HashPack signTransaction). */
export function freezeScheduleSign(scheduleId: string, owner: string, nowMs: number, nodeId: string = DEFAULT_NODE): FrozenSign {
  const transactionId = TransactionId.withValidStart(AccountId.fromString(owner), at(nowMs));
  const tx = new ScheduleSignTransaction()
    .setScheduleId(ScheduleId.fromString(scheduleId))
    .setTransactionId(transactionId)
    .setTransactionValidDuration(SIGN_VALID_SEC)
    .setNodeAccountIds(node(nodeId))
    .freeze();
  const bytes = tx.toBytes();
  return { tx, bytes, hash: hashBytes(bytes), transactionId: transactionId.toString(), validStart: at(nowMs).toString() };
}

/** ScheduleDelete signed by the admin key (the operator), frozen. */
export function freezeScheduleDelete(scheduleId: string, operator: string, nowMs: number, nodeId: string = DEFAULT_NODE) {
  const tx = new ScheduleDeleteTransaction()
    .setScheduleId(ScheduleId.fromString(scheduleId))
    .setTransactionId(TransactionId.withValidStart(AccountId.fromString(operator), at(nowMs)))
    .setNodeAccountIds(node(nodeId))
    .freeze();
  const bytes = tx.toBytes();
  return { tx, bytes, hash: hashBytes(bytes) };
}

/** Signs a frozen ScheduleSign with a local key (the dev CLI's stand-in for HashPack). */
export async function signLocally(frozen: FrozenSign, key: PrivateKey): Promise<{ bytes: Uint8Array; hash: `sha256:${string}`; signatures: number }> {
  await frozen.tx.sign(key);
  const bytes = frozen.tx.toBytes();
  return { bytes, hash: hashBytes(bytes), signatures: frozen.tx.getSignatures().size };
}

/** Signs frozen ScheduleSign bytes (as returned to a wallet) with a local key. Returns the signed transaction, ready to submit. */
export async function signBytes(bytes: Uint8Array, key: PrivateKey): Promise<{ tx: ScheduleSignTransaction; bytes: Uint8Array; hash: `sha256:${string}`; signatures: number }> {
  const tx = Transaction.fromBytes(bytes);
  if (!(tx instanceof ScheduleSignTransaction)) throw new Error(`expected ScheduleSignTransaction, got ${tx.constructor.name}`);
  await tx.sign(key);
  const signed = tx.toBytes();
  return { tx, bytes: signed, hash: hashBytes(signed), signatures: tx.getSignatures().size };
}

export interface DecodedSchedule {
  type: string;
  transactionId?: string;
  /** Account the scheduled transaction acts from (the owner). */
  payerAccountId?: string;
  memo?: string;
  adminKey?: string;
  inner: { type: string; contractId?: string; gas?: string; functionParameters?: string; payableAmountTinybar?: string };
}

/** Readable transaction type (the SDK's bundled class names are minified, so `constructor.name` cannot be used). */
function typeName(tx: Transaction | null | undefined): string {
  if (!tx) return "none";
  if (tx instanceof ScheduleCreateTransaction) return "ScheduleCreateTransaction";
  if (tx instanceof ContractExecuteTransaction) return "ContractExecuteTransaction";
  if (tx instanceof TransferTransaction) return "TransferTransaction";
  if (tx instanceof TokenAssociateTransaction) return "TokenAssociateTransaction";
  if (tx instanceof TopicMessageSubmitTransaction) return "TopicMessageSubmitTransaction";
  return "UnknownTransaction";
}

/** Reads ScheduleCreate bytes back into plain fields. (The SDK does not restore expirationTime / waitForExpiry on decode: tests read the protobuf.) */
export function decodeScheduleCreate(bytes: Uint8Array): DecodedSchedule {
  const tx = Transaction.fromBytes(bytes);
  if (!(tx instanceof ScheduleCreateTransaction)) throw new Error(`expected ScheduleCreateTransaction, got ${tx.constructor.name}`);
  // The SDK getters throw on frozen transactions, so the private fields are read.
  const f = tx as unknown as {
    _payerAccountId?: AccountId | null;
    _scheduleMemo?: string | null;
    _adminKey?: { toString(): string } | null;
    _scheduledTransaction?: (Transaction & { _contractId?: ContractId | null; _gas?: { toString(): string } | null; _functionParameters?: Uint8Array | null; _payableAmount?: { toTinybars(): { toString(): string } } | null }) | null;
  };
  const inner = f._scheduledTransaction;
  return {
    type: typeName(tx),
    ...(tx.transactionId ? { transactionId: tx.transactionId.toString() } : {}),
    ...(f._payerAccountId ? { payerAccountId: f._payerAccountId.toString() } : {}),
    ...(f._scheduleMemo ? { memo: f._scheduleMemo } : {}),
    ...(f._adminKey ? { adminKey: f._adminKey.toString() } : {}),
    inner: {
      type: typeName(inner),
      ...(inner?._contractId ? { contractId: inner._contractId.toString() } : {}),
      ...(inner?._gas ? { gas: inner._gas.toString() } : {}),
      ...(inner?._functionParameters ? { functionParameters: Buffer.from(inner._functionParameters).toString("hex") } : {}),
      ...(inner?._payableAmount ? { payableAmountTinybar: inner._payableAmount.toTinybars().toString() } : {}),
    },
  };
}

export const adminKeyOf = (privateKey: PrivateKey): PublicKey => privateKey.publicKey;
export const publicKeyFromString = (key: string): PublicKey => PublicKey.fromString(key);

// --- live submission --------------------------------------------------------------------------------------------------------

export interface CreatedSchedule {
  scheduleId: string;
  /** ScheduleCreate transaction id. */
  transactionId: string;
  scheduledTransactionId?: string;
}

/** The only code that sends: used when LIVE_TX=1 and the approval is not a dry run. */
export interface ScheduleSubmitter {
  create(spec: ScheduleSpec): Promise<CreatedSchedule>;
  delete(scheduleId: string): Promise<{ transactionId: string }>;
}

export function createSdkScheduleSubmitter(env: Env, network: Network): ScheduleSubmitter {
  let ctx: ReturnType<typeof createHederaClient> | undefined;
  const get = () => (ctx ??= createHederaClient(env, network));
  return {
    async create(spec) {
      const { client } = get();
      const tx = buildScheduleCreate(spec).freezeWith(client);
      const response = await tx.execute(client);
      try {
        const receipt = await response.getReceipt(client);
        if (!receipt.scheduleId) throw new Error("ScheduleCreate receipt has no scheduleId");
        return {
          scheduleId: receipt.scheduleId.toString(),
          transactionId: response.transactionId.toString(),
          ...(receipt.scheduledTransactionId ? { scheduledTransactionId: receipt.scheduledTransactionId.toString() } : {}),
        };
      } catch (err) {
        // The same spec (same body, memo, admin key, payer, expiry) submitted twice names the schedule that already exists: a retry
        // after a crash between submit and bookkeeping finds its schedule instead of creating a second one.
        if (err instanceof ReceiptStatusError && err.status === Status.IdenticalScheduleAlreadyCreated && err.transactionReceipt.scheduleId) {
          return { scheduleId: err.transactionReceipt.scheduleId.toString(), transactionId: response.transactionId.toString() };
        }
        throw err;
      }
    },
    async delete(scheduleId) {
      const { client } = get();
      const tx = new ScheduleDeleteTransaction().setScheduleId(ScheduleId.fromString(scheduleId)).freezeWith(client);
      const response = await tx.execute(client);
      await response.getReceipt(client);
      return { transactionId: response.transactionId.toString() };
    },
  };
}
