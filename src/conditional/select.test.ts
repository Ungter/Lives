import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { getCatalog } from "../catalog/index.js";
import { selectMechanism, type SelectInput } from "./select.js";

const mainnet = getCatalog("mainnet");
const testnet = getCatalog("testnet");
const pick = (over: Partial<SelectInput> & Pick<SelectInput, "spec">): SelectInput => ({ network: "mainnet", catalog: mainnet, ...over });

describe("selectMechanism: SODAX limit order vs watcher trigger", () => {
  const cases: { name: string; input: SelectInput; mechanism: string; reason: string }[] = [
    { name: "plain price entry on a SODAX asset on mainnet", input: pick({ spec: { pair: "HBAR/USD", op: "<" } }), mechanism: "sodax_limit", reason: "sodax_limit_order" },
    { name: "a SODAX hub token (SOL)", input: pick({ spec: { pair: "SOL/USD", op: "<" } }), mechanism: "sodax_limit", reason: "sodax_limit_order" },
    { name: "a tokenized stock (TSLA)", input: pick({ spec: { pair: "TSLA/USD", op: "<" } }), mechanism: "sodax_limit", reason: "sodax_limit_order" },
    { name: "breakout (>) cannot be a limit order", input: pick({ spec: { pair: "HBAR/USD", op: ">" } }), mechanism: "watcher", reason: "not_buy_below" },
    { name: "testnet", input: { network: "testnet", catalog: testnet, spec: { pair: "HBAR/USD", op: "<" } }, mechanism: "watcher", reason: "not_mainnet" },
    { name: "network and catalog disagree", input: { network: "mainnet", catalog: testnet, spec: { pair: "HBAR/USD", op: "<" } }, mechanism: "watcher", reason: "not_mainnet" },
    { name: "non-USD pair", input: pick({ spec: { pair: "HBAR/BTC", op: "<" } }), mechanism: "watcher", reason: "not_usd_pair" },
    { name: "unknown asset", input: pick({ spec: { pair: "NOPE/USD", op: "<" } }), mechanism: "watcher", reason: "unknown_asset" },
    { name: "asset not on SODAX", input: pick({ spec: { pair: "SAUCE/USD", op: "<" } }), mechanism: "watcher", reason: "not_sodax_asset" },
    { name: "the funding asset itself", input: pick({ spec: { pair: "USDC/USD", op: "<" } }), mechanism: "watcher", reason: "funding_asset" },
    { name: "a funding asset that is not on SODAX", input: pick({ spec: { pair: "HBAR/USD", op: "<" }, fundingAsset: "SAUCE" }), mechanism: "watcher", reason: "funding_not_sodax" },
    { name: "a funding asset missing from the catalog", input: pick({ spec: { pair: "HBAR/USD", op: "<" }, fundingAsset: "NOPE" }), mechanism: "watcher", reason: "funding_not_sodax" },
  ];
  for (const c of cases) {
    it(c.name, () => expect(selectMechanism(c.input)).toEqual({ mechanism: c.mechanism, reason: c.reason }));
  }

  it("is deterministic and equals an independent oracle over the whole input space", () => {
    const assets = [...mainnet.assets.map((a) => a.id), "NOPE"];
    const funding = ["USDC", "HBAR", "SAUCE", "NOPE"];
    fc.assert(
      fc.property(
        fc.constantFrom("mainnet" as const, "testnet" as const),
        fc.constantFrom("mainnet" as const, "testnet" as const),
        fc.constantFrom(...assets),
        fc.constantFrom("USD", "BTC", "HBAR"),
        fc.constantFrom("<" as const, ">" as const),
        fc.constantFrom(...funding),
        (network, catalogNetwork, asset, quote, op, fundingAsset) => {
          const catalog = catalogNetwork === "mainnet" ? mainnet : testnet;
          const input: SelectInput = { network, catalog, spec: { pair: `${asset}/${quote}`, op }, fundingAsset };
          const a = catalog.assets.find((x) => x.id === asset);
          const f = catalog.assets.find((x) => x.id === fundingAsset);
          const limit =
            network === "mainnet" && catalog.network === "mainnet" && quote === "USD" && op === "<" && a !== undefined && a.venues.includes("sodax") &&
            a.id !== fundingAsset && a.kind !== "stable" && f !== undefined && f.venues.includes("sodax");
          const out = selectMechanism(input);
          expect(out.mechanism).toBe(limit ? "sodax_limit" : "watcher");
          expect(selectMechanism(input)).toEqual(out);
        },
      ),
      { numRuns: 400 },
    );
  });
});
