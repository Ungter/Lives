// Tokenized-stock eligibility endpoints (N2, backend only):
//   GET    /profile/stocks-eligibility   { enabled, stocksEligible, record? }
//   POST   /profile/stocks-eligibility   { jurisdiction, ownerSig } owner-signed jurisdiction attestation (403 owner_signature_required without it)
//   DELETE /profile/stocks-eligibility   withdraws eligibility (risk-reducing: no signature)
// The flag only has an effect when STOCKS_ENABLED=1; the planner and the policy engine both read it (src/stocks).
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { Env } from "../config/env.js";
import type { Db } from "../db/client.js";
import type { Clock } from "../shared/ports.js";
import {
  StockEligibilityError,
  attestStocksEligibility,
  createPgEligibilityStore,
  revokeStocksEligibility,
  type EligibilityStore,
  type StockEligibilityRecord,
} from "../stocks/index.js";
import { ApiError, invalid, zodDetails } from "./errors.js";

export interface StocksApi {
  status(userId: string): Promise<{ enabled: boolean; stocksEligible: boolean; record?: StockEligibilityRecord }>;
  attest(userId: string, input: { jurisdiction: string; ownerSig?: string }): Promise<StockEligibilityRecord>;
  revoke(userId: string): Promise<StockEligibilityRecord | undefined>;
}

export function createStocksApi(deps: { env: Pick<Env, "STOCKS_ENABLED" | "STOCKS_OWNER_ADDRESS">; db?: Db; store?: EligibilityStore; clock?: Clock }): StocksApi {
  const store = deps.store ?? createPgEligibilityStore(deps.db!);
  const enabled = deps.env.STOCKS_ENABLED;
  return {
    async status(userId) {
      const record = await store.get(userId);
      return { enabled, stocksEligible: enabled && record?.eligible === true, ...(record ? { record } : {}) };
    },
    attest: (userId, input) =>
      attestStocksEligibility(
        { store, enabled, ...(deps.clock ? { clock: deps.clock } : {}), ...(deps.env.STOCKS_OWNER_ADDRESS ? { ownerAddress: deps.env.STOCKS_OWNER_ADDRESS } : {}) },
        { userId, jurisdiction: input.jurisdiction, ownerSig: input.ownerSig },
      ),
    revoke: (userId) => revokeStocksEligibility({ store, ...(deps.clock ? { clock: deps.clock } : {}) }, userId),
  };
}

const AttestBodySchema = z.object({ jurisdiction: z.string().length(2), ownerSig: z.string().max(4_096).optional() }).strict();

export function registerStocksRoutes(app: Hono, deps: { stocks: StocksApi; userOf: (c: Context) => Promise<string> }): void {
  app.get("/profile/stocks-eligibility", async (c) => c.json(await deps.stocks.status(await deps.userOf(c))));

  app.post("/profile/stocks-eligibility", async (c) => {
    const text = await c.req.text();
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw invalid("request body must be valid JSON");
    }
    const parsed = AttestBodySchema.safeParse(raw);
    if (!parsed.success) throw new ApiError("validation_error", "request validation failed", zodDetails(parsed.error));
    const userId = await deps.userOf(c);
    try {
      const record = await deps.stocks.attest(userId, parsed.data);
      return c.json({ ...(await deps.stocks.status(userId)), record, ...(record.eligible ? {} : { reason: `jurisdiction ${record.jurisdiction} is not eligible for tokenized stocks` }) }, 201);
    } catch (err) {
      if (err instanceof StockEligibilityError) {
        if (err.code === "owner_signature_required" || err.code === "owner_signature_invalid") throw new ApiError("owner_signature_required", err.message);
        if (err.code === "stocks_disabled") throw new ApiError("conflict", err.message);
        throw invalid(err.message);
      }
      throw err;
    }
  });

  app.delete("/profile/stocks-eligibility", async (c) => {
    const userId = await deps.userOf(c);
    await deps.stocks.revoke(userId);
    return c.json(await deps.stocks.status(userId));
  });
}
