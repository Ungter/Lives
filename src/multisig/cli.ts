// Multisig owner CLI (N8).
//   npm run multisig -- create --threshold 2 --keys <pub1,pub2,pub3> --dry
//   npm run multisig -- propose set-limits --token 0.0.456858 --per-tx 1000000 --per-day 5000000 --owner 0.0.123 --dry
//   npm run multisig -- status <scheduleId|approvalId>
//   npm run multisig -- sign <approvalId> --signer 0.0.456
// Nothing is sent unless LIVE_TX=1 and --dry is absent; no private key is read or printed (the key holders sign in their own wallets).
import { pathToFileURL } from "node:url";
import { USAGE_TEXT, parseArgs, runCommand, type CliContext } from "./cli-core.js";

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const args = parseArgs(argv);
  if (!args.command) {
    process.stderr.write(USAGE_TEXT);
    return 2;
  }
  const { loadEnv } = await import("../config/env.js");
  const env = loadEnv();
  let close: (() => Promise<void>) | undefined;
  const ctx: CliContext = {
    env,
    network: env.NETWORK,
    print: (v) => process.stdout.write(`${JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x), 2)}\n`),
    // Heavy imports stay lazy: `create` and `propose --dry` must not need a database.
    service: async () => {
      const { migrate } = await import("../db/migrate.js");
      const { createRuntime } = await import("../services/runtime.js");
      const { buildMultisig } = await import("../services/multisig.js");
      const rt = await createRuntime({ env });
      close = () => rt.close();
      await migrate(rt.db);
      return buildMultisig(rt).service;
    },
  };
  try {
    return await runCommand(args, ctx);
  } finally {
    await close?.();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`multisig failed: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
}
