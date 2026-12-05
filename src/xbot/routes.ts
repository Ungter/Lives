// Handle-binding endpoints (backend only):
//   POST /bind/x/start       { redirectUri? }                    -> { state, authorizeUrl, challenge, expiresAt }   OAuth 2.0 PKCE + the text the wallet signs
//   POST /bind/x/complete    { state, code }                     -> { userId, xUserId, hederaAccount?, bound }       exchanges the code, stores users.x_user_id
//   POST /bind/wallet        { state, accountId, signature }     -> { userId, xUserId?, hederaAccount, bound }       verifies the signature against the mirror-node key
//   GET  /bind/status                                            -> { userId, xUserId?, hederaAccount?, bound }
import type { Context, Hono } from "hono";
import { z, type ZodType, type ZodTypeDef } from "zod";
import { ApiError, invalid, zodDetails } from "../api/errors.js";
import type { BindingService } from "./binding.js";

const StartBody = z.object({ redirectUri: z.string().url().max(500).optional() }).strict();
const CompleteBody = z.object({ state: z.string().min(8).max(200), code: z.string().min(1).max(2_000) }).strict();
const WalletBody = z
  .object({ state: z.string().min(8).max(200), accountId: z.string().regex(/^\d+\.\d+\.\d+$/, "expected 0.0.1234"), signature: z.string().min(1).max(4_096) })
  .strict();

async function body<T>(c: Context, schema: ZodType<T, ZodTypeDef, unknown>): Promise<T> {
  const text = await c.req.text();
  let raw: unknown = {};
  if (text.trim().length > 0) {
    try {
      raw = JSON.parse(text);
    } catch {
      throw invalid("request body must be valid JSON");
    }
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new ApiError("validation_error", "request validation failed", zodDetails(parsed.error));
  return parsed.data;
}

export function registerBindRoutes(app: Hono, deps: { binding: BindingService; userOf: (c: Context) => Promise<string> }): void {
  const { binding, userOf } = deps;
  app.post("/bind/x/start", async (c) => c.json(await binding.start(await userOf(c), await body(c, StartBody))));
  app.post("/bind/x/complete", async (c) => c.json(await binding.completeX(await userOf(c), await body(c, CompleteBody))));
  app.post("/bind/wallet", async (c) => c.json(await binding.bindWallet(await userOf(c), await body(c, WalletBody))));
  app.get("/bind/status", async (c) => c.json(await binding.status(await userOf(c))));
}
