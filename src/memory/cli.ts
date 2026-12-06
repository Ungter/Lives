// `npm run memory:consolidate [-- --dry] [--user=<id>] [--day=YYYY-MM-DD]`: runs the nightly consolidation for one user now and
// prints the diff git-style. --dry computes the diff and writes nothing (no rows, memories or HCS). Without LIVE_TX=1 the MEMORY_DIFF
// record is a dry-run HCS message (nothing is sent to Hedera).
import { pathToFileURL } from "node:url";
import { loadEnv } from "../config/env.js";
import { closePool, getPool } from "../db/client.js";
import { migrate } from "../db/migrate.js";
import { createHcsPublisherFromEnv } from "../hcs/index.js";

export const USAGE = [
  "usage: npm run memory:consolidate -- [--dry] [--user=<id>] [--day=YYYY-MM-DD] [--help]",
  "  Runs the nightly memory consolidation for one user now and prints the diff git-style.",
  "  --dry          compute the diff and write nothing (no rows, memories or HCS)",
  "  --user=<id>    user to consolidate (default: default)",
  "  --day=<date>   day to consolidate (default: today, UTC)",
  "  -h, --help     print this help and exit",
  "Without LIVE_TX=1 the MEMORY_DIFF record is a dry-run HCS message (nothing is sent to Hedera).",
].join("\n");

import { createLlmClient, createOpenRouterEmbeddings } from "../llm/index.js";
import { createLogger } from "../lib/log.js";
import { consolidate } from "./consolidate.js";

export interface CliArgs {
  dry: boolean;
  help?: boolean;
  user: string;
  day?: string;
}

export function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = { dry: false, user: "default" };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const value = (name: string): string => {
      if (arg.startsWith(`--${name}=`)) return arg.slice(name.length + 3);
      const next = argv[++i];
      if (next === undefined || next.startsWith("--")) throw new Error(`--${name} needs a value`);
      return next;
    };
    if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg === "--dry") args.dry = true;
    else if (arg === "--user" || arg.startsWith("--user=")) args.user = value("user");
    else if (arg === "--day" || arg.startsWith("--day=")) args.day = value("day");
    else throw new Error(`unknown argument "${arg}" (usage: memory:consolidate [--dry] [--user=<id>] [--day=YYYY-MM-DD])`);
  }
  return args;
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const args = parseArgs(argv);
    if (args.help) {
      process.stdout.write(`${USAGE}\n`);
      return;
    }
  const env = loadEnv();
  const db = getPool();
  try {
    await migrate(db);
    const outcome = await consolidate(
      {
        db,
        llm: createLlmClient({ env }),
        hcs: createHcsPublisherFromEnv(env, { db, logger: createLogger("hcs") }),
        ...(args.dry || !env.OPENROUTER_API_KEY ? {} : { embeddings: createOpenRouterEmbeddings(env) }),
        logger: createLogger("consolidate"),
      },
      { userId: args.user, ...(args.day ? { day: args.day } : {}), dry: args.dry },
    );
    process.stdout.write(`${outcome.status}: user ${outcome.userId}, day ${outcome.day}${outcome.hash ? `, ${outcome.hash}` : ""}\n`);
    if (outcome.rendered) process.stdout.write(`${outcome.rendered}\n`);
    if (outcome.status === "no_activity") process.stdout.write("nothing to consolidate: no closed takes or user corrections that day\n");
  } finally {
    await closePool();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    process.loadEnvFile();
  } catch {
    // no .env: use the process environment
  }
  main().catch((err: unknown) => {
    process.stderr.write(`memory:consolidate failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
