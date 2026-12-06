// Bridge-in remote signer (N10): the Hedera operator's ECDSA key controls the same EVM address on every EVM chain, so it can sign the source-chain
// transaction of a bridge-in (LayerZero OFT.send / Axelar ITS interchainTransfer on Ethereum, Base, ...). Opt-in only:
// BRIDGE_REMOTE_SIGNER=operator in the process environment (read raw: the typed Env does not carry it), and every send re-checks LIVE_TX.
// The key never leaves viem's local account; nothing here logs it.
import { createPublicClient, createWalletClient, defineChain, encodeFunctionData, erc20Abi, http, type Address as EvmAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { liveTxEnabled, operatorFor, type Env } from "../../config/env.js";
import type { Network } from "../../shared/schemas.js";
import { chainsFor } from "./chains.js";
import type { BridgeChain, BridgeOptions, RemoteSigner, RemoteTx } from "./types.js";

/** What the signer needs from one remote chain. The default is viem over the chain's public RPC; tests inject a fake. */
export interface RemoteChainClient {
  allowance(token: EvmAddress, owner: EvmAddress, spender: EvmAddress): Promise<bigint>;
  send(tx: { to: EvmAddress; data: Hex; value: bigint }): Promise<Hex>;
  /** Waits for the receipt; "reverted" when the transaction failed on chain. */
  wait(hash: Hex): Promise<"success" | "reverted">;
}

export interface LocalRemoteSignerOptions {
  /** 64-hex ECDSA key (with or without 0x). Never log. */
  privateKeyHex: string;
  network: Network;
  /** Checked on every send: no LIVE_TX, no transaction. */
  liveTx: () => boolean;
  /** Override the per-chain client (tests, private RPCs). */
  clientFor?: (chain: BridgeChain, privateKey: Hex) => RemoteChainClient;
}

export class RemoteSignerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RemoteSignerError";
  }
}

function viemClient(chain: BridgeChain, privateKey: Hex): RemoteChainClient {
  if (!chain.rpcUrl) throw new RemoteSignerError(`no RPC configured for ${chain.key}`);
  const def = defineChain({ id: chain.evmChainId, name: chain.name, nativeCurrency: { name: "native", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [chain.rpcUrl] } } });
  const transport = http(chain.rpcUrl, { timeout: 30_000, retryCount: 2 });
  const account = privateKeyToAccount(privateKey);
  const pub = createPublicClient({ chain: def, transport });
  const wallet = createWalletClient({ chain: def, transport, account });
  return {
    allowance: (token, owner, spender) => pub.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [owner, spender] }),
    send: (tx) => wallet.sendTransaction({ to: tx.to, data: tx.data, value: tx.value }),
    wait: async (hash) => (await pub.waitForTransactionReceipt({ hash, timeout: 300_000 })).status,
  };
}

/** Signs and sends a bridge-in RemoteTx with a local key: approval first when the allowance is short, then the bridge call; both must succeed. */
export function createLocalRemoteSigner(options: LocalRemoteSignerOptions): { address: EvmAddress; signer: RemoteSigner } {
  const key = `0x${options.privateKeyHex.replace(/^0x/i, "")}` as Hex;
  const address = privateKeyToAccount(key).address;
  const clients = new Map<number, RemoteChainClient>();
  const signer: RemoteSigner = async (tx: RemoteTx) => {
    const chain = chainsFor(options.network).find((c) => c.key === tx.chain && c.evmChainId === tx.evmChainId);
    if (!chain) throw new RemoteSignerError(`${tx.chain} (chain ${tx.evmChainId}) is not a ${options.network} bridge chain`);
    if (!options.liveTx()) throw new RemoteSignerError(`LIVE_TX is not enabled: refusing to send the bridge-in transaction on ${chain.key}`);
    let client = clients.get(chain.evmChainId);
    if (!client) {
      client = (options.clientFor ?? viemClient)(chain, key);
      clients.set(chain.evmChainId, client);
    }
    if (tx.approve) {
      const need = BigInt(tx.approve.amount);
      if ((await client.allowance(tx.approve.token, address, tx.approve.spender)) < need) {
        const data = encodeApprove(tx.approve.spender, need);
        const approveHash = await client.send({ to: tx.approve.token, data, value: 0n });
        if ((await client.wait(approveHash)) !== "success") throw new RemoteSignerError(`approve on ${chain.key} reverted (${approveHash})`);
      }
    }
    const hash = await client.send({ to: tx.to, data: tx.data, value: BigInt(tx.value) });
    if ((await client.wait(hash)) !== "success") throw new RemoteSignerError(`bridge-in transaction on ${chain.key} reverted (${hash})`);
    return { txHash: hash };
  };
  return { address, signer };
}

function encodeApprove(spender: EvmAddress, amount: bigint): Hex {
  return encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, amount] });
}

/**
 * Bridge options from config: with BRIDGE_REMOTE_SIGNER=operator and the network's operator key, bridge-in transactions are signed by the operator's
 * EVM address on the source chain (also the default `sender`). Anything else: undefined, and bridge-in stops at the built transaction (BLOCKER).
 */
export function bridgeOptionsFromEnv(env: Env, network: Network, source: Record<string, string | undefined> = process.env, clientFor?: LocalRemoteSignerOptions["clientFor"]): BridgeOptions | undefined {
  const mode = (source.BRIDGE_REMOTE_SIGNER ?? "").trim().toLowerCase();
  if (mode === "" || mode === "none") return undefined;
  if (mode !== "operator") throw new RemoteSignerError(`BRIDGE_REMOTE_SIGNER must be "operator" or "none" (got "${mode}")`);
  const operator = operatorFor(env, network);
  if (!operator) return undefined;
  const { address, signer } = createLocalRemoteSigner({ privateKeyHex: operator.privateKeyHex, network, liveTx: () => liveTxEnabled(env), ...(clientFor ? { clientFor } : {}) });
  return { remoteSigner: signer, remoteSender: address };
}
