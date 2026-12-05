// Approval CLI (N7).
//   npm run approvals -- list [--status=pending|executed|expired|deleted|rejected] [--take=<takeId>]
//   npm run approvals -- show <id>
//   npm run approvals -- sign <id> [--dry] [--preview]     sign the ScheduleSign with the testnet borrower key (stand-in owner)
//   npm run approvals -- reject <id> [--dry]               ScheduleDelete (operator = admin key)
//   npm run approvals -- sync                              refresh pending approvals, resume resolved sagas
// Nothing is sent unless LIVE_TX=1 and --dry is absent; the key never leaves this process and is never printed.
import { pathToFileURL } from "node:url";
import { USAGE_TEXT, parseArgs, runCommand } from "./cli-core.js";

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const args = parseArgs(argv);
  if (!args.command) {
    process.stderr.write(USAGE_TEXT);
    return 2;
  }
  // Heavy imports stay lazy: `--help` and bad arguments must not need a database.
  const { loadEnv } = await import("../config/env.js");
  const { migrate } = await import("../db/migrate.js");
  const { createRuntime } = await import("../services/runtime.js");
  const env = loadEnv();
  const rt = await createRuntime({ env });
  try {
    await migrate(rt.db);
    return await runCommand(args, { approvals: rt.approvals, env: rt.env, network: rt.network, print: (v) => process.stdout.write(`${JSON.stringify(v, null, 2)}\n`) });
  } finally {
    await rt.close();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`approvals failed: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
}
