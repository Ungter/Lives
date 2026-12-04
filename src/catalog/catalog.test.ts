import { describe, expect, it } from "vitest";
import { parseEnv } from "../config/env.js";
import { createMirrorClient } from "../lib/mirror.js";
import { resolveNetwork } from "../config/networks.js";
import { CatalogSchema } from "../shared/schemas.js";
import { createBm25, tokenize } from "./bm25.js";
import { ALL_ASSETS, ASSET_VERIFICATION, assetEvmAddress, assetIdEnum, assetTokenId, findAsset, getCatalog, isVerified, searchCatalog, venueMinimumUsd } from "./index.js";

describe("getCatalog", () => {
  it("testnet has HBAR, WHBAR, SAUCE and USDC with the confirmed IDs and decimals", () => {
    const c = getCatalog("testnet");
    expect(CatalogSchema.safeParse(c).success).toBe(true);
    const get = (id: string) => findAsset(c, id)!;
    expect(get("HBAR").decimals).toBe(8);
    expect(get("WHBAR")).toMatchObject({ decimals: 8 });
    expect(assetTokenId(get("WHBAR"), "testnet")).toBe("0.0.15058");
    expect(assetTokenId(get("SAUCE"), "testnet")).toBe("0.0.1183558");
    expect(get("SAUCE").decimals).toBe(6);
    expect(assetTokenId(get("USDC"), "testnet")).toBe("0.0.5449");
    expect(get("USDC").decimals).toBe(6);
    expect(get("USDC").kind).toBe("stable");
  });

  it("mainnet has HBAR, USDC 0.0.456858, HBARX and SAUCE", () => {
    const c = getCatalog("mainnet");
    expect(assetTokenId(findAsset(c, "USDC")!, "mainnet")).toBe("0.0.456858");
    expect(findAsset(c, "HBARX")).toMatchObject({ kind: "lst", decimals: 8 });
    expect(assetTokenId(findAsset(c, "SAUCE")!, "mainnet")).toBe("0.0.731861");
    expect(findAsset(c, "TSLA")?.kind).toBe("stock");
  });

  it("omits assets and venues absent from the network matrix (PROPOSAL 11)", () => {
    const testnet = getCatalog("testnet");
    expect(findAsset(testnet, "HBARX")).toBeUndefined();
    expect(findAsset(testnet, "TSLA")).toBeUndefined();
    for (const a of testnet.assets) {
      expect(a.venues).not.toContain("stader");
      expect(a.venues).not.toContain("sodax");
    }
    const mainnet = getCatalog("mainnet");
    for (const a of mainnet.assets) expect(a.venues).not.toContain("bonzo");
    expect(findAsset(testnet, "HBAR")!.venues).toContain("bonzo");
    expect(findAsset(mainnet, "HBAR")!.venues).toEqual(expect.arrayContaining(["stader", "sodax", "saucerswap_v1", "saucerswap_v2"]));
  });

  it("every non-native asset has a token ID for the network, a unique key and a factor tag", () => {
    for (const network of ["testnet", "mainnet"] as const) {
      const c = getCatalog(network);
      const ids = c.assets.map((a) => a.id);
      expect(new Set(ids).size).toBe(ids.length);
      for (const a of c.assets) {
        expect(a.tags.length).toBeGreaterThan(0);
        if (a.kind !== "native") expect(assetTokenId(a, network)).toBeDefined();
      }
    }
  });

  it("every asset's verification status is recorded", () => {
    for (const a of ALL_ASSETS) {
      for (const network of a.networks) expect(isVerified(a.id, network), `${a.id} on ${network}`).toBe(true);
      expect(ASSET_VERIFICATION[a.id]).toBeDefined();
    }
  });

  it("returns copies that callers cannot use to corrupt the allowlist", () => {
    const c = getCatalog("testnet");
    c.assets.length = 0;
    expect(getCatalog("testnet").assets.length).toBeGreaterThan(0);
  });

  it("derives EVM addresses from token IDs and none for native HBAR", () => {
    const c = getCatalog("testnet");
    expect(assetEvmAddress(findAsset(c, "HBAR")!, "testnet")).toBeUndefined();
    expect(assetEvmAddress(findAsset(c, "WHBAR")!, "testnet")?.toLowerCase()).toBe("0x0000000000000000000000000000000000003ad2");
  });

  it("assetIdEnum accepts only catalog keys", () => {
    const e = assetIdEnum(getCatalog("testnet"));
    expect(e.safeParse("SAUCE").success).toBe(true);
    expect(e.safeParse("DOGE").success).toBe(false);
    expect(e.safeParse("TSLA").success).toBe(false);
  });

  it("venue minimums rank stock swaps above plain swaps", () => {
    expect(venueMinimumUsd("sodax", "stock")).toBeGreaterThan(venueMinimumUsd("saucerswap_v2", "hts"));
  });
});

