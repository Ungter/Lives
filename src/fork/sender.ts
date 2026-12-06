// TxSender over a local fork: sends as the operator through anvil impersonation (no key is used) and reports balance changes from the
// receipt's Transfer logs in Hedera terms, so executor and flash code read fork results like mirror-node records.
import { decodeEventLog, encodeFunctionData, erc20Abi, getAddress, toEventSelector, type Address, type Hex } from "viem";
import { evmAddressToHederaId, hederaIdToEvmAddress, isLongZeroAddress, toEvmAddress } from "../lib/rpc.js";
import type { BalanceChange, NativeAction, SendResult, TxSender } from "../executor/types.js";
import type { TxRequest } from "../shared/schemas.js";
import { toQuantity, type JsonRpc } from "./jsonrpc.js";

const TRANSFER_TOPIC = toEventSelector("Transfer(address,address,uint256)");

interface Receipt {
  status: string;
  transactionHash: string;
  gasUsed: string;
  contractAddress?: string | null;
  logs: { address: string; topics: string[]; data: string }[];
}

export interface ForkSenderOptions {
  rpc: JsonRpc;
  /** Payer account ID ("0.0.N"). */
  accountId: string;
  /** The account's EVM address on the fork (its alias when it has one). */
  address: Address;
  /** Other EVM address -> account ID pairs to name in balance changes (e.g. the borrower). */
  knownAccounts?: Readonly<Record<string, string>>;
}

export interface ForkSender extends TxSender {
  /** Fork transaction hash for a transaction ID this sender issued. */
  hashOf(transactionId: string): string | undefined;
}

/** HTS Transfer logs in a receipt as signed per-account changes. Token = HTS token ID, account = known ID, Hedera ID or EVM address. */
export function balanceChangesFromLogs(logs: Receipt["logs"], accountOf: (address: Address) => string): BalanceChange[] {
  const out: BalanceChange[] = [];
  for (const log of logs) {
    if (log.topics[0]?.toLowerCase() !== TRANSFER_TOPIC || !isLongZeroAddress(log.address)) continue;
    try {
      const { args } = decodeEventLog({ abi: erc20Abi, eventName: "Transfer", topics: log.topics as [Hex, ...Hex[]], data: log.data as Hex });
      const asset = evmAddressToHederaId(log.address);
      out.push({ account: accountOf(args.from), asset, amount: (-args.value).toString() });
      out.push({ account: accountOf(args.to), asset, amount: args.value.toString() });
    } catch {
      // not an ERC-20 Transfer (e.g. an NFT transfer with an indexed id)
    }
  }
  return out;
}

export function createForkSender(options: ForkSenderOptions): ForkSender {
  const { rpc, accountId } = options;
  const from = getAddress(options.address);
  const known = new Map<string, string>([[from.toLowerCase(), accountId]]);
  for (const [address, id] of Object.entries(options.knownAccounts ?? {})) known.set(address.toLowerCase(), id);
  const accountOf = (address: Address): string => known.get(address.toLowerCase()) ?? (isLongZeroAddress(address) ? evmAddressToHederaId(address) : getAddress(address));
  const results = new Map<string, SendResult>();
  const hashes = new Map<string, string>();
  let impersonated: Promise<unknown> | undefined;
  let counter = 0;

  async function send(transactionId: string, call: { to: Address; data?: Hex; value?: bigint; gas?: number }): Promise<SendResult> {
    impersonated ??= rpc.call("anvil_impersonateAccount", [from]);
    await impersonated;
    const hash = await rpc.call<string>("eth_sendTransaction", [
      {
        from,
        to: call.to,
        ...(call.data ? { data: call.data } : {}),
        // Tinybars: Hedera's EVM (and so the fork) counts msg.value in tinybars.
        ...(call.value ? { value: toQuantity(call.value) } : {}),
        gas: toQuantity(call.gas ?? 15_000_000),
      },
    ]);
    let receipt: Receipt | null = null;
    for (let i = 0; i < 100 && !receipt; i++) {
      receipt = await rpc.call<Receipt | null>("eth_getTransactionReceipt", [hash]);
      if (!receipt) await new Promise((r) => setTimeout(r, 50));
    }
    if (!receipt) throw new Error(`fork transaction ${hash} has no receipt`);
    const success = receipt.status === "0x1";
    const changes = success ? balanceChangesFromLogs(receipt.logs, accountOf) : [];
    if (success && call.value) {
      changes.push({ account: accountId, asset: "HBAR", amount: (-call.value).toString() }, { account: accountOf(call.to), asset: "HBAR", amount: call.value.toString() });
    }
    const result: SendResult = {
      txId: transactionId,
      success,
      status: success ? "SUCCESS" : "CONTRACT_REVERT_EXECUTED",
      balanceChanges: changes,
      feeTinybar: "0",
      receipt: { forkTxHash: hash, gasUsed: BigInt(receipt.gasUsed).toString() },
    };
    results.set(transactionId, result);
    hashes.set(transactionId, hash);
    return result;
  }

  return {
    accountId,
    newTransactionId() {
      const now = Date.now();
      return `${accountId}@${Math.floor(now / 1000)}.${String((now % 1000) * 1_000_000 + (counter++ % 1_000_000)).padStart(9, "0")}`;
    },
    sendEvm: (tx: TxRequest, o) => send(o.transactionId, { to: toEvmAddress(tx.target) as Address, data: tx.calldata as Hex, value: BigInt(tx.value), gas: o.gas }),
    async sendNative(action: NativeAction, o) {
      switch (action.kind) {
        case "associate":
          // The HTS emulation does not enforce associations; record success so callers proceed as on testnet with auto-association.
          return { txId: o.transactionId, success: true, status: "SUCCESS", balanceChanges: [] };
        case "transferHbar":
          // `to` is a Hedera ID or (a rule module funded by the installer) an EVM address
          return send(o.transactionId, { to: toEvmAddress(action.to) as Address, value: BigInt(action.tinybars) });
        case "transferToken":
          return send(o.transactionId, {
            to: hederaIdToEvmAddress(action.tokenId) as Address,
            data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [hederaIdToEvmAddress(action.to) as Address, BigInt(action.amount)] }),
          });
        case "submitMessage":
          return { txId: o.transactionId, success: false, status: "NOT_SUPPORTED_ON_FORK", balanceChanges: [] };
      }
    },
    lookup: async (transactionId) => results.get(transactionId),
    hashOf: (transactionId) => hashes.get(transactionId),
  };
}
