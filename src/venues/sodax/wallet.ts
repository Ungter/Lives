// SODAX wallet for Hedera mainnet (chain 295): an `IEvmWalletProvider` (node_modules/@sodax/types/dist/evm/evm.d.ts) over viem, signed by the
// mainnet operator's ECDSA key through the Hedera JSON-RPC relay. SODAX treats Hedera as an EVM spoke, so this is all the SDK needs to create
// intents, approve HTS/ERC-20 inputs and cancel intents. The key stays inside viem's local account and is never logged.
//
// Hedera specifics:
// - value is in weibar over JSON-RPC (tinybar * 1e10). The SDK already scales native HBAR deposits (`scaleNativeMsgValue`), so values pass
//   through unchanged here; a value that is not a whole number of tinybars is refused instead of being silently truncated by the relay.
// - legacy (type 0) transactions with the relay's `eth_gasPrice`; the gas limit is the estimate plus a buffer (Hedera bills at least 80% of it).
// - receipts come from the mirror node behind the relay and can lag the consensus by seconds: `waitForTransactionReceipt` polls patiently.
// - the operator account may be used by other processes at the same time: a "nonce too low" / "replacement" rejection waits and retries with a
//   fresh nonce, and this wallet never has two of its own transactions in flight.
import type { EvmRawTransaction, EvmRawTransactionReceipt, EvmSendTransactionOptions, IEvmWalletProvider } from "@sodax/sdk";
import { createPublicClient, createWalletClient, defineChain, http, type Address, type Hash, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hedera } from "viem/chains";
import type { Env } from "../../config/env.js";
import type { Logger } from "../../lib/log.js";
import { VenueError } from "../common.js";
import { evmAddressToHederaId } from "../../lib/rpc.js";

export const HEDERA_MAINNET_CHAIN_ID = 295;
/** 1 tinybar in weibar: JSON-RPC values must be whole multiples of it. */
export const WEIBAR_PER_TINYBAR = 10n ** 10n;

/** The JSON-RPC calls the wallet makes. The default is viem over HEDERA_MAINNET_RPC_URL; tests inject a fake. */
export interface HederaEvmRpc {
  chainId(): Promise<number>;
  estimateGas(tx: { from: Address; to: Address; data: Hex; value: bigint }): Promise<bigint>;
  gasPrice(): Promise<bigint>;
  /** Next nonce including pending transactions. */
  nonce(address: Address): Promise<number>;
  /** Signs with the local key and broadcasts (eth_sendRawTransaction). */
  sendSigned(tx: { to: Address; data: Hex; value: bigint; gas: bigint; gasPrice: bigint; nonce: number }): Promise<Hash>;
  /** Raw `eth_getTransactionReceipt` result, null while not yet visible. */
  receipt(hash: Hash): Promise<EvmRawTransactionReceipt | null>;
}

export interface HederaEvmWalletOptions {
  /** 64-hex ECDSA key, with or without 0x. Never log. */
  privateKeyHex: string;
  rpcUrl?: string;
  chainId?: number;
  rpc?: HederaEvmRpc;
  /** Gas limit = estimate * gasBufferBps / 10_000 (default 12_500 = +25%). */
  gasBufferBps?: number;
  /** Refuse any single transaction whose max fee (gas * gasPrice) exceeds this many tinybars (default 5 HBAR). */
  maxFeeTinybar?: bigint;
  /** Receipt polling (defaults: every 2 s for up to 5 min). */
  receiptPollMs?: number;
  receiptTimeoutMs?: number;
  /** Nonce-conflict retries (defaults: wait 12 s, 5 attempts). */
  nonceRetryDelayMs?: number;
  nonceRetries?: number;
  sleep?: (ms: number) => Promise<void>;
  logger?: Logger;
}

export interface HederaEvmWallet extends IEvmWalletProvider {
  readonly address: Address;
  readonly chainId: number;
}

const NONCE_CONFLICT = /nonce too low|nonce has already been used|nonce.*(?:already|lower)|replacement transaction underpriced|replacement fee too low|WRONG_NONCE|NONCE_TOO_LOW/i;

