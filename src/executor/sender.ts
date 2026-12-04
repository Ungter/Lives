// Live transport: builds and sends Hedera transactions with @hiero-ledger/sdk. Nothing here runs unless the executor is live
// (LIVE_TX=1 and dryRun false). The builders are pure (they construct unsent transactions) and unit-tested.
import {
  AccountId,
  BatchTransaction,
  ContractExecuteTransaction,
  ContractId,
  Hbar,
  PrecheckStatusError,
  ReceiptStatusError,
  TokenAssociateTransaction,
  TopicMessageSubmitTransaction,
  TransactionId,
  TransferTransaction,
  type Client,
  type PrivateKey,
  type Transaction,
} from "@hiero-ledger/sdk";
import { requireOperator, type Env } from "../config/env.js";
import { createHederaClient, type OperatorContext } from "../lib/hedera.js";
import { evmAddressToHederaId, hederaIdToEvmAddress, isLongZeroAddress } from "../lib/rpc.js";
import type { MirrorClient } from "../lib/mirror.js";
import type { Network, TxRequest } from "../shared/schemas.js";
import type { BalanceChange, NativeAction, SendResult, TxSender } from "./types.js";

/** A send whose outcome is unknown (timeout, connection loss): the step stays "submitted" and is reconciled, never re-sent. */
export class SendUncertainError extends Error {
  constructor(
    message: string,
    readonly txId: string,
  ) {
    super(message);
    this.name = "SendUncertainError";
  }
}

function bytesOf(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex.replace(/^0x/i, ""), "hex"));
}

/** ContractExecuteTransaction for a TxRequest. `value` is tinybars; the SDK payable amount is an Hbar. */
export function buildEvmTransaction(tx: TxRequest, gas: number): ContractExecuteTransaction {
  const contractId = isLongZeroAddress(tx.target)
    ? ContractId.fromString(evmAddressToHederaId(tx.target))
    : ContractId.fromEvmAddress(0, 0, tx.target);
  const built = new ContractExecuteTransaction().setContractId(contractId).setGas(gas).setFunctionParameters(bytesOf(tx.calldata));
  if (BigInt(tx.value) > 0n) built.setPayableAmount(Hbar.fromTinybars(tx.value));
  return built;
}

export function buildNativeTransaction(action: NativeAction, payer: string): Transaction {
  switch (action.kind) {
    case "associate":
      return new TokenAssociateTransaction().setAccountId(action.accountId).setTokenIds(action.tokenIds);
    case "transferHbar":
      return new TransferTransaction()
        .addHbarTransfer(payer, Hbar.fromTinybars(`-${action.tinybars}`))
        .addHbarTransfer(action.to, Hbar.fromTinybars(action.tinybars));
    case "transferToken":
      return new TransferTransaction()
        .addTokenTransfer(action.tokenId, payer, -BigInt(action.amount))
        .addTokenTransfer(action.tokenId, action.to, BigInt(action.amount));
    case "submitMessage":
      return new TopicMessageSubmitTransaction().setTopicId(action.topicId).setMessage(action.message);
  }
}

interface RecordLike {
  transactionId: { toString(): string };
  transactionFee: { toTinybars(): { toString(): string } };
  transfers: { accountId: { toString(): string }; amount: { toTinybars(): { toString(): string } } }[];
  tokenTransfersList: { tokenId: { toString(): string }; accountId: { toString(): string }; amount: { toString(): string } }[];
}

export function changesFromRecord(record: RecordLike): BalanceChange[] {
  return [
    ...record.transfers.map((t) => ({ account: t.accountId.toString(), asset: "HBAR", amount: t.amount.toTinybars().toString() })),
    ...record.tokenTransfersList.map((t) => ({ account: t.accountId.toString(), asset: t.tokenId.toString(), amount: t.amount.toString() })),
  ];
}

export function resultFromRecord(record: RecordLike, status: string): SendResult {
  return {
    txId: record.transactionId.toString(),
    success: status === "SUCCESS",
    status,
    balanceChanges: changesFromRecord(record),
    feeTinybar: record.transactionFee.toTinybars().toString(),
  };
}

interface MirrorRecord {
  result?: string;
  charged_tx_fee?: number;
  transfers?: { account: string; amount: number }[];
  token_transfers?: { token_id: string; account: string; amount: number }[];
}

export function createSdkSender(env: Env, network: Network, mirror: MirrorClient): TxSender {
  let operator: OperatorContext | undefined;
  const ctx = (): OperatorContext => (operator ??= createHederaClient(env, network));
  const accountId = requireOperator(env, network).accountId;

  async function execute(tx: Transaction, transactionId: string): Promise<SendResult> {
    const { client, privateKey } = ctx();
    tx.setTransactionId(TransactionId.fromString(transactionId));
    tx.freezeWith(client);
    await tx.sign(privateKey);
    return finish(tx, transactionId, client);
  }

  async function finish(tx: Transaction, transactionId: string, client: Client): Promise<SendResult> {
    try {
      const response = await tx.execute(client);
      const record = await response.getRecord(client);
      return resultFromRecord(record as unknown as RecordLike, record.receipt.status.toString());
    } catch (err) {
      if (err instanceof ReceiptStatusError) {
        return { txId: transactionId, success: false, status: err.status.toString(), balanceChanges: [] };
      }
      if (err instanceof PrecheckStatusError) {
        return { txId: transactionId, success: false, status: err.status.toString(), balanceChanges: [] };
      }
      throw new SendUncertainError(err instanceof Error ? err.message : String(err), transactionId);
    }
  }

  return {
    accountId,
    newTransactionId: () => TransactionId.generate(AccountId.fromString(accountId)).toString(),
    sendEvm: (tx, o) => execute(buildEvmTransaction(tx, o.gas), o.transactionId),
    sendNative: (action, o) => execute(buildNativeTransaction(action, accountId), o.transactionId),
    async sendNativeBatch(actions, o) {
      const { client, privateKey } = ctx();
      const batchKey = privateKey.publicKey;
      const inner: Transaction[] = [];
      for (const action of actions) {
        const t = buildNativeTransaction(action, accountId);
        t.setTransactionId(TransactionId.generate(AccountId.fromString(accountId)));
        t.setBatchKey(batchKey);
        t.freezeWith(client);
        await t.sign(privateKey as PrivateKey);
        inner.push(t);
      }
      return execute(new BatchTransaction().setInnerTransactions(inner), o.transactionId);
    },
    async lookup(transactionId) {
      const records = (await mirror.getTransaction(transactionId)) as unknown as MirrorRecord[];
      const parent = records[0];
      if (!parent) return undefined;
      const changes: BalanceChange[] = [
        ...(parent.transfers ?? []).map((t) => ({ account: t.account, asset: "HBAR", amount: String(t.amount) })),
        ...(parent.token_transfers ?? []).map((t) => ({ account: t.account, asset: t.token_id, amount: String(t.amount) })),
      ];
      const status = parent.result ?? "UNKNOWN";
      return {
        txId: transactionId,
        success: status === "SUCCESS",
        status,
        balanceChanges: changes,
        feeTinybar: parent.charged_tx_fee !== undefined ? String(parent.charged_tx_fee) : undefined,
      };
    },
  };
}

/** Long-zero EVM address of a Hedera account ID (used as the simulation `from`). */
export function evmAddressOfAccount(accountId: string): string {
  return hederaIdToEvmAddress(accountId);
}
