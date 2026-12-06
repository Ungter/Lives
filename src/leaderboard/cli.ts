// Leaderboard CLI (N11). Read-only.
//   npm run leaderboard                                        local hcs_messages index (dry-run and dev)
//   npm run leaderboard -- --source=mirror --topic 0.0.123     live HCS over the mirror node (read-only), repeat --topic for take topics
// Flags: --network testnet|mainnet, --json, --verify-txs (mirror: cross-check transaction ids), --authors <file.json> (post id -> handle),
//        --price HBAR=0.09 (USD price of a non-stable asset, repeatable)
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { closePool, getPool } from "../db/client.js";

export const USAGE = [
  "usage: npm run leaderboard -- [--source=local|mirror] [--topic <0.0.n>]... [--network testnet|mainnet] [--json] [--verify-txs]",
  "                              [--authors <file.json>] [--price ASSET=USD]... [--help]",
  "  Read-only. Ranks takes from the local hcs_messages index (default) or from live HCS over the mirror node.",
  "  --source       local (hcs_messages index, dry-run and dev) or mirror (read-only mirror node)",
  "  --topic        HCS topic id of a take (mirror source; repeatable)",
  "  --network      testnet or mainnet (default: NETWORK)",
  "  --json         print JSON instead of the table",
  "  --verify-txs   mirror: cross-check transaction ids",
  "  --authors      JSON file mapping post id to handle",
  "  --price        USD price of a non-stable asset, e.g. HBAR=0.09 (repeatable)",
  "  -h, --help     print this help and exit",
].join("\n");

import { loadEnv } from "../config/env.js";
import { mirrorClientFor } from "../lib/mirror.js";
import { NetworkSchema } from "../shared/schemas.js";
import { renderLeaderboard } from "./format.js";
import { createLeaderboardService } from "./service.js";

export async function main(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      source: { type: "string", default: "local" },
      topic: { type: "string", multiple: true },
      network: { type: "string" },
      json: { type: "boolean", default: false },
      "verify-txs": { type: "boolean", default: false },
      authors: { type: "string" },
price: { type: "string", multiple: true },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    if (values.help) {
      console.log(USAGE);
      return;
    }
  const source = values.source;
  if (source !== "local" && source !== "mirror") throw new Error(`--source must be local or mirror, got ${source}`);
  const env = loadEnv();
  const network = values.network ? NetworkSchema.parse(values.network) : env.NETWORK;
  const prices: Record<string, number> = {};
  for (const p of values.price ?? []) {
    const [asset, value] = p.split("=");
    const n = Number(value);
    if (!asset || !Number.isFinite(n) || n < 0) throw new Error(`--price expects ASSET=USD, got ${p}`);
    prices[asset] = n;
  }
  const handles = values.authors ? (JSON.parse(await readFile(values.authors, "utf8")) as Record<string, string>) : undefined;
  const service = createLeaderboardService({
    env,
    network,
    ...(source === "local" ? { db: getPool() } : {}),
    mirrorFor: (n) => mirrorClientFor(env, n),
    prices,
    ...(handles ? { handles } : {}),
  });
  try {
    const board = await service.compute({ network, source, topics: values.topic ?? [], verifyTxs: values["verify-txs"] });
    console.log(values.json ? JSON.stringify(board, null, 2) : renderLeaderboard(board));
  } finally {
    await closePool();
  }
}

const isMain = process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`leaderboard failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
