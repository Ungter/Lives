// Read-only Bonzo Lend (Aave v2) client over viem eth_call.
import { getAddress, type Address } from "viem";
import type { Env } from "../config/env.js";
import { hederaIdToEvmAddress, toEvmAddress } from "../lib/rpc.js";
import type { BonzoAccountState } from "../shared/schemas.js";
import { addressesProviderAbi, dataProviderAbi, erc20Abi, lendingPoolAbi, priceOracleAbi } from "./abis.js";
import type { FlashDeps } from "./deps.js";
import { MAX_UINT256, parseReserveConfig, wadToDecimal, type ReserveConfig } from "./math.js";

/** Community-note IDs of Bonzo testnet (handoff.md); env.example holds the matching EVM addresses (verified on the mirror node). */
export const BONZO_TESTNET_IDS = {
  lendingPool: "0.0.4999355",
  addressesProvider: "0.0.4999346",
  dataProvider: "0.0.4999382",
} as const;

export interface BonzoAddresses {
  pool: Address;
  addressesProvider: Address;
  dataProvider: Address;
}

export function bonzoAddresses(env: Env): BonzoAddresses {
  return {
    pool: toEvmAddress(env.BONZO_LENDING_POOL_TESTNET ?? BONZO_TESTNET_IDS.lendingPool) as Address,
    addressesProvider: toEvmAddress(env.BONZO_ADDRESSES_PROVIDER_TESTNET ?? BONZO_TESTNET_IDS.addressesProvider) as Address,
    dataProvider: toEvmAddress(env.BONZO_DATA_PROVIDER_TESTNET ?? BONZO_TESTNET_IDS.dataProvider) as Address,
  };
}

export interface BonzoReserve extends ReserveConfig {
  symbol: string;
  address: Address;
  aToken: Address;
  variableDebtToken: Address;
  /** Aave `id` slot in the reserves list. */
  id: number;
}

export interface BonzoMarket {
  reserves: BonzoReserve[];
  /** FLASHLOAN_PREMIUM_TOTAL in bps (9 on testnet). */
  premiumBps: bigint;
  paused: boolean;
}

export interface UserAccountData {
  totalCollateralBase: bigint;
  totalDebtBase: bigint;
  availableBorrowsBase: bigint;
  /** Weighted liquidation threshold in bps (8000 = 80%). */
  liquidationThresholdBps: bigint;
  ltvBps: bigint;
  /** WAD; uint256.max when the account has no debt. */
  healthFactor: bigint;
}

/** Resolves a 0x address or Hedera account ID to the address Bonzo sees as msg.sender (the EVM alias when the account has one). */
export async function resolveAccountAddress(deps: Pick<FlashDeps, "mirror">, account: string): Promise<Address> {
  if (account.startsWith("0x")) return getAddress(account);
  try {
    const record = await deps.mirror.getAccount(account);
    if (record.evm_address) return getAddress(record.evm_address);
  } catch {
    // fall through to the long-zero form
  }
  return hederaIdToEvmAddress(account) as Address;
}

export async function readUserAccountData(deps: FlashDeps, account: Address): Promise<UserAccountData> {
  const { pool } = bonzoAddresses(deps.env);
  const [totalCollateralBase, totalDebtBase, availableBorrowsBase, liquidationThresholdBps, ltvBps, healthFactor] = await deps.rpc.readContract({
    address: pool,
    abi: lendingPoolAbi,
    functionName: "getUserAccountData",
    args: [account],
  });
  return { totalCollateralBase, totalDebtBase, availableBorrowsBase, liquidationThresholdBps, ltvBps, healthFactor };
}

/** getUserAccountData for an EVM address or Hedera ID (reads only). */
export async function readBonzoState(deps: FlashDeps, account: string): Promise<BonzoAccountState> {
  const address = await resolveAccountAddress(deps, account);
  const data = await readUserAccountData(deps, address);
  return {
    account: address,
    totalCollateralBase: data.totalCollateralBase.toString(),
    totalDebtBase: data.totalDebtBase.toString(),
    availableBorrowsBase: data.availableBorrowsBase.toString(),
    liquidationThreshold: Number(data.liquidationThresholdBps) / 10_000,
    ltv: Number(data.ltvBps) / 10_000,
    healthFactor: data.healthFactor >= MAX_UINT256 / 2n ? null : wadToDecimal(data.healthFactor),
  };
}

/** Reserve list via the DataProvider, per-reserve data via the pool, plus the flash premium and the pause flag. */
export async function readBonzoMarket(deps: FlashDeps): Promise<BonzoMarket> {
  const { pool, dataProvider } = bonzoAddresses(deps.env);
  const tokens = await deps.rpc.readContract({ address: dataProvider, abi: dataProviderAbi, functionName: "getAllReservesTokens" });
  const [premiumBps, paused, reserves] = await Promise.all([
    deps.rpc.readContract({ address: pool, abi: lendingPoolAbi, functionName: "FLASHLOAN_PREMIUM_TOTAL" }),
    deps.rpc.readContract({ address: pool, abi: lendingPoolAbi, functionName: "paused" }).catch(() => false),
    Promise.all(
      tokens.map(async (token): Promise<BonzoReserve> => {
        const data = await deps.rpc.readContract({ address: pool, abi: lendingPoolAbi, functionName: "getReserveData", args: [token.tokenAddress] });
        return {
          symbol: token.symbol,
          address: getAddress(token.tokenAddress),
          aToken: getAddress(data.aTokenAddress),
          variableDebtToken: getAddress(data.variableDebtTokenAddress),
          id: data.id,
          ...parseReserveConfig(data.configuration),
        };
      }),
    ),
  ]);
  return { reserves, premiumBps, paused };
}

/** Oracle prices (base currency, 18 dp or the oracle's own scale) for the given assets, from the AddressesProvider's price oracle. */
export async function readAssetPrices(deps: FlashDeps, assets: readonly Address[]): Promise<Map<Address, bigint>> {
  const { addressesProvider } = bonzoAddresses(deps.env);
  const oracle = await deps.rpc.readContract({ address: addressesProvider, abi: addressesProviderAbi, functionName: "getPriceOracle" });
  const prices = await Promise.all(
    assets.map((asset) => deps.rpc.readContract({ address: oracle, abi: priceOracleAbi, functionName: "getAssetPrice", args: [asset] })),
  );
  return new Map(assets.map((asset, i) => [asset, prices[i]!]));
}

export async function readTokenBalance(deps: FlashDeps, token: Address, holder: Address): Promise<bigint> {
  return deps.rpc.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [holder] });
}

/** Resolves a catalog asset key ("USDC", "HBAR", "WHBAR") to a Bonzo reserve; HBAR maps to WHBAR (Bonzo lends the wrapped token). */
export function findReserve(market: BonzoMarket, key: string): BonzoReserve | undefined {
  const upper = key.toUpperCase();
  const symbol = upper === "HBAR" ? "WHBAR" : upper;
  if (key.startsWith("0x")) return market.reserves.find((r) => r.address.toLowerCase() === key.toLowerCase());
  return market.reserves.find((r) => r.symbol.toUpperCase() === symbol);
}
