import { describe, expect, it } from "vitest";
import { getCatalog } from "../catalog/index.js";
import type { PriceSource, VenueAdapter } from "../shared/ports.js";
import type { PriceTick, QuoteRequest } from "../shared/schemas.js";
import { createDexUsdQuoter, dexPricedAssets, withDexPrices } from "./dex-prices.js";

const catalog = getCatalog("mainnet");

function adapter(id: "saucerswap_v1" | "saucerswap_v2", usdPerToken: Record<string, number> | Error): VenueAdapter & { requests: QuoteRequest[] } {
  const requests: QuoteRequest[] = [];
  return {
    id,
    networks: ["mainnet"],
    actions: ["swap"],
    executionKind: "evm",
    requests,
    quote: async (req) => {
      requests.push(req);
      if (usdPerToken instanceof Error) throw usdPerToken;
      const price = usdPerToken[req.assetIn!];
      if (price === undefined) throw new Error("no pool");
      const out = String(Math.round(price * 1e6));
      return { venue: id, action: "swap", assetIn: req.assetIn!, assetOut: "USDC", amountIn: req.amountIn, amountOut: out, minAmountOut: out, priceImpactBps: 0, route: [req.assetIn!, "USDC"] };
    },
    buildTx: async () => {
      throw new Error("unused");
    },
    exitRoute: async () => ({ venue: id, assets: [], maxSlippageBps: 0 }),
  };
}

const oracle = (known: Record<string, number>): PriceSource => ({
  latest: async (pair) => {
    const price = known[pair];
    if (price === undefined) throw new Error(`no Pyth feed configured for ${pair}`);
    return { pair, price, confidence: price / 1000, publishTime: 1, source: "chainlink" } satisfies PriceTick;
  },
  subscribe: () => () => undefined,
});

describe("DEX marks for HTS tokens without an oracle feed (mainnet)", () => {
  it("covers SAUCE and HBARX but not native HBAR, stables or stocks", () => {
    const assets = dexPricedAssets(catalog);
    expect(assets.has("SAUCE")).toBe(true);
    expect(assets.has("HBARX")).toBe(true);
    expect(assets.has("HBAR")).toBe(false);
    expect(assets.has("USDC")).toBe(false);
    expect([...assets].some((id) => catalog.assets.find((a) => a.id === id)?.kind === "stock")).toBe(false);
  });

  it("quotes one whole token into USDC on V1, falling back to V2 when V1 fails", async () => {
    const v1 = adapter("saucerswap_v1", new Error("rate-limited"));
    const v2 = adapter("saucerswap_v2", { SAUCE: 0.012 });
    const quote = createDexUsdQuoter(() => [v1, v2], catalog);
    expect(await quote("SAUCE")).toBeCloseTo(0.012, 9);
    expect(v1.requests[0]).toMatchObject({ assetIn: "SAUCE", assetOut: "USDC", amountIn: "1000000" }); // SAUCE has 6 decimals
    await expect(createDexUsdQuoter(() => [adapter("saucerswap_v1", {})], catalog)("SAUCE")).rejects.toThrow(/no DEX price for SAUCE: saucerswap_v1: no pool/);
  });

  it("asks the oracle first and only marks the uncovered tokens on SaucerSwap", async () => {
    const v1 = adapter("saucerswap_v1", { SAUCE: 0.012, WHBAR: 0.9 });
    const prices = withDexPrices(oracle({ "HBAR/USD": 0.05, "WHBAR/USD": 0.05 }), { catalog, venues: () => [v1] });
    expect(await prices.latest("SAUCE/USD")).toMatchObject({ price: 0.012, source: "saucerswap", confidence: 0 });
    expect(await prices.latest("WHBAR/USD")).toMatchObject({ price: 0.05, source: "chainlink" });
    expect(await prices.latest("HBAR/USD")).toMatchObject({ price: 0.05 });
    expect(v1.requests.map((r) => r.assetIn)).toEqual(["SAUCE"]);
  });
});
