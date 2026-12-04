// Test fixtures shared by the lane-B test suites (policy, tools, executor): catalog, fake prices, profile.
// Not imported by production code.
import { hederaIdToEvmAddress } from "../lib/rpc.js";
import type { Clock, PriceSource } from "../shared/ports.js";
import { ProfileSchema, type Catalog, type CatalogAsset, type Network, type PriceTick, type Profile } from "../shared/schemas.js";

export const FIXTURE_ROUTER = "0x0000000000000000000000000000000000004b40"; // 0.0.19264 (SaucerSwap V1 router, testnet)
export const FIXTURE_VAULT = "0x00000000000000000000000000000000000000a1";
export const FIXTURE_OPERATOR = "0x00000000000000000000000000000000000000b2";

const asset = (a: Partial<CatalogAsset> & Pick<CatalogAsset, "id" | "symbol" | "kind" | "decimals">): CatalogAsset => ({
  name: a.symbol,
  networks: ["testnet", "mainnet"],
  tokenIds: {},
  evmAddresses: {},
  venues: [],
  minRiskDial: 0,
  tags: [],
  ...a,
});

export function fixtureCatalog(network: Network = "testnet"): Catalog {
  return {
    network,
    assets: [
      asset({ id: "HBAR", symbol: "HBAR", kind: "native", decimals: 8, venues: ["saucerswap_v1", "saucerswap_v2", "stader"] }),
      asset({ id: "WHBAR", symbol: "WHBAR", kind: "hts", decimals: 8, tokenIds: { testnet: "0.0.15058", mainnet: "0.0.1456986" } }),
      asset({ id: "USDC", symbol: "USDC", kind: "stable", decimals: 6, tokenIds: { testnet: "0.0.5449", mainnet: "0.0.456858" } }),
      asset({ id: "SAUCE", symbol: "SAUCE", kind: "hts", decimals: 6, tokenIds: { testnet: "0.0.1183558", mainnet: "0.0.731861" } }),
      asset({ id: "HBARX", symbol: "HBARX", kind: "lst", decimals: 8, tokenIds: { mainnet: "0.0.834116" }, minRiskDial: 1, networks: ["mainnet"] }),
    ],
  };
}

/** EVM (long-zero) address of a fixture token. */
export function tokenAddress(catalog: Catalog, id: string, network: Network = catalog.network): string {
  const a = catalog.assets.find((x) => x.id === id);
  const hts = a?.tokenIds[network];
  if (!hts) throw new Error(`fixture asset ${id} has no token on ${network}`);
  return hederaIdToEvmAddress(hts);
}

export const FIXTURE_PRICES: Record<string, number> = { "HBAR/USD": 0.2, "WHBAR/USD": 0.2, "USDC/USD": 1, "SAUCE/USD": 0.05, "HBARX/USD": 0.25 };

export function fakePrices(clock: Clock, prices: Record<string, number> = FIXTURE_PRICES): PriceSource & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async latest(pair): Promise<PriceTick> {
      calls.push(pair);
      const price = prices[pair];
      if (price === undefined) throw new Error(`no price for ${pair}`);
      return { pair, price, confidence: 0, publishTime: Math.floor(clock.now() / 1000), source: "mock" };
    },
    subscribe: () => () => undefined,
  };
}

export function testProfile(overrides: Record<string, unknown> = {}): Profile {
  const { caps, ...rest } = overrides;
  return ProfileSchema.parse({ userId: "tester", riskDial: 3, ...rest, caps: { perTxUsd: 250, perDayUsd: 500, perTakeUsd: 400, ...(caps as object | undefined) } });
}
