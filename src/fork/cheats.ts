// Fork-only state changes (anvil cheat methods). None of this is possible on a network: it builds the world a local demo needs.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeFunctionResult, encodeDeployData, encodeFunctionData, erc20Abi, getAddress, pad, parseAbi, toHex, type Abi, type Address, type Hex } from "viem";
import { isLongZeroAddress } from "../lib/rpc.js";
import { toQuantity, type JsonRpc } from "./jsonrpc.js";

interface Receipt {
  status: string;
  transactionHash: string;
  contractAddress?: string | null;
}

/**
 * Storage slot of an HTS balance in hedera-forking's emulation: balanceOf selector in the top 4 bytes, the holder's account number in the
 * low 4 bytes, at the token's address.
 */
export function htsBalanceSlot(accountNum: bigint): Hex {
  return pad(toHex((0x70a08231n << 224n) | (accountNum & 0xffffffffn)), { size: 32 });
}

/**
 * Account number the emulation uses for an address: the long-zero number, the mirror node's account for a known alias or contract, or,
 * for an address the network has never seen (a contract deployed on the fork), its last 4 bytes.
 */
export async function accountNumFor(mirrorUrl: string, address: Address, fetchImpl: typeof fetch = fetch): Promise<bigint> {
  if (isLongZeroAddress(address)) return BigInt(address);
  const res = await fetchImpl(`${mirrorUrl.replace(/\/+$/, "")}/api/v1/accounts/${address}`);
  if (res.ok) {
    const body = (await res.json()) as { account?: string };
    const num = body.account?.split(".")[2];
    if (num) return BigInt(num);
  }
  return BigInt(`0x${address.slice(-8)}`);
}

export async function waitForReceipt(rpc: JsonRpc, hash: string): Promise<Receipt> {
  for (let i = 0; i < 100; i++) {
    const receipt = await rpc.call<Receipt | null>("eth_getTransactionReceipt", [hash]);
    if (receipt) return receipt;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`no receipt for ${hash}`);
}

/** Sends as `from` (impersonated, funded with gas money) and throws on revert. */
export async function sendAs(rpc: JsonRpc, from: Address, call: { to?: Address; data: Hex; value?: bigint; gas?: bigint }): Promise<Receipt> {
  await rpc.call("anvil_impersonateAccount", [from]);
  const hash = await rpc.call<string>("eth_sendTransaction", [
    { from, ...(call.to ? { to: call.to } : {}), data: call.data, ...(call.value ? { value: toQuantity(call.value) } : {}), gas: toQuantity(call.gas ?? 15_000_000n) },
  ]);
  const receipt = await waitForReceipt(rpc, hash);
  if (receipt.status !== "0x1") throw new Error(`fork transaction reverted: ${hash}`);
  return receipt;
}

/** Sets an HTS balance. Reads it first so anvil has fetched the slot (a later lazy fetch would overwrite the write). */
export async function dealHts(rpc: JsonRpc, token: Address, holder: Address, accountNum: bigint, amount: bigint): Promise<void> {
  await rpc.call("eth_call", [{ to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [holder] }) }, "latest"]);
  await rpc.call("anvil_setStorageAt", [token, htsBalanceSlot(accountNum), pad(toHex(amount), { size: 32 })]);
}

/** Native balance in the fork's unit (weibar, as the relay reports balances). */
export async function setNativeBalance(rpc: JsonRpc, address: Address, weibar: bigint): Promise<void> {
  await rpc.call("anvil_setBalance", [address, toQuantity(weibar)]);
}

interface Artifact {
  abi: Abi;
  bytecode: { object: Hex };
}

export function readArtifact(root: string, file: string, name: string): Artifact {
  const path = join(root, "contracts", "out", file, `${name}.json`);
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Artifact;
  } catch {
    throw new Error(`missing ${path}: run npm run contracts:build`);
  }
}

export async function deployArtifact(rpc: JsonRpc, from: Address, artifact: Artifact, args: readonly unknown[]): Promise<Address> {
  const data = encodeDeployData({ abi: artifact.abi, bytecode: artifact.bytecode.object, args: args as never });
  const receipt = await sendAs(rpc, from, { data });
  if (!receipt.contractAddress) throw new Error("deployment returned no contract address");
  return getAddress(receipt.contractAddress);
}

const poolAbi = parseAbi([
  "function getReservesList() view returns (address[])",
  "function getReserveData(address) view returns ((uint256 configuration, uint128 liquidityIndex, uint128 variableBorrowIndex, uint128 currentLiquidityRate, uint128 currentVariableBorrowRate, uint128 currentStableBorrowRate, uint40 lastUpdateTimestamp, address aTokenAddress, address stableDebtTokenAddress, address variableDebtTokenAddress, address interestRateStrategyAddress, uint8 id))",
]);
const incentivesAbi = parseAbi(["function getIncentivesController() view returns (address)"]);