function normalizeKey(privateKeyHex: string): Hex {
  const hex = privateKeyHex.replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new VenueError("sodax", "bad_key", "the operator key must be a 64-hex ECDSA private key");
  return `0x${hex}`;
}

function viemRpc(rpcUrl: string, chainId: number, key: Hex): HederaEvmRpc {
  const chain = defineChain({ ...hedera, id: chainId, rpcUrls: { default: { http: [rpcUrl] } } });
  const transport = http(rpcUrl, { timeout: 30_000, retryCount: 1 });
  const account = privateKeyToAccount(key);
  const pub = createPublicClient({ chain, transport });
  const wallet = createWalletClient({ chain, transport, account });
  return {
    chainId: () => pub.getChainId(),
    estimateGas: (tx) => pub.estimateGas({ account: tx.from, to: tx.to, data: tx.data, value: tx.value }),
    gasPrice: () => pub.getGasPrice(),
    nonce: (address) => pub.getTransactionCount({ address, blockTag: "pending" }),
    sendSigned: (tx) => wallet.sendTransaction({ account, chain, type: "legacy", to: tx.to, data: tx.data, value: tx.value, gas: tx.gas, gasPrice: tx.gasPrice, nonce: tx.nonce }),
    receipt: async (hash) => (await pub.request({ method: "eth_getTransactionReceipt", params: [hash] })) as EvmRawTransactionReceipt | null,
  };
}

function messageOf(error: unknown): string {
  if (error instanceof Error) {
    const details = (error as { details?: unknown; shortMessage?: unknown }).details;
    return typeof details === "string" && details.length > 0 ? `${error.message} (${details})` : error.message;
  }
  return String(error);
}

/** IEvmWalletProvider for Hedera over JSON-RPC. Construction makes no network call. */
export function createHederaEvmWallet(options: HederaEvmWalletOptions): HederaEvmWallet {
  const key = normalizeKey(options.privateKeyHex);
  const address = privateKeyToAccount(key).address;
  const chainId = options.chainId ?? HEDERA_MAINNET_CHAIN_ID;
  const rpc = options.rpc ?? viemRpc(options.rpcUrl ?? hedera.rpcUrls.default.http[0], chainId, key);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const bufferBps = BigInt(options.gasBufferBps ?? 12_500);
  const maxFeeWeibar = (options.maxFeeTinybar ?? 5n * 10n ** 8n) * WEIBAR_PER_TINYBAR;
  const pollMs = options.receiptPollMs ?? 2_000;
  const timeoutMs = options.receiptTimeoutMs ?? 300_000;
  const retryDelayMs = options.nonceRetryDelayMs ?? 12_000;
  const retries = options.nonceRetries ?? 5;
  let chainChecked = false;
  /** One own transaction at a time: each send waits for the previous one to be accepted by the relay. */
  let queue: Promise<unknown> = Promise.resolve();

  async function send(tx: EvmRawTransaction, sendOptions?: EvmSendTransactionOptions): Promise<Hash> {
    if (sendOptions?.expectedChainId !== undefined && sendOptions.expectedChainId !== chainId) {
      throw new VenueError("sodax", "wrong_chain", `transaction is for chain ${sendOptions.expectedChainId}, this wallet signs for ${chainId}`);
    }
    if (tx.from.toLowerCase() !== address.toLowerCase()) throw new VenueError("sodax", "wrong_sender", `transaction is from ${tx.from}, this wallet is ${address}`);
    if (tx.value < 0n || tx.value % WEIBAR_PER_TINYBAR !== 0n) {
      throw new VenueError("sodax", "bad_value", `value ${tx.value} is not a whole number of tinybars in weibar (tinybar * 1e10)`);
    }
    if (!chainChecked) {
      const remote = await rpc.chainId();
      if (remote !== chainId) throw new VenueError("sodax", "wrong_chain", `RPC serves chain ${remote}, expected ${chainId}`);
      chainChecked = true;
    }
    const estimate = await rpc.estimateGas({ from: address, to: tx.to, data: tx.data, value: tx.value });
    const gas = (estimate * bufferBps) / 10_000n;
    for (let attempt = 1; ; attempt++) {
      const gasPrice = await rpc.gasPrice();
      if (gas * gasPrice > maxFeeWeibar) {
        throw new VenueError("sodax", "fee_cap", `max fee ${(gas * gasPrice) / WEIBAR_PER_TINYBAR} tinybar exceeds the cap of ${maxFeeWeibar / WEIBAR_PER_TINYBAR}`);
      }
      const nonce = await rpc.nonce(address);
      try {
        const hash = await rpc.sendSigned({ to: tx.to, data: tx.data, value: tx.value, gas, gasPrice, nonce });
        options.logger?.info("sodax wallet sent", { hash, to: tx.to, nonce, gas: gas.toString(), valueTinybar: (tx.value / WEIBAR_PER_TINYBAR).toString() });
        return hash;
      } catch (error) {
        const text = messageOf(error);
        if (attempt >= retries || !NONCE_CONFLICT.test(text)) throw error;
        options.logger?.warn("sodax wallet nonce conflict, retrying", { attempt, nonce, err: text.slice(0, 200) });
        await sleep(retryDelayMs);
      }
    }
  }

  return {
    chainType: "EVM",
    address,
    chainId,
    async getWalletAddress() {
      return address;
    },
    sendTransaction(tx, sendOptions) {
      const run = queue.then(
        () => send(tx, sendOptions),
        () => send(tx, sendOptions),
      );
      queue = run.catch(() => undefined);
      return run;
    },
    async waitForTransactionReceipt(hash) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        let receipt: EvmRawTransactionReceipt | null = null;
        try {
          receipt = await rpc.receipt(hash);
        } catch (error) {
          options.logger?.debug("sodax wallet receipt poll failed", { hash, err: messageOf(error).slice(0, 200) });
        }
        if (receipt) return receipt;
        if (Date.now() >= deadline) throw new VenueError("sodax", "receipt_timeout", `no receipt for ${hash} after ${Math.round(timeoutMs / 1000)} s`);
        await sleep(pollMs);
      }
    },
  };
}

