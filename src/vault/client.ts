// Read helpers over a deployed TakeVault (PROPOSAL 6.7): limits, adapters, committed routes, entry value, owner and operator. Reads
// only (eth_call); anything that changes state goes through the executor or the owner's wallet.
import { getAddress, type Address, type Hex } from "viem";
import type { Env } from "../config/env.js";
import { createRpcClient, toEvmAddress, type HederaPublicClient } from "../lib/rpc.js";
import type { Network } from "../shared/schemas.js";
import { takeVaultAbi } from "./abis.js";
import type { VaultDeleverageRoute } from "./encode.js";

export class VaultNotConfiguredError extends Error {
  constructor(network: Network) {
    super(`no TakeVault is configured for ${network} (set TAKE_VAULT_${network.toUpperCase()})`);
    this.name = "VaultNotConfiguredError";
  }
}

export type VaultTakeState = "none" | "open" | "exited";
const TAKE_STATES: readonly VaultTakeState[] = ["none", "open", "exited"];

export interface VaultTake {
  state: VaultTakeState;
  /** The registered rule module, when there is one. */
  rule?: Address;
  openedAt: number;
  /** Vault value (USD, scaled 1e18) recorded at openTake; a lower bound when `entryComplete` is false. */
  entryValue: bigint;
  entryComplete: boolean;
  /** Bit i set once exit route i is done. */
  doneMask: number;
  routes: number;
}

export interface VaultRoute {
  adapter: Address;
  path: Hex;
  maxSlippageBps: number;
}

export interface VaultLimits {
  perTx: bigint;
  perDay: bigint;
}

export interface VaultFeed {
  source: Address;
  maxStaleness: number;
  feedDecimals: number;
  tokenDecimals: number;
}

export interface VaultClient {
  readonly address: Address;
  owner(): Promise<Address>;
  pendingOwner(): Promise<Address | undefined>;
  /** The agent, or undefined when it was revoked. */
  operator(): Promise<Address | undefined>;
  paused(): Promise<boolean>;
  /** `perTx == 0` means the token cannot be spent. */
  limits(token: string): Promise<VaultLimits>;
  /** Amount counted against `perDay` in the current UTC day. */
  spentToday(token: string): Promise<bigint>;
  adapterAllowed(adapter: string): Promise<boolean>;
  ruleTemplateApproved(codehash: Hex): Promise<boolean>;
  feed(token: string): Promise<VaultFeed | undefined>;
  take(takeId: string): Promise<VaultTake>;
  /** The exit routes committed at openTake. */
  routes(takeId: string): Promise<VaultRoute[]>;
  /** Tokens a take currently holds inside the vault (base units). */
  held(takeId: string, token: string): Promise<bigint>;
  /** Value of the tokens that have a valid feed, USD scaled 1e18. */
  nav(): Promise<{ value: bigint; complete: boolean }>;
  /** What exit would demand as minOut right now; rejects with PriceUnavailable when a feed fails the checks. */
  previewMinOut(tokenIn: string, tokenOut: string, amountIn: bigint, slippageBps: number): Promise<bigint>;
    /** S7: the FlashExecutor the owner approved (undefined when flash deleverage is off). */
    flashExecutor(): Promise<Address | undefined>;
    /** S7: whether the owner approved this rule-module code hash to call `deleverage`. */
    deleverageTemplateApproved(codehash: Hex): Promise<boolean>;
    /** S7: the flash deleverage committed for a take, or undefined before `setDeleverageRoute`. */
    deleverageRoute(takeId: string): Promise<VaultDeleverageRoute | undefined>;
    /** S7: what `deleverage` would repay, sell and require right now; rejects like the real call (no route, no price, no debt). */
    previewDeleverage(takeId: string): Promise<{ repay: bigint; sold: bigint; minOut: bigint }>;
}

export interface VaultClientOptions {
  env: Env;
  network: Network;
  rpc?: HederaPublicClient;
  /** Overrides TAKE_VAULT_<NETWORK>. */
  address?: string;
}

