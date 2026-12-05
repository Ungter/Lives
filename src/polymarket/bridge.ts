// Polymarket Bridge API client (deposit addresses, supported assets, status, withdraw addresses) and the Polygon wallet used for the
// "via own address" hop. Response shapes follow docs.polymarket.com/developers/misc-endpoints/bridge-* and are parsed loosely: every field
// we depend on is checked, everything else passes through. [verify] against a real deposit before relying on field names.
import { z } from "zod";
import { fetchJson } from "../lib/http.js";
import { evmAddressFromPrivateKey } from "../lib/rpc.js";

export const BRIDGE_DEFAULT_URL = "https://bridge.polymarket.com";
/** SODAX chain key of Polygon (`ChainKeys.POLYGON_MAINNET`). */
export const SODAX_POLYGON_CHAIN = "0x89.polygon";
/** Native USDC on Polygon (the token SODAX delivers and the Bridge accepts). */
export const USDC_POLYGON = "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359";
export const POLYGON_CHAIN_ID_NUM = 137;

const addresses = z.object({ evm: z.string().regex(/^0x[0-9a-fA-F]{40}$/) }).passthrough();
const DepositSchema = z.object({ address: addresses }).passthrough();
const SupportedSchema = z.object({
  supportedAssets: z
    .array(
      z
        .object({
          chainId: z.union([z.string(), z.number()]).transform(String),
          chainName: z.string().optional(),
          token: z.object({ symbol: z.string(), address: z.string(), decimals: z.number() }).passthrough(),
          minCheckoutUsd: z.coerce.number().optional(),
        })
        .passthrough(),
    )
    .default([]),
});
const StatusSchema = z.object({
  transactions: z
    .array(
      z
        .object({
          status: z.string(),
          txHash: z.string().optional(),
          fromChainId: z.union([z.string(), z.number()]).optional(),
          fromAmountBaseUnit: z.string().optional(),
          toAmountBaseUnit: z.string().optional(),
        })
        .passthrough(),
    )
    .default([]),
});

export interface PolyBridgeTx {
  status: string;
  txHash?: string;
  fromAmountBaseUnit?: string;
}

export interface PolyBridgeClient {
  /** EVM deposit address of a Polymarket wallet: USDC sent there on a supported chain is wrapped into pUSD. */
  depositAddress(wallet: string): Promise<string>;
  supportedAssets(): Promise<{ chainId: string; symbol: string; address: string; decimals: number; minCheckoutUsd?: number }[]>;
  /** Transfers seen for a deposit (or withdraw) address, newest last. Statuses: DEPOSIT_DETECTED, PROCESSING, ORIGIN_TX_CONFIRMED, SUBMITTED, COMPLETED, FAILED. */
  status(address: string): Promise<PolyBridgeTx[]>;
  /** Address that pUSD must be sent to for the Bridge to pay `recipient` USDC on `toChainId`. */
  withdrawAddress(input: { wallet: string; toChainId: number; toToken: string; recipient: string }): Promise<string>;
}

export function createPolyBridgeClient(options: { baseUrl?: string; fetchImpl?: typeof fetch } = {}): PolyBridgeClient {
  const base = (options.baseUrl ?? BRIDGE_DEFAULT_URL).replace(/\/$/, "");
  const http = { ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}), timeoutMs: 15_000 };
  const post = (path: string, body: unknown): Promise<unknown> =>
    fetchJson<unknown>(`${base}${path}`, { ...http, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return {
    async depositAddress(wallet) {
      return DepositSchema.parse(await post("/deposit", { address: wallet })).address.evm;
    },
    async supportedAssets() {
      const res = SupportedSchema.parse(await fetchJson<unknown>(`${base}/supported-assets`, http));
      return res.supportedAssets.map((a) => ({ chainId: a.chainId, symbol: a.token.symbol, address: a.token.address, decimals: a.token.decimals, ...(a.minCheckoutUsd !== undefined ? { minCheckoutUsd: a.minCheckoutUsd } : {}) }));
    },
    async status(address) {
      if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error("invalid address");
      const res = StatusSchema.parse(await fetchJson<unknown>(`${base}/status/${address}`, http));
      return res.transactions.map((t) => ({ status: t.status.toUpperCase(), ...(t.txHash ? { txHash: t.txHash } : {}), ...(t.fromAmountBaseUnit ? { fromAmountBaseUnit: t.fromAmountBaseUnit } : {}) }));
    },
    async withdrawAddress(input) {
      return DepositSchema.parse(await post("/withdraw", { address: input.wallet, toChainId: String(input.toChainId), toTokenAddress: input.toToken, recipientAddr: input.recipient })).address.evm;
    },
  };
}

/** A wallet we control on Polygon (the operator's secp256k1 key is the same account on every EVM chain). */
export interface PolygonWallet {
  address: string;
  /** USDC balance in base units (6 dp). */
  usdcBalance(): Promise<bigint>;
  /** Sends USDC; returns the transaction hash. LIVE only: the float manager never calls it in dry-run. */
  transferUsdc(to: string, amount: bigint): Promise<string>;
}

const ERC20 = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "transfer", stateMutability: "nonpayable", inputs: [{ name: "to", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ type: "bool" }] },
] as const;

export function createViemPolygonWallet(options: { privateKey: string; rpcUrl?: string }): PolygonWallet {
  let ctx: Promise<{ pub: import("viem").PublicClient; wallet: import("viem").WalletClient; address: `0x${string}` }> | undefined;
  const get = () =>
    (ctx ??= (async () => {
      const [viem, chains, accounts] = await Promise.all([import("viem"), import("viem/chains"), import("viem/accounts")]);
      const key = (options.privateKey.startsWith("0x") ? options.privateKey : `0x${options.privateKey}`) as `0x${string}`;
      const account = accounts.privateKeyToAccount(key);
      const transport = viem.http(options.rpcUrl);
      return { pub: viem.createPublicClient({ chain: chains.polygon, transport }) as import("viem").PublicClient, wallet: viem.createWalletClient({ account, chain: chains.polygon, transport }), address: account.address };
    })());
  return {
    get address() {
      // Derived without a network call; the key never leaves this closure.
      return evmAddressFromPrivateKey(options.privateKey);
    },
    async usdcBalance() {
      const { pub, address } = await get();
      return (await pub.readContract({ address: USDC_POLYGON as `0x${string}`, abi: ERC20, functionName: "balanceOf", args: [address] })) as bigint;
    },
    async transferUsdc(to, amount) {
      const { wallet, pub } = await get();
      const hash = await wallet.writeContract({ address: USDC_POLYGON as `0x${string}`, abi: ERC20, functionName: "transfer", args: [to as `0x${string}`, amount], chain: wallet.chain, account: wallet.account! });
      await pub.waitForTransactionReceipt({ hash });
      return hash;
    },
  };
}
