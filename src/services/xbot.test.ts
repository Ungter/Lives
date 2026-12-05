import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseEnv } from "../config/env.js";
import { createTestDb, type TestDb } from "../db/testing.js";
import { createMockHcsPublisher } from "../hcs/index.js";
import { createMockLlm } from "../llm/index.js";
import type { PriceSource } from "../shared/ports.js";
import { createRuntime } from "./runtime.js";
import { parseOnly } from "./dev.js";
import { buildXbot, xbotConfigured } from "./xbot.js";

const noPrices: PriceSource = { latest: () => Promise.reject(new Error("no prices")), subscribe: () => () => undefined };
const X_ENV = { X_BEARER_TOKEN: "app-bearer", X_BOT_USER_ID: "999", X_CLIENT_ID: "cid" };

describe("xbot service wiring", () => {
  it("--only=xbot is a dev part; the all-in-one mode starts the bot only when X credentials are set", () => {
    expect(parseOnly(["--only=xbot"])).toBe("xbot");
    expect(xbotConfigured({ env: parseEnv({}) })).toBe(false);
    expect(xbotConfigured({ env: parseEnv({ X_BEARER_TOKEN: "t" }) })).toBe(false);
    expect(xbotConfigured({ env: parseEnv(X_ENV) })).toBe(true);
  });
});

const db: TestDb | undefined = await createTestDb();

describe.skipIf(!db)("xbot service over the runtime (postgres)", () => {
  beforeAll(async () => {
    await db!.pool.query("INSERT INTO users (id, x_user_id, hedera_account) VALUES ('default', 'x-owner', '0.0.1001')");
  });
  afterAll(() => db?.drop());

  const runtime = (env: Record<string, string>) => createRuntime({ env: parseEnv(env), db: db!.pool, hcs: createMockHcsPublisher(), prices: noPrices, llm: createMockLlm(), pgEvents: false });

  it("refuses to start without X_BEARER_TOKEN and X_BOT_USER_ID", async () => {
    const rt = await runtime({});
    expect(() => buildXbot(rt)).toThrow(/X_BEARER_TOKEN/);
  });

  it("polls through the real X client against a fake API: bearer auth, cost rows, unbound instruction and status reply are only logged (dry-run)", async () => {
    const rt = await runtime(X_ENV);
    const requests: { url: string; method: string; auth: string | null }[] = [];
    const now = new Date().toISOString();
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, method: init?.method ?? "GET", auth: new Headers(init?.headers).get("authorization") });
      if (url.includes("/mentions")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "5001", text: "@livingtakes in 50", author_id: "x-stranger", created_at: now },
              { id: "5002", text: "@livingtakes status", author_id: "x-owner", created_at: now },
            ],
            includes: { users: [{ id: "x-owner", username: "owner" }] },
            meta: { newest_id: "5002", result_count: 2 },
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected request ${url}`);
    }) as typeof fetch;

    const bot = buildXbot(rt, { fetchImpl });
    const summary = await bot.pollOnce();
    expect(summary).toMatchObject({ fetched: 2, unbound: 1, invalid: 1 }); // the owner has no take yet: "status" answers "no take"
    // dry-run: only the read happened; nothing was posted
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ method: "GET", auth: "Bearer app-bearer" });
    expect(requests[0]!.url).toContain("/2/users/999/mentions");

    const spend = await db!.pool.query("SELECT kind, asset, usd FROM spend_records WHERE asset = 'X_API'");
    expect(spend.rows).toEqual([{ kind: "data", asset: "X_API", usd: "0.003" }]); // 2 mentions + 1 user at $0.001
    const replies = await db!.pool.query("SELECT reply_key, posted, dry_run FROM xbot_replies ORDER BY reply_key");
    expect(replies.rows.map((r) => [r.reply_key, r.posted, r.dry_run])).toEqual([
      ["mention:5002", false, true],
      [expect.stringMatching(/^unbound:x-stranger:/), false, true],
    ]);
    const mentions = await db!.pool.query("SELECT post_id, status FROM mentions ORDER BY post_id");
    expect(mentions.rows).toEqual([
      { post_id: "5001", status: "unbound" },
      { post_id: "5002", status: "invalid" },
    ]);
    const cursor = await db!.pool.query("SELECT value FROM watcher_state WHERE key = 'xbot:since_id'");
    expect(cursor.rows[0].value).toEqual({ id: "5002" });
    expect(await bot.pollFollowUps()).toBe(0);
  });
});
