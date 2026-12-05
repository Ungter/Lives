// Storage of the bot's OAuth 2.0 user token. X rotates the refresh token on every refresh, so the latest pair must be persisted; the
// env pair (X_USER_ACCESS_TOKEN / X_USER_REFRESH_TOKEN) only seeds it. Replacing the env pair (a fresh authorization) wins over the stored one.
import { createHash } from "node:crypto";
import type { Db } from "../db/client.js";
import type { TokenStore, UserTokens } from "./client.js";

const KEY = "xbot:user_tokens";

const seedHash = (seed: UserTokens | undefined): string | undefined =>
  seed ? createHash("sha256").update(`${seed.accessToken}\n${seed.refreshToken ?? ""}`).digest("hex") : undefined;

interface Stored extends UserTokens {
  seed?: string;
}

export function createPgTokenStore(db: Db, seed?: UserTokens): TokenStore {
  return {
    async load() {
      const { rows } = await db.query<{ value: Stored }>("SELECT value FROM watcher_state WHERE key = $1", [KEY]);
      const stored = rows[0]?.value;
      if (!stored) return seed;
      if (seed && stored.seed !== seedHash(seed)) return seed;
      const { seed: _seed, ...tokens } = stored;
      return tokens;
    },
    async save(tokens) {
      const value: Stored = { ...tokens, ...(seed ? { seed: seedHash(seed) as string } : {}) };
      await db.query(
        "INSERT INTO watcher_state (key, value, updated_at) VALUES ($1, $2::jsonb, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
        [KEY, JSON.stringify(value)],
      );
    },
  };
}

export function createMemoryTokenStore(initial?: UserTokens): TokenStore & { current(): UserTokens | undefined; saves: UserTokens[] } {
  let tokens = initial;
  const saves: UserTokens[] = [];
  return {
    saves,
    current: () => tokens,
    async load() {
      return tokens;
    },
    async save(next) {
      tokens = next;
      saves.push(next);
    },
  };
}