async function view<T>(rpc: JsonRpc, to: Address, data: Hex, decode: (raw: Hex) => T): Promise<T> {
  return decode(await rpc.call<Hex>("eth_call", [{ to, data }, "latest"]));
}

/**
 * Bonzo testnet's incentives controller rejects every aToken and debt token (CALLER_NOT_AUTHORIZED), so deposits and borrows revert on the
 * real network. On the fork it is replaced by code that accepts any call (a bare STOP), which turns `handleAction` into a no-op.
 */
export async function patchIncentivesControllers(rpc: JsonRpc, pool: Address): Promise<Address[]> {
  const reserves = await view(rpc, pool, encodeFunctionData({ abi: poolAbi, functionName: "getReservesList" }), (raw) =>
    decodeFunctionResult({ abi: poolAbi, functionName: "getReservesList", data: raw }),
  );
  const controllers = new Set<Address>();
  for (const asset of reserves) {
    const data = await view(rpc, pool, encodeFunctionData({ abi: poolAbi, functionName: "getReserveData", args: [asset] }), (raw) =>
      decodeFunctionResult({ abi: poolAbi, functionName: "getReserveData", data: raw }),
    );
    for (const token of [data.aTokenAddress, data.variableDebtTokenAddress, data.stableDebtTokenAddress]) {
      try {
        const controller = await view(rpc, token, encodeFunctionData({ abi: incentivesAbi, functionName: "getIncentivesController" }), (raw) =>
          decodeFunctionResult({ abi: incentivesAbi, functionName: "getIncentivesController", data: raw }),
        );
        if (BigInt(controller) !== 0n) controllers.add(getAddress(controller));
      } catch {
        // token without an incentives controller getter
      }
    }
  }
  for (const controller of controllers) await rpc.call("anvil_setCode", [controller, "0x00"]);
  return [...controllers];
}

const oracleAbi = parseAbi([
  "function owner() view returns (address)",
  "function setAssetSources(address[] assets, address[] sources)",
]);
const providerAbi = parseAbi(["function getPriceOracle() view returns (address)"]);

/** Points Bonzo's AaveOracle at the given sources, as its owner. Returns the oracle address. */
export async function setOracleSources(rpc: JsonRpc, provider: Address, sources: readonly (readonly [Address, Address])[]): Promise<Address> {
  const oracle = await view(rpc, provider, encodeFunctionData({ abi: providerAbi, functionName: "getPriceOracle" }), (raw) =>
    decodeFunctionResult({ abi: providerAbi, functionName: "getPriceOracle", data: raw }),
  );
  const owner = await view(rpc, oracle, encodeFunctionData({ abi: oracleAbi, functionName: "owner" }), (raw) =>
    decodeFunctionResult({ abi: oracleAbi, functionName: "owner", data: raw }),
  );
  await setNativeBalance(rpc, owner, 10n ** 21n);
  await sendAs(rpc, owner, {
    to: oracle,
    data: encodeFunctionData({ abi: oracleAbi, functionName: "setAssetSources", args: [sources.map(([a]) => a), sources.map(([, s]) => s)] }),
  });
  return getAddress(oracle);
}

const pairAbi = parseAbi(["function token0() view returns (address)", "function token1() view returns (address)", "function sync()"]);

/**
 * Sets a SaucerSwap V1 (Uniswap v2) pair's reserves by dealing its token balances and calling `sync()`. The testnet pools trade far from
 * market prices; aligning one with the oracle keeps swap-based strategies coherent on the fork.
 */
export async function setPairReserves(
  rpc: JsonRpc,
  mirrorUrl: string,
  pair: Address,
  reserves: Readonly<Record<string, bigint>>,
  caller: Address,
): Promise<void> {
  const pairNum = await accountNumFor(mirrorUrl, pair);
  for (const fn of ["token0", "token1"] as const) {
    const token = await view(rpc, pair, encodeFunctionData({ abi: pairAbi, functionName: fn }), (raw) => decodeFunctionResult({ abi: pairAbi, functionName: fn, data: raw }));
    const amount = reserves[token.toLowerCase()];
    if (amount === undefined) throw new Error(`no reserve given for ${token}`);
    await dealHts(rpc, getAddress(token), pair, pairNum, amount);
  }
  await sendAs(rpc, caller, { to: pair, data: encodeFunctionData({ abi: pairAbi, functionName: "sync" }) });
}
