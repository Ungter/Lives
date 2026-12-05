// Regenerates src/catalog/sodax-stocks.ts from the SODAX SDK registry (read-only; no keys, no transactions).
// Usage: npm run stocks:refresh [-- --pyth] [-- --check]
//   --pyth   also look up each ticker's Pyth Hermes equity feed (public REST) and store it
//   --check  print a diff summary and exit 1 when the file is out of date (writes nothing)
import { readFileSync, writeFileSync } from "node:fs";
import { discoverSodaxStocks, lookupPythEquityFeed, renderStocksModule } from "../../src/stocks/discover.js";
import { SODAX_STOCKS } from "../../src/catalog/sodax-stocks.js";

const target = new URL("../../src/catalog/sodax-stocks.ts", import.meta.url);
const withPyth = process.argv.includes("--pyth");
const check = process.argv.includes("--check");

const stocks = await discoverSodaxStocks();
const previous = new Map(SODAX_STOCKS.map((s) => [s.id, s]));
for (const s of stocks) {
  const known = previous.get(s.id)?.pythFeedId;
  if (withPyth) {
    try {
      const feed = await lookupPythEquityFeed(s.id, { hermesUrl: process.env.PYTH_HERMES_URL });
      if (feed) s.pythFeedId = feed;
    } catch (err) {
      console.warn(`pyth lookup failed for ${s.id}: ${String(err).split("\n")[0]}`);
    }
  }
  if (!s.pythFeedId && known) s.pythFeedId = known;
}
const next = renderStocksModule(stocks);
const current = readFileSync(target, "utf8");
const added = stocks.filter((s) => !previous.has(s.id)).map((s) => s.id);
const removed = [...previous.keys()].filter((id) => !stocks.some((s) => s.id === id));
console.log(`${stocks.length} tokenized stocks on SODAX/Hedera (+${added.length} new, -${removed.length} gone)${added.length ? ` new: ${added.join(", ")}` : ""}${removed.length ? ` gone: ${removed.join(", ")}` : ""}`);
if (check) process.exit(next === current ? 0 : 1);
if (next !== current) writeFileSync(target, next);
console.log(next === current ? "src/catalog/sodax-stocks.ts is up to date" : "wrote src/catalog/sodax-stocks.ts");
