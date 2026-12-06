// The factory's deploy sender: contract creation and vault calls over JSON-RPC (the Hedera relay), signed with the operator key. It sits
// OUTSIDE the agent sandbox (PROPOSAL 6.8: "The deploy step runs outside it, with the operator key") and refuses to send anything unless
// BOTH `LIVE_TX=1` and the request is not a dry run; every other path returns what would have been sent. Tests never reach the live branch:
// they inject `wallet`.
import { createPublicClient, createWalletClient, defineChain, getAddress, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { chainIdFor } from "../config/networks.js";
import type { Env } from "../config/env.js";
import { requireOperator } from "../config/env.js";
import { resolveNetwork } from "../config/networks.js";
import type { TxRequest } from "../shared/schemas.js";
import { tinybarToWeibar, toEvmAddress } from "../lib/rpc.js";
import type { DeployRequest, DeployResult, ModuleDeployer } from "./types.js";

/** The two chain operations the live deployer needs (viem's wallet + public client, narrowed so tests can fake them). */
export interface DeployWallet {
  sendTransaction(tx: { to?: Address; data: Hex; gas?: bigint; value?: bigint }): Promise<Hex>;
  waitForReceipt(hash: Hex): Promise<{ status: "success" | "reverted"; contractAddress?: Address | null }>;
}

export interface RpcDeployerOptions {
  liveTx: boolean;
  /** Required for a live send. */
  wallet?: DeployWallet;
}

/** A deployer that never sends (the default for dry runs, `--dry`, and everything without the operator key). */
export function createDryDeployer(): ModuleDeployer {
  return {
    async deploy() {
      return { dryRun: true };
    },
    async call() {
      return { dryRun: true };
    },
  };
}

export function createRpcDeployer(options: RpcDeployerOptions): ModuleDeployer {
  const live = (dryRun: boolean): boolean => options.liveTx && !dryRun && options.wallet !== undefined;
  return {
    async deploy(request: DeployRequest): Promise<DeployResult> {
      if (!live(request.dryRun)) return { dryRun: true };
      const wallet = options.wallet!;
      const data = request.kind === "creation" ? request.initCode : (request.tx?.calldata as Hex | undefined);
      if (!data) return { dryRun: false, error: "nothing to send" };
      try {
        const hash = await wallet.sendTransaction({ ...(request.kind === "factoryCreate" && request.tx ? { to: toEvmAddress(request.tx.target) as Address } : {}), data, ...(request.gas ? { gas: BigInt(request.gas) } : {}) });
        const receipt = await wallet.waitForReceipt(hash);
        if (receipt.status !== "success") return { dryRun: false, txId: hash, error: "the deployment reverted" };
        return { dryRun: false, txId: hash, ...(receipt.contractAddress ? { address: getAddress(receipt.contractAddress) } : {}) };
      } catch (err) {
        return { dryRun: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    async call(tx: TxRequest, callOptions) {
      if (!live(callOptions.dryRun)) return { dryRun: true };
      try {
        // TxRequest.value is tinybars; the JSON-RPC relay takes weibar (a plain HBAR transfer funds a rule module's reserve)
        const value = BigInt(tx.value ?? "0");
        const hash = await options.wallet!.sendTransaction({ to: toEvmAddress(tx.target) as Address, data: tx.calldata as Hex, ...(value > 0n ? { value: tinybarToWeibar(value) } : {}), ...(callOptions.gas ? { gas: BigInt(callOptions.gas) } : {}) });
        const receipt = await options.wallet!.waitForReceipt(hash);
        return { dryRun: false, txId: hash, success: receipt.status === "success", ...(receipt.status === "success" ? {} : { error: "the transaction reverted" }) };
      } catch (err) {
        return { dryRun: false, success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}

/** The real wallet (viem over the network's JSON-RPC relay, the operator's ECDSA key). Constructed only for a live run. */
export function createViemWallet(env: Env, network = env.NETWORK): DeployWallet {
  const resolved = resolveNetwork(env, network);
  const credentials = requireOperator(env, network);
  const chain = defineChain({ id: chainIdFor(network), name: `hedera-${network}`, nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 }, rpcUrls: { default: { http: [resolved.rpcUrl] } } });
  const account = privateKeyToAccount((credentials.privateKeyHex.startsWith("0x") ? credentials.privateKeyHex : `0x${credentials.privateKeyHex}`) as Hex);
  const wallet = createWalletClient({ account, chain, transport: http(resolved.rpcUrl) });
  const reader = createPublicClient({ chain, transport: http(resolved.rpcUrl) });
  return {
    sendTransaction: (tx) => wallet.sendTransaction({ ...(tx.to ? { to: tx.to } : {}), data: tx.data, ...(tx.gas ? { gas: tx.gas } : {}), ...(tx.value ? { value: tx.value } : {}) } as never),
    async waitForReceipt(hash) {
      const r = await reader.waitForTransactionReceipt({ hash });
      return { status: r.status, contractAddress: r.contractAddress ?? null };
    },
  };
}
