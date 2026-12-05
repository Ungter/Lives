// Bonzo testnet on a local fork, made usable: the real LendingPool, tokens and SaucerSwap pools, with the three things testnet lacks
// supplied locally. (1) Prices: the AaveOracle gets settable feeds seeded from Chainlink's Hedera testnet answers. (2) Incentives: the
// controller that rejects every aToken call becomes a no-op. (3) DEX price: the SaucerSwap WHBAR/USDC pool, which trades far from the
// market on testnet, is set to the oracle price.
import { decodeFunctionResult, encodeFunctionData, formatUnits, getAddress, parseAbi, type Abi, type Address, type Hex } from "viem";
import { bonzoAddresses } from "../flash/bonzo.js";
import { routerAddress } from "../flash/quote.js";
import type { Env } from "../config/env.js";
import { createLogger, type Logger } from "../lib/log.js";
import type { HederaPublicClient } from "../lib/rpc.js";
import { CHAINLINK_FEEDS, createChainlinkPriceSource } from "../watcher/chainlink.js";
import { deployArtifact, patchIncentivesControllers, readArtifact, sendAs, setOracleSources, setPairReserves } from "./cheats.js";
import type { JsonRpc } from "./jsonrpc.js";

export const FORK_WHBAR = getAddress("0x0000000000000000000000000000000000003ad2");
export const FORK_USDC = getAddress("0x0000000000000000000000000000000000001549");

/** USD per side of the aligned WHBAR/USDC pool: deep enough that the demo's swaps barely move it. */
const POOL_DEPTH_USD = 50_000;
/** Reserves nothing in the demo uses still need a price: Bonzo values every reserve a borrower touches. */
const PLACEHOLDER_USD = 0.01;

export interface BonzoForkOptions {
  rpc: JsonRpc;
  client: HederaPublicClient;
  env: Env;
  mirrorUrl: string;
  /** Repository root (contracts/out). */
  root: string;
  /** Pays for the fork-only deployments. */
  deployer: Address;
  logger?: Logger;
}

export interface BonzoForkWorld {
  pool: Address;
  provider: Address;
  oracle: Address;
  router: Address;
  pair: Address;
  /** Settable feeds now used by the oracle. */
  feeds: { hbarUsd: Address; usdcUsd: Address; placeholder: Address };
  patchedControllers: Address[];
  hbarUsd(): number;
  /** Moves the market: the HBAR feed and the WHBAR/USDC pool, together. */
  setHbarUsd(price: number): Promise<void>;
}

const aggregatorAbi = parseAbi(["function setAnswer(int256 answer)"]);
const routerAbi = parseAbi(["function factory() view returns (address)"]);
const factoryAbi = parseAbi(["function getPair(address, address) view returns (address)"]);
const poolAbi = parseAbi(["function getReservesList() view returns (address[])"]);

const toAnswer = (usd: number): bigint => BigInt(Math.round(usd * 1e8));

async function read<T>(rpc: JsonRpc, to: Address, abi: Abi, functionName: string, args: readonly unknown[] = []): Promise<T> {
  const data = encodeFunctionData({ abi, functionName, args } as Parameters<typeof encodeFunctionData>[0]);
  const raw = await rpc.call<Hex>("eth_call", [{ to, data }, "latest"]);
  return decodeFunctionResult({ abi, functionName, data: raw } as Parameters<typeof decodeFunctionResult>[0]) as T;
}

export async function prepareBonzoFork(options: BonzoForkOptions): Promise<BonzoForkWorld> {
  const { rpc, client, env, mirrorUrl, root, deployer } = options;
  const logger = options.logger ?? createLogger("fork:bonzo");
  const { pool, addressesProvider: provider } = bonzoAddresses(env);
  const router = routerAddress(env);

  const patchedControllers = await patchIncentivesControllers(rpc, pool);
  logger.info("incentives controllers replaced with a no-op", { controllers: patchedControllers });

  // Seed prices from Chainlink's Hedera testnet feeds as the fork sees them (forked state, read through the agent's own source).
  const chainlink = createChainlinkPriceSource({ network: "testnet", rpc: client });
  const [hbar, usdc] = await Promise.all([chainlink.latest("HBAR/USD"), chainlink.latest("USDC/USD")]);
  let hbarUsd = hbar.price;
  const aggregator = readArtifact(root, "MockAggregator.sol", "MockAggregator");
  const feeds = {
    hbarUsd: await deployArtifact(rpc, deployer, aggregator, [8, "HBAR / USD (fork, seeded from Chainlink)", toAnswer(hbar.price)]),
    usdcUsd: await deployArtifact(rpc, deployer, aggregator, [8, "USDC / USD (fork, seeded from Chainlink)", toAnswer(usdc.price)]),
    placeholder: await deployArtifact(rpc, deployer, aggregator, [8, "placeholder for reserves the demo does not use", toAnswer(PLACEHOLDER_USD)]),
  };
  const reserves = await read<readonly Address[]>(rpc, pool, poolAbi, "getReservesList");
  const sourceOf = (asset: Address): Address =>
    asset.toLowerCase() === FORK_WHBAR.toLowerCase() ? feeds.hbarUsd : asset.toLowerCase() === FORK_USDC.toLowerCase() ? feeds.usdcUsd : feeds.placeholder;
  const oracle = await setOracleSources(rpc, provider, reserves.map((asset) => [asset, sourceOf(asset)] as const));
  logger.info("oracle sources set", { oracle, hbarUsd: hbar.price, usdcUsd: usdc.price, chainlinkHbar: CHAINLINK_FEEDS.testnet["HBAR/USD"]?.address });

  const factory = await read<Address>(rpc, router, routerAbi, "factory");
  const pair = getAddress(await read<Address>(rpc, factory, factoryAbi, "getPair", [FORK_WHBAR, FORK_USDC]));
  const alignPool = async (price: number) => {
    await setPairReserves(
      rpc,
      mirrorUrl,
      pair,
      {
        [FORK_USDC.toLowerCase()]: BigInt(POOL_DEPTH_USD) * 10n ** 6n,
        [FORK_WHBAR.toLowerCase()]: BigInt(Math.round((POOL_DEPTH_USD / price) * 1e8)),
      },
      deployer,
    );
  };
  await alignPool(hbarUsd);
  logger.info("SaucerSwap WHBAR/USDC pool set to the oracle price", { pair, hbarUsd, depthUsd: POOL_DEPTH_USD });

  return {
    pool,
    provider,
    oracle,
    router,
    pair,
    feeds,
    patchedControllers,
    hbarUsd: () => hbarUsd,
    async setHbarUsd(price) {
      await sendAs(rpc, deployer, { to: feeds.hbarUsd, data: encodeFunctionData({ abi: aggregatorAbi, functionName: "setAnswer", args: [toAnswer(price)] }) });
      await alignPool(price);
      logger.info("market moved", { from: hbarUsd, to: price, answer: formatUnits(toAnswer(price), 8) });
      hbarUsd = price;
    },
  };
}
