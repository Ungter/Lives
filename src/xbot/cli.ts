// X bot CLI.
//   npm run xbot:parse -- "@bot if HBAR < 0.05, in 50"   parse a mention text with the grammar (no network, no database)
//   npm run xbot:once                                    poll mentions once and process them; replies are only logged (never posted)
import { pathToFileURL } from "node:url";
import { USAGE, parseCommand } from "./grammar.js";

async function once(): Promise<void> {
  // Heavy imports stay lazy: `parse` must work without a database or credentials.
  const { loadEnv } = await import("../config/env.js");
  const { migrate } = await import("../db/migrate.js");
  const { createRuntime } = await import("../services/runtime.js");
  const { buildXbot } = await import("../services/xbot.js");
  const env = loadEnv();
  const rt = await createRuntime({ env });
  try {
    await migrate(rt.db);
    const bot = buildXbot(rt, { noPosting: true });
    const summary = await bot.pollOnce();
    const followUps = await bot.pollFollowUps();
    process.stdout.write(`${JSON.stringify({ ...summary, followUps, posting: "dry-run (xbot:once never posts)", liveTx: env.LIVE_TX }, null, 2)}\n`);
  } finally {
    await rt.close();
  }
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === "parse") {
    const text = rest.join(" ");
    if (text.trim().length === 0) {
      process.stderr.write(`usage: npm run xbot:parse -- "<mention text>"\n${USAGE}\n`);
      return 2;
    }
    const result = parseCommand(text);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.ok ? 0 : 1;
  }
  if (cmd === "once") {
    await once();
    return 0;
  }
  process.stderr.write("usage: xbot:once | xbot:parse -- \"<mention text>\"\n");
  return 2;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`xbot failed: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
}
