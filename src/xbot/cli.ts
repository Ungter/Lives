// X bot CLI.
//   npm run xbot:parse -- "@bot if HBAR < 0.05, in 50"   parse a mention text with the grammar (no network, no database)
//   npm run xbot:once                                    poll mentions once and process them; replies are only logged (never posted)
//   npm run xbot:auth [-- --print | --env-file=<path>]   log in as the bot account; saves X_USER_ACCESS_TOKEN / X_USER_REFRESH_TOKEN to .env
//   npm run xbot:sign -- <state>                         sign a profile "Trade from X" wallet challenge with the operator key (dev)
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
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

async function auth(args: readonly string[]): Promise<number> {
  const { loadEnv } = await import("../config/env.js");
  const { BotAuthError, authorizeBot, receiveCallback, upsertEnv } = await import("./auth.js");
  const { XApiError } = await import("./client.js");
  const env = loadEnv();
  const fail = (message: string, code = 1): number => {
    process.stderr.write(`xbot:auth: ${message}\n`);
    return code;
  };
  if (!env.X_CLIENT_ID) return fail("X_CLIENT_ID is not set (developer portal: your app, Keys and tokens, OAuth 2.0 Client ID)", 2);
  if (!env.X_REDIRECT_URI) return fail("X_REDIRECT_URI is not set (the callback URI in the app's User authentication settings)", 2);
  if (!env.X_BOT_USER_ID) process.stdout.write("note: X_BOT_USER_ID is not set, so any account you log in with is accepted (and saved as the bot)\n");
  const print = args.includes("--print");
  const envFile = resolve(args.find((a) => a.startsWith("--env-file="))?.slice("--env-file=".length) || ".env");
  const redirectUri = env.X_REDIRECT_URI;
  let result: Awaited<ReturnType<typeof authorizeBot>>;
  try {
    result = await authorizeBot({
      app: { clientId: env.X_CLIENT_ID, ...(env.X_CLIENT_SECRET ? { clientSecret: env.X_CLIENT_SECRET } : {}) },
      redirectUri,
      ...(env.X_BOT_USER_ID ? { botUserId: env.X_BOT_USER_ID } : {}),
      receive: (authorizeUrl, state) => receiveCallback({ authorizeUrl, state, redirectUri }),
    });
  } catch (err) {
    if (err instanceof BotAuthError) return fail(err.message);
    if (err instanceof XApiError) return fail(`${err.message}: ${err.body}`);
    throw err;
  }
  const who = `@${result.user.username ?? result.user.id} (id ${result.user.id})`;
  const values: Record<string, string> = {
    X_USER_ACCESS_TOKEN: result.accessToken,
    X_USER_REFRESH_TOKEN: result.refreshToken,
    ...(env.X_BOT_USER_ID ? {} : { X_BOT_USER_ID: result.user.id }),
  };
  if (print) {
    process.stdout.write(`\nAuthorized ${who}. Put these in your .env:\n${Object.entries(values).map(([k, v]) => `${k}=${v}`).join("\n")}\n`);
  } else {
    writeFileSync(envFile, upsertEnv(existsSync(envFile) ? readFileSync(envFile, "utf8") : "", values));
    process.stdout.write(`\nAuthorized ${who}; saved ${Object.keys(values).join(", ")} to ${envFile}.\n`);
  }
  process.stdout.write(
    [
      `Scopes: ${result.scopes.join(" ") || "(not reported)"}`,
      "The bot refreshes this pair on its own and keeps the rotated one in the database; run xbot:auth again only if it is revoked.",
      env.LIVE_TX && env.X_POSTING_ENABLED ? "Posting is ON (LIVE_TX=1, X_POSTING_ENABLED=1)." : "Posting stays off until X_POSTING_ENABLED=1 and LIVE_TX=1; replies are only logged.",
      "",
    ].join("\n"),
  );
  return 0;
}


/** Dev helper for the profile's "Trade from X" wallet step: signs a bind challenge with the operator key from .env. */
async function sign(args: readonly string[]): Promise<number> {
  const state = args.find((a) => !a.startsWith("-"));
  if (!state) {
    process.stderr.write("usage: npm run xbot:sign -- <state>   (the command is shown on the profile page)\n");
    return 2;
  }
  const { loadEnv, operatorFor } = await import("../config/env.js");
  const { createPool } = await import("../db/client.js");
  const { parseEcdsaKey } = await import("../lib/hedera.js");
  const env = loadEnv();
  const fail = (message: string): number => {
    process.stderr.write(`xbot:sign: ${message}\n`);
    return 1;
  };
  const operator = operatorFor(env, env.NETWORK);
  if (!operator) return fail(`no ${env.NETWORK} operator account and key in .env`);
  const db = createPool(env.DATABASE_URL);
  try {
    const { rows } = await db.query<{ message: string; expires_at: Date; wallet_bound_at: Date | null }>(
      "SELECT message, expires_at, wallet_bound_at FROM bind_challenges WHERE state = $1",
      [state],
    );
    const row = rows[0];
    if (!row) return fail("no link request with that state; start again on the profile page");
    if (row.wallet_bound_at) return fail("that link request already linked a wallet");
    if (row.expires_at.getTime() <= Date.now()) return fail("that link request expired; start again on the profile page");
    const signature = Buffer.from(parseEcdsaKey(operator.privateKeyHex).sign(Buffer.from(row.message, "utf8"))).toString("hex");
    process.stdout.write(`Account ID  ${operator.accountId}\nSignature   ${signature}\n`);
    return 0;
  } finally {
    await db.end();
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
  if (cmd === "auth") return auth(rest);
  if (cmd === "sign") return sign(rest);
  process.stderr.write("usage: xbot:once | xbot:auth [-- --print] | xbot:sign -- <state> | xbot:parse -- \"<mention text>\"\n");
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
