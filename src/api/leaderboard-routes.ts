// Leaderboard endpoint (N11, backend only), read-only:
//   GET /leaderboard[?network=testnet|mainnet][&source=local|mirror][&topic=0.0.1,0.0.2][&verifyTxs=1]
// Computed from HCS only (mirror node, or the local hcs_messages index for dry-run/dev) and recomputable: the body carries inputsHash and hash.
import type { Hono } from "hono";
import { z } from "zod";
import { LeaderboardConfigError, type LeaderboardApi } from "../leaderboard/service.js";
import { NetworkSchema } from "../shared/schemas.js";
import { ApiError, invalid, zodDetails } from "./errors.js";

const QuerySchema = z.object({
  network: NetworkSchema.optional(),
  source: z.enum(["local", "mirror"]).default("local"),
  topic: z.string().regex(/^0\.0\.\d+(,0\.0\.\d+)*$/, "expected topic ids like 0.0.123,0.0.456").optional(),
  verifyTxs: z.enum(["1", "true", "0", "false"]).optional(),
});

export function registerLeaderboardRoutes(app: Hono, deps: { leaderboard: LeaderboardApi }): void {
  app.get("/leaderboard", async (c) => {
    const parsed = QuerySchema.safeParse(c.req.query());
    if (!parsed.success) throw new ApiError("validation_error", "request validation failed", zodDetails(parsed.error));
    const q = parsed.data;
    try {
      return c.json(
        await deps.leaderboard.compute({
          ...(q.network ? { network: q.network } : {}),
          source: q.source,
          ...(q.topic ? { topics: q.topic.split(",") } : {}),
          verifyTxs: q.verifyTxs === "1" || q.verifyTxs === "true",
        }),
      );
    } catch (err) {
      if (err instanceof LeaderboardConfigError) throw invalid(err.message);
      throw err;
    }
  });
}
