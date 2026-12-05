// MirrorClient over a local fork. Contract calls, logs and token balances come from the fork (they change locally); account, token and
// topic metadata come from the real mirror node (the fork does not change them).
import { encodeFunctionData, erc20Abi, type Address } from "viem";
import { evmAddressToHederaId, hederaIdToEvmAddress, isLongZeroAddress } from "../lib/rpc.js";
import type { ContractCallResult, MirrorClient, MirrorContractLog } from "../lib/mirror.js";
import { JsonRpcError, toQuantity, type JsonRpc } from "./jsonrpc.js";

interface RpcLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string;
  transactionHash: string;
  transactionIndex: string;
  logIndex: string;
}

export interface ForkMirrorOptions {
  /** JSON-RPC of the fork (anvil). */
  rpc: JsonRpc;
  /** The real mirror node, for metadata the fork does not change. */
  upstream: MirrorClient;
  /** First local block: logs are read from here on (the relay cannot serve historical log ranges). */
  fromBlock: bigint;
}

/**
 * Mirror-style "seconds.nanos" for a fork log. Anvil blocks can share a second, so the nanos encode the block offset and log index:
 * unique and ordered like the chain, which is what the liquidation monitor's exclusive cursors need.
 */
export function forkLogTimestamp(blockTimestamp: bigint, blockNumber: bigint, fromBlock: bigint, logIndex: number): string {
  const nanos = (blockNumber - fromBlock) * 1000n + BigInt(logIndex);
  if (nanos < 0n || nanos >= 1_000_000_000n) throw new Error(`fork log position out of range (block ${blockNumber}, log ${logIndex})`);
  return `${blockTimestamp}.${nanos.toString().padStart(9, "0")}`;
}

/** Compares two "seconds.nanos" timestamps. */
function after(a: string, b: string): boolean {
  const [as = "0", an = "0"] = a.split(".");
  const [bs = "0", bn = "0"] = b.split(".");
  return BigInt(as) === BigInt(bs) ? BigInt(an.padEnd(9, "0")) > BigInt(bn.padEnd(9, "0")) : BigInt(as) > BigInt(bs);
}

const addressOf = (ref: string): Address => (ref.startsWith("0x") ? (ref as Address) : (hederaIdToEvmAddress(ref) as Address));

export function createForkMirror(options: ForkMirrorOptions): MirrorClient {
  const { rpc, upstream, fromBlock } = options;
  const blockTimes = new Map<string, Promise<bigint>>();
  const timeOf = (blockNumber: string): Promise<bigint> => {
    let known = blockTimes.get(blockNumber);
    if (!known) {
      known = rpc.call<{ timestamp: string }>("eth_getBlockByNumber", [blockNumber, false]).then((b) => BigInt(b.timestamp));
      blockTimes.set(blockNumber, known);
    }
    return known;
  };

  /** EVM address for an account ID (its alias when the account has one, as HTS and Bonzo see it). */
  const accountAddress = async (accountId: string): Promise<Address> => {
    if (accountId.startsWith("0x")) return accountId as Address;
    const account = await upstream.getAccount(accountId).catch(() => undefined);
    return (account?.evm_address ?? hederaIdToEvmAddress(accountId)) as Address;
  };

  return {
    baseUrl: rpc.url,
    getAccount: (idOrAlias) => upstream.getAccount(idOrAlias),
    getToken: (tokenId) => upstream.getToken(tokenId),
    getTopic: (topicId) => upstream.getTopic(topicId),
    getTopicMessages: (topicId, o) => upstream.getTopicMessages(topicId, o),
    // Fork transactions never reach the mirror node; the fork sender keeps its own records (ForkSender.lookup).
    getTransaction: async () => [],

    async getTokenBalance(accountId, tokenId) {
      const data = encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [await accountAddress(accountId)] });
      return BigInt(await rpc.call<string>("eth_call", [{ to: addressOf(tokenId), data }, "latest"]));
    },

    async getContractLogs(contractId, o = {}) {
      const address = addressOf(contractId);
      const logs = await rpc.call<RpcLog[]>("eth_getLogs", [{ address, fromBlock: toQuantity(fromBlock), toBlock: "latest", ...(o.topic0 ? { topics: [o.topic0] } : {}) }]);
      const out: MirrorContractLog[] = [];
      for (const log of logs) {
        const timestamp = forkLogTimestamp(await timeOf(log.blockNumber), BigInt(log.blockNumber), fromBlock, Number(log.logIndex));
        if (o.fromTimestamp && !after(timestamp, o.fromTimestamp)) continue;
        if (o.toTimestamp && after(timestamp, o.toTimestamp)) continue;
        out.push({
          address: log.address,
          contract_id: isLongZeroAddress(log.address) ? evmAddressToHederaId(log.address) : log.address,
          data: log.data,
          index: Number(log.logIndex),
          topics: log.topics,
          block_number: Number(log.blockNumber),
          timestamp,
          transaction_hash: log.transactionHash,
          transaction_index: Number(log.transactionIndex),
        });
      }
      if (o.order === "desc") out.reverse();
      return out.slice(0, (o.limit ?? 100) * (o.maxPages ?? 10));
    },

    async callContract(request): Promise<ContractCallResult> {
      // Hedera's EVM counts msg.value in tinybars, and so does the fork (its state is Hedera's): pass the value through unchanged.
      const call = {
        ...(request.from ? { from: request.from } : {}),
        to: request.to,
        data: request.data,
        ...(request.value !== undefined ? { value: toQuantity(request.value) } : {}),
        ...(request.gas !== undefined ? { gas: toQuantity(request.gas) } : {}),
      };
      try {
        if (request.estimate) {
          const gas = BigInt(await rpc.call<string>("eth_estimateGas", [call]));
          return { ok: true, result: toQuantity(gas), gasEstimate: gas };
        }
        return { ok: true, result: await rpc.call<string>("eth_call", [call, "latest"]) };
      } catch (err) {
        if (err instanceof JsonRpcError) return { ok: false, error: err.message, ...(err.data ? { revertData: err.data } : {}) };
        throw err;
      }
    },
  };
}
