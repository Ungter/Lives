// The threshold-key Hedera account that owns a TakeVault (N8). Builds and freezes the AccountCreate offline (dry-run by default); only
// `createSdkAccountSubmitter` sends, and the CLI calls it only with LIVE_TX=1 and no --dry.
import { AccountCreateTransaction, AccountId, Hbar, Timestamp, TransactionId, type PrivateKey } from "@hiero-ledger/sdk";
import { createHederaClient } from "../lib/hedera.js";
import { hashBytes } from "../lib/hash.js";
import { hederaIdToEvmAddress } from "../lib/rpc.js";
import type { Env } from "../config/env.js";
import type { Network } from "../shared/schemas.js";
import { DEFAULT_NODE } from "../approvals/schedule.js";
import { ThresholdKeyError, buildThresholdKey, type ThresholdKey } from "./keys.js";

/** HIP-904: -1 is unlimited automatic token associations (the vault's owner receives tokens without a per-token association). */
export const UNLIMITED_ASSOCIATIONS = -1;
export const MAX_ASSOCIATIONS = 5000;
const MEMO_BYTES = 100;

export interface CreateAccountSpec {
  threshold: number;
  keys: readonly string[];
  /** HBAR the new account starts with (pays for its own ScheduleSign fees). Default 1. */
  initialHbar?: number;
  /** Automatic token associations: -1 unlimited (default) up to 5000. */
  maxAutoAssociations?: number;
  memo?: string;
}

export interface BuiltAccount {
  tx: AccountCreateTransaction;
  key: ThresholdKey;
  initialHbar: number;
  maxAutoAssociations: number;
  memo: string;
}

export function buildCreateAccount(spec: CreateAccountSpec): BuiltAccount {
  const key = buildThresholdKey(spec.threshold, spec.keys);
  const initialHbar = spec.initialHbar ?? 1;
  if (!(initialHbar >= 0)) throw new ThresholdKeyError(`initial balance must be >= 0 HBAR, got ${initialHbar}`);
  const maxAutoAssociations = spec.maxAutoAssociations ?? UNLIMITED_ASSOCIATIONS;
  if (!Number.isInteger(maxAutoAssociations) || maxAutoAssociations < UNLIMITED_ASSOCIATIONS || maxAutoAssociations > MAX_ASSOCIATIONS) {
    throw new ThresholdKeyError(`automatic associations must be -1 (unlimited) or 0..${MAX_ASSOCIATIONS}, got ${maxAutoAssociations}`);
  }
  let memo = spec.memo ?? `lt:vault-owner ${key.threshold}-of-${key.keys.length}`;
  while (Buffer.byteLength(memo, "utf8") > MEMO_BYTES) memo = memo.slice(0, -1);
  const tx = new AccountCreateTransaction()
    // No alias: the account's EVM address is its long-zero address, which is what msg.sender is for a scheduled ContractExecute.
    .setKeyWithoutAlias(key.keyList)
    .setInitialBalance(new Hbar(initialHbar))
    .setMaxAutomaticTokenAssociations(maxAutoAssociations)
    .setReceiverSignatureRequired(false)
    .setAccountMemo(memo);
  return { tx, key, initialHbar, maxAutoAssociations, memo };
}

export interface FrozenAccount {
  built: BuiltAccount;
  bytes: Uint8Array;
  hash: `sha256:${string}`;
  transactionId: string;
}

/** AccountCreate frozen offline for `payer` (the operator) at `nowMs`: the bytes a dry run would have submitted. */
export function freezeCreateAccount(spec: CreateAccountSpec, payer: string, nowMs: number, nodeId: string = DEFAULT_NODE): FrozenAccount {
  const built = buildCreateAccount(spec);
  const transactionId = TransactionId.withValidStart(AccountId.fromString(payer), Timestamp.fromDate(new Date(nowMs)));
  built.tx.setTransactionId(transactionId).setNodeAccountIds([AccountId.fromString(nodeId)]).freeze();
  const bytes = built.tx.toBytes();
  return { built, bytes, hash: hashBytes(bytes), transactionId: transactionId.toString() };
}

/** The vault owner address of a threshold account: no alias, so the long-zero EVM address of its account number. */
export const ownerEvmAddress = (accountId: string): string => hederaIdToEvmAddress(accountId).toLowerCase();

export interface CreatedAccount {
  accountId: string;
  evmAddress: string;
  transactionId: string;
}

export interface AccountSubmitter {
  create(spec: CreateAccountSpec): Promise<CreatedAccount>;
}

/** The only code here that sends. The payer is the operator; the threshold keys never sign anything for creation. */
export function createSdkAccountSubmitter(env: Env, network: Network, signWith?: PrivateKey): AccountSubmitter {
  return {
    async create(spec) {
      const { client } = createHederaClient(env, network);
      try {
        const built = buildCreateAccount(spec);
        const frozen = built.tx.freezeWith(client);
        if (signWith) await frozen.sign(signWith);
        const response = await frozen.execute(client);
        const receipt = await response.getReceipt(client);
        if (!receipt.accountId) throw new Error("AccountCreate receipt has no accountId");
        const accountId = receipt.accountId.toString();
        return { accountId, evmAddress: ownerEvmAddress(accountId), transactionId: response.transactionId.toString() };
      } finally {
        client.close();
      }
    },
  };
}
