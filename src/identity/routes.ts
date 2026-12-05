// Identity endpoints (N5, backend only):
//   GET  /.well-known/agent-registration.json   the agent's ERC-8004 registration file (the path the spec names for domain verification)
//   GET  /identity                              { network, registries, identities[] }
//   GET  /identity/:key                         one identity (agent | skeptic): UAID, agentURI, agent id, signed record
//   GET  /identity/:key/registration.json       its registration file (what agentURI points at for non-primary identities)
//   GET  /identity/:key/reputation              its stored outcome records
//   GET  /identity/feedback/:id.json            the off-chain feedback file a giveFeedback feedbackURI points at (exact bytes of feedbackHash)
//   POST /identity/reputation/sweep             record closed takes that have none yet (dry run unless LIVE_TX=1; policy-gated)
// Files are served as canonical JSON text so keccak256(body) equals the on-chain feedbackHash and sha256 matches the stored hash.
import type { Context, Hono } from "hono";
import { ApiError, notFound } from "../api/errors.js";
import { WELL_KNOWN_REGISTRATION_PATH, PRIMARY_IDENTITY_KEY } from "./registration.js";
import { IdentityError, type IdentityService, type IdentityView } from "./service.js";

export interface IdentityRouteDeps {
  identity: IdentityService;
}

const KEY = /^[a-z][a-z0-9_-]{0,31}$/;
const FEEDBACK_FILE = /^(rep_[0-9a-f]{16})\.json$/;

function summary(v: IdentityView) {
  return {
    key: v.key,
    name: v.name,
    network: v.network,
    chainId: v.chainId,
    uaid: v.uaid,
    agentUri: v.agentUri,
    registrationHash: v.registrationHash,
    registered: v.registered,
    ...(v.agentId !== undefined ? { agentId: v.agentId } : {}),
    ...(v.ref ? { ref: v.ref } : {}),
    operatorAccount: v.operatorAccount,
    operatorAddress: v.operatorAddress,
    ...(v.registries ? { agentRegistry: v.registries.agentRegistry } : {}),
    ...(v.registerTx ? { registerTx: v.registerTx } : {}),
    ...(v.hcs ? { hcs: v.hcs } : {}),
    ...(v.signedRecord ? { signedRecord: v.signedRecord } : {}),
  };
}

function mapError(err: unknown): never {
  if (err instanceof IdentityError) {
    if (err.code === "unknown_identity") throw notFound("identity");
    if (err.code === "no_operator") throw new ApiError("not_found", err.message);
    throw new ApiError("upstream_error", err.message);
  }
  throw err;
}

export function registerIdentityRoutes(app: Hono, deps: IdentityRouteDeps): void {
  const { identity } = deps;
  const text = (c: Context, body: string): Response => c.body(body, 200, { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=60" });
  const keyOf = (c: Context): string => {
    const key = c.req.param("key") ?? "";
    if (!KEY.test(key)) throw notFound("identity");
    return key;
  };

  app.get(WELL_KNOWN_REGISTRATION_PATH, async (c) => {
    try {
      return text(c, await identity.registrationText(PRIMARY_IDENTITY_KEY));
    } catch (err) {
      return mapError(err);
    }
  });

  app.get("/identity", async (c) => {
    try {
      const registries = identity.registries();
      return c.json({
        network: identity.network,
        ...(registries ? { registries: { identity: registries.identity, reputation: registries.reputation, agentRegistry: registries.agentRegistry, source: registries.source } } : {}),
        identities: (await identity.list()).map(summary),
      });
    } catch (err) {
      return mapError(err);
    }
  });

  app.get("/identity/feedback/:file", async (c) => {
    const m = FEEDBACK_FILE.exec(c.req.param("file") ?? "");
    if (!m) throw notFound("feedback file");
    const body = await identity.feedbackFile(m[1]!);
    if (body === undefined) throw notFound("feedback file");
    return text(c, body);
  });

  app.post("/identity/reputation/sweep", async (c) => c.json(await identity.sweep()));

  app.get("/identity/:key", async (c) => {
    try {
      return c.json({ identity: summary(await identity.describe(keyOf(c))) });
    } catch (err) {
      return mapError(err);
    }
  });

  app.get("/identity/:key/registration.json", async (c) => {
    try {
      return text(c, await identity.registrationText(keyOf(c)));
    } catch (err) {
      return mapError(err);
    }
  });

  app.get("/identity/:key/reputation", async (c) => {
    const key = keyOf(c);
    try {
      await identity.describe(key);
      return c.json({ records: await identity.reputation({ identityKey: key, limit: 100 }) });
    } catch (err) {
      return mapError(err);
    }
  });
}