describe("searchCatalog (BM25)", () => {
  it("finds assets by symbol, name and tag", () => {
    expect(searchCatalog("mainnet", "SAUCE")[0]?.id).toBe("SAUCE");
    expect(searchCatalog("mainnet", "liquid staking")[0]?.id).toBe("HBARX");
    expect(searchCatalog("mainnet", "bitcoin")[0]?.id).toBe("BTC");
    expect(searchCatalog("mainnet", "tesla stock")[0]?.id).toBe("TSLA");
    expect(searchCatalog("mainnet", "gold")[0]?.id).toBe("GLD");
    expect(searchCatalog("testnet", "stablecoin")[0]?.id).toBe("USDC");
  });

  it("respects the network allowlist and the limit", () => {
    expect(searchCatalog("testnet", "tesla").length).toBe(0);
    expect(searchCatalog("mainnet", "hedera", 3).length).toBeLessThanOrEqual(3);
    expect(searchCatalog("mainnet", "").length).toBe(0);
    expect(searchCatalog("mainnet", "zzzzzz-no-such-thing").length).toBe(0);
  });

  it("does not retrieve off-topic names (keyword match only)", () => {
    const ids = searchCatalog("mainnet", "apple pie recipe").map((a) => a.id);
    expect(ids).toEqual(["AAPL"]);
  });
});

describe("bm25", () => {
  it("ranks rarer terms higher and normalizes by length", () => {
    const idx = createBm25([
      { item: "a", fields: [{ text: "stable stable coin dollar" }] },
      { item: "b", fields: [{ text: "volatile coin of the realm and many other long words here" }] },
      { item: "c", fields: [{ text: "coin" }] },
    ]);
    const hits = idx.search("stable coin");
    expect(hits[0]?.item).toBe("a");
    expect(hits.map((h) => h.item)).toContain("c");
    expect(idx.search("nothing")).toEqual([]);
  });

  it("tokenizes lowercase alphanumerics and drops stop words", () => {
    expect(tokenize("The S&P 500 of Apple")).toEqual(["500", "apple"]);
  });
});

describe.skipIf(process.env.LIVE_READ !== "1")("live: catalog IDs and decimals against the mirror node", () => {
  for (const network of ["testnet", "mainnet"] as const) {
    it(`${network} tokens match the mirror node`, async () => {
      const env = parseEnv({});
      const mirror = createMirrorClient(resolveNetwork(env, network).mirrorUrl);
      for (const asset of getCatalog(network).assets) {
        const tokenId = assetTokenId(asset, network);
        if (!tokenId) continue;
        const token = await mirror.getToken(tokenId);
        expect(token.decimals, `${asset.id} decimals`).toBe(asset.decimals);
        expect(token.symbol.toUpperCase(), `${asset.id} symbol`).toBe(asset.symbol);
        expect(token.deleted).not.toBe(true);
      }
    }, 120_000);
  }
});