/** The configured vault address for a network, or undefined. */
export function vaultAddressFor(env: Env, network: Network): Address | undefined {
  const ref = network === "testnet" ? env.TAKE_VAULT_TESTNET : env.TAKE_VAULT_MAINNET;
  return ref ? getAddress(toEvmAddress(ref)) : undefined;
}

export function createVaultClient(options: VaultClientOptions): VaultClient {
  const { env, network } = options;
  const address = options.address ? getAddress(toEvmAddress(options.address)) : vaultAddressFor(env, network);
  if (!address) throw new VaultNotConfiguredError(network);
  const rpc = options.rpc ?? createRpcClient(env, network);
  const zero = /^0x0{40}$/;

  async function read<T>(functionName: string, args: readonly unknown[] = []): Promise<T> {
    return (await rpc.readContract({ address, abi: takeVaultAbi, functionName, args } as never)) as T;
  }

  async function takeOf(takeId: string): Promise<VaultTake> {
    const [status, rule, openedAt, entryValue, entryComplete, doneMask, routes] = await read<
      readonly [number, Address, bigint, bigint, boolean, number, bigint]
    >("takeInfo", [takeId as Hex]);
    return {
      state: TAKE_STATES[status] ?? "none",
      ...(zero.test(rule) ? {} : { rule }),
      openedAt: Number(openedAt),
      entryValue,
      entryComplete,
      doneMask,
      routes: Number(routes),
    };
  }

  return {
    address,
    owner: () => read<Address>("owner"),
    async pendingOwner() {
      const a = await read<Address>("pendingOwner");
      return zero.test(a) ? undefined : a;
    },
    async operator() {
      const a = await read<Address>("operator");
      return zero.test(a) ? undefined : a;
    },
    paused: () => read<boolean>("paused"),
    async limits(token) {
      const [perTx, perDay] = await read<readonly [bigint, bigint]>("limitsOf", [getAddress(token)]);
      return { perTx, perDay };
    },
    spentToday: (token) => read<bigint>("spentToday", [getAddress(token)]),
    adapterAllowed: (adapter) => read<boolean>("adapterAllowed", [getAddress(adapter)]),
    ruleTemplateApproved: (codehash) => read<boolean>("ruleTemplateApproved", [codehash]),
    async feed(token) {
      const [source, maxStaleness, feedDecimals, tokenDecimals] = await read<readonly [Address, number, number, number]>("feedOf", [getAddress(token)]);
      return zero.test(source) ? undefined : { source, maxStaleness, feedDecimals, tokenDecimals };
    },
    take: takeOf,
    async routes(takeId) {
      const info = await takeOf(takeId);
      const out: VaultRoute[] = [];
      for (let i = 0; i < info.routes; i++) {
        const [adapter, path, maxSlippageBps] = await read<readonly [Address, Hex, number]>("routeOf", [takeId as Hex, BigInt(i)]);
        out.push({ adapter, path, maxSlippageBps });
      }
      return out;
    },
    held: (takeId, token) => read<bigint>("held", [takeId as Hex, getAddress(token)]),
    async nav() {
      const [value, complete] = await read<readonly [bigint, boolean]>("navValue");
      return { value, complete };
    },
    previewMinOut: (tokenIn, tokenOut, amountIn, slippageBps) =>
      read<bigint>("previewMinOut", [getAddress(tokenIn), getAddress(tokenOut), amountIn, slippageBps]),
      async flashExecutor() {
      const a = await read<Address>("flashExecutor");
      return zero.test(a) ? undefined : a;
      },
      deleverageTemplateApproved: (codehash) => read<boolean>("deleverageTemplateApproved", [codehash]),
      async deleverageRoute(takeId) {
      const [set, route] = await read<readonly [boolean, VaultDeleverageRoute]>("deleverageOf", [takeId as Hex]);
      return set ? { ...route } : undefined;
      },
      async previewDeleverage(takeId) {
      const [repay, sold, minOut] = await read<readonly [bigint, bigint, bigint]>("previewDeleverage", [takeId as Hex]);
      return { repay, sold, minOut };
      },
  };
}
