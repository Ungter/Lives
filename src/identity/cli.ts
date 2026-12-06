// Identity CLI (N5): npm run identity -- <command>. See cli-core.ts for the commands.
// Nothing is sent unless LIVE_TX=1 and --dry is absent, and a live send must pass the identity-scoped policy engine; keys are never printed.
// Without a reachable database the CLI runs on an in-memory store and a mock HCS publisher (nothing persisted, nothing published).
import { pathToFileURL } from "node:url";
import { USAGE_TEXT, parseArgs, runCommand } from "./cli-core.js";

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const args = parseArgs(argv);
  if (!args.command) {
    process.stderr.write(USAGE_TEXT);
    return 2;
  }
  // Heavy imports stay lazy: `--help` and bad arguments must not need a database or the runtime.
  const { agentTopicFor, loadEnv } = await import("../config/env.js");
  const { createPool, isDatabaseReachable } = await import("../db/client.js");
  const { migrate } = await import("../db/migrate.js");
  const { createMockHcsPublisher } = await import("../hcs/mock.js");
  const { createRuntime } = await import("../services/runtime.js");
  const { buildIdentity } = await import("../services/identity.js");
  const { createMemoryIdentityStore } = await import("./store.js");
  const env = loadEnv();
  const db = createPool(env.DATABASE_URL, { connectionTimeoutMillis: 2_000 });
  const reachable = await isDatabaseReachable(db, 2_000);
  const rt = await createRuntime({ env, db, pgEvents: false, ...(reachable ? {} : { hcs: createMockHcsPublisher(agentTopicFor(env, env.NETWORK)) }) });
  try {
    if (reachable) await migrate(db);
    else process.stderr.write("database unreachable: using an in-memory store; nothing is persisted or published\n");
    const identity = buildIdentity(rt, reachable ? {} : { store: createMemoryIdentityStore() });
    return await runCommand(args, { identity, print: (v) => process.stdout.write(`${JSON.stringify(v, null, 2)}\n`) });
  } finally {
    await rt.close();
    await db.end().catch(() => undefined);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`identity failed: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
}