/** True when a raw receipt reports success (status 0x1). */
export function receiptSucceeded(receipt: EvmRawTransactionReceipt): boolean {
  return receipt.status === "0x1" || receipt.status === "1" || receipt.status === "success";
}

/**
 * The mainnet operator's SODAX wallet, or undefined when there is no mainnet key. Read-only by itself: callers decide whether submission is
 * allowed (see `sodaxGatewayFor`).
 */
export function hederaMainnetWalletFromEnv(env: Env, overrides: Partial<HederaEvmWalletOptions> = {}): HederaEvmWallet | undefined {
  if (!env.HEDERA_MAINNET_OPERATOR_KEY) return undefined;
  return createHederaEvmWallet({ privateKeyHex: env.HEDERA_MAINNET_OPERATOR_KEY, rpcUrl: env.HEDERA_MAINNET_RPC_URL, ...overrides });
}
/**
 * Mirror-node association check for a Hedera recipient and an HTS token given by its long-zero address: true / false, undefined when the
 * mirror cannot answer. Used to refuse Hedera-bound SODAX intents whose recipient is not associated (see `SdkSodaxGatewayOptions.isAssociated`).
 */
export function mirrorAssociationCheck(mirrorUrl: string, fetchImpl: typeof fetch = fetch): (account: string, tokenAddress: string) => Promise<boolean | undefined> {
  const root = mirrorUrl.replace(/\/+$/, "");
  return async (account, tokenAddress) => {
    let tokenId: string;
    try {
      tokenId = evmAddressToHederaId(tokenAddress);
    } catch {
      return undefined;
    }
    try {
      const res = await fetchImpl(`${root}/api/v1/accounts/${encodeURIComponent(account)}/tokens?token.id=${encodeURIComponent(tokenId)}`);
      if (res.status === 404) return false;
      if (!res.ok) return undefined;
      const body = (await res.json()) as { tokens?: { token_id?: string }[] };
      return (body.tokens ?? []).some((t) => t.token_id === tokenId);
    } catch {
      return undefined;
    }
  };
}
