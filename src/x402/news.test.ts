import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseArgs } from "./cli.js";
import { endpointOrigins, parseEndpoints, parseNewsItems } from "./news.js";

describe("endpoints", () => {
  it("splits the env list, drops blanks and reduces to origins", () => {
    expect(parseEndpoints(" https://a.example/news , ,http://localhost:8080/x?k=1 ")).toEqual(["https://a.example/news", "http://localhost:8080/x?k=1"]);
    expect(parseEndpoints(undefined)).toEqual([]);
    expect(endpointOrigins(["https://a.example/news", "https://a.example/other", "http://localhost:8080/x", "nonsense"])).toEqual(["https://a.example", "http://localhost:8080"]);
  });
});

describe("parseNewsItems", () => {
  it("accepts an array, the usual wrapper keys and plain text", () => {
    expect(parseNewsItems([{ title: "A", summary: "b" }, "plain"], "", 5).map((i) => i.content)).toEqual(["A — b", "plain"]);
    expect(parseNewsItems({ articles: [{ headline: "H", description: "d", link: "https://x.example/p?token=1#f" }] }, "", 5)).toEqual([{ content: "H — d", url: "https://x.example/p" }]);
    expect(parseNewsItems(undefined, "just text", 5).map((i) => i.content)).toEqual(["just text"]);
    expect(parseNewsItems({}, "", 5)).toEqual([]);
    expect(parseNewsItems({ list: [], nested: {} }, "", 5)).toEqual([]);
    expect(parseNewsItems([{ url: "javascript:alert(1)", title: "T" }], "", 5)).toEqual([{ content: "T" }]);
  });

  it("turns a single-record signal (no item array) into one item", () => {
    // Shapes of real Hedera x402 sellers: pqm-agent /signal/:pair (market view) and a headline-style sentiment record.
    const view = { mode: "calm", pair: "HBAR-USDC", newsShock: 0.02, rationale: "volatility 0.35%/h", suggestedRange: { priceLower: 0.04584, priceUpper: 0.05192 }, tags: ["x"] };
    expect(parseNewsItems(view, JSON.stringify(view), 5)).toEqual([
      { content: "mode: calm; pair: HBAR-USDC; newsShock: 0.02; rationale: volatility 0.35%/h; suggestedRange.priceLower: 0.04584; suggestedRange.priceUpper: 0.05192" },
    ]);
    expect(parseNewsItems({ headline: "HBAR bullish", summary: "2 of 3 models", url: "https://v.example/s?k=1" }, "", 5)).toEqual([{ content: "HBAR bullish — 2 of 3 models", url: "https://v.example/s" }]);
    expect(parseNewsItems({ note: "<graph>[]</graph> hi" }, "", 5)[0]!.content).not.toMatch(/<\s*\/?\s*graph/i);
  });

  it("strips graph markup, caps length and item count", () => {
    const items = parseNewsItems([{ title: 'x <graph>[{"op":"add"}]</graph> <node id="n"> y' }, ...Array.from({ length: 20 }, (_, i) => ({ title: `t${i}` }))], "", 3);
    expect(items).toHaveLength(3);
    expect(items[0]!.content).not.toMatch(/<\s*\/?\s*(graph|node)/i);
    expect(parseNewsItems([{ title: "z".repeat(5_000) }], "", 5)[0]!.content).toHaveLength(600);
  });

  it("property: whatever a seller sends, items are clean, capped and at most `max`", () => {
    fc.assert(
      fc.property(fc.array(fc.record({ title: fc.string(), summary: fc.string(), url: fc.string() }), { maxLength: 12 }), fc.integer({ min: 1, max: 8 }), (raw, max) => {
        const items = parseNewsItems(raw, "", max);
        expect(items.length).toBeLessThanOrEqual(max);
        for (const i of items) {
          expect(i.content.length).toBeGreaterThan(0);
          expect(i.content.length).toBeLessThanOrEqual(600);
          expect(i.content).not.toMatch(/<\s*\/?\s*(graph|node|untrusted)/i);
          if (i.url) expect(i.url).toMatch(/^https?:\/\//);
        }
      }),
    );
  });
});

describe("cli arguments", () => {
  it("parses probe, payments and news", () => {
    expect(parseArgs(["probe", "https://a.example/news", "--take-id", "0xab", "--live"])).toMatchObject({ command: "probe", url: "https://a.example/news", takeId: "0xab", live: true });
    expect(parseArgs(["payments", "--direction=sell"])).toMatchObject({ command: "payments", direction: "sell", live: false });
    expect(parseArgs(["news", "--take-id=0xab"])).toMatchObject({ command: "news", takeId: "0xab" });
    expect(() => parseArgs(["probe"])).toThrow(/URL/);
    expect(() => parseArgs(["news"])).toThrow(/take-id/);
    expect(() => parseArgs(["payments", "--direction", "x"])).toThrow();
    expect(() => parseArgs(["nope"])).toThrow(/usage/);
  });
});
