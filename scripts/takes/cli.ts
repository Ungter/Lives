// Conditional takes CLI (runs the API in-process, so validation, policy and dry-run rules are exactly the HTTP ones).
//   npm run takes:arm -- --asset HBAR --op "<" --price 0.05 --amount 50 [--expires 2026-01-01T00:00:00Z] [--text "..."] [--pair HBAR/USD]
//   npm run takes:armed
//   npm run takes:cancel -- <takeId>
// Needs DATABASE_URL (migrations are applied first). LIVE_TX stays 0 unless the environment says otherwise; nothing is sent either way
// until a take fires, and then only through the executor's dry-run/LIVE_TX gate.
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { createApi } from "../../src/api/index.js";
import { loadEnv } from "../../src/config/env.js";
import { migrate } from "../../src/db/migrate.js";
import { buildApiDeps } from "../../src/services/api.js";
import { createRuntime } from "../../src/services/runtime.js";

type Json = Record<string, unknown>;

export function parseArmArgs(argv: readonly string[]): Json {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      asset: { type: "string" },
      pair: { type: "string" },
      op: { type: "string" },
      price: { type: "string" },
      amount: { type: "string" },
      expires: { type: "string" },
      text: { type: "string" },
    },
  });
  const body: Json = { op: values.op, price: Number(values.price), amountUsd: Number(values.amount) };
  if (values.asset) body.asset = values.asset;
  if (values.pair) body.pair = values.pair;
  if (values.expires) body.expiresAt = new Date(values.expires).toISOString();
  if (values.text) body.text = values.text;
  return body;
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (command !== "arm" && command !== "armed" && command !== "cancel") {
    console.error("usage: cli.ts arm|armed|cancel ...");
    process.exitCode = 2;
    return;
  }
  const rt = await createRuntime({ env: loadEnv() });
  try {
    await migrate(rt.db);
    const app = createApi(buildApiDeps(rt));
    let res: Response;
    if (command === "arm") {
      res = await app.request("/takes/conditional", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(parseArmArgs(rest)) });
    } else if (command === "armed") {
      res = await app.request("/takes/conditional");
    } else {
      const id = rest[0];
      if (!id) throw new Error("usage: takes:cancel -- <takeId>");
      res = await app.request(`/takes/${id}/cancel`, { method: "POST" });
    }
    const json = (await res.json()) as unknown;
    console.log(JSON.stringify(json, null, 2));
    if (!res.ok) process.exitCode = 1;
  } finally {
    await rt.close();
  }
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
