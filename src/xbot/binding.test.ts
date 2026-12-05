import { createHash } from "node:crypto";
import { PrivateKey } from "@hiero-ledger/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApi } from "../api/testing.js";
import { ApiError } from "../api/errors.js";
import { parseEnv } from "../config/env.js";
import { createTestDb, type TestDb } from "../db/testing.js";
import { createManualClock } from "../lib/clock.js";
import type { MirrorAccount } from "../lib/mirror.js";
import { createBindingService, pkcePair, signatureCandidates, verifyWalletSignature, type BindingService } from "./binding.js";
import { createPgXbotStore } from "./store.js";

const MESSAGE = "Living Takes: bind this Hedera account to my X handle\nuser: alice\nnonce: abcd\nexpires: 2026-03-01T12:15:00.000Z";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
/** SignatureMap { sigPair: [ { pubKeyPrefix, <field> sig } ] } as wallets return it. */
function signatureMap(sig: Uint8Array, field: 3 | 6): Uint8Array {
  const pair = Buffer.concat([Buffer.from([0x0a, 0x02, 0xab, 0xcd]), Buffer.from([(field << 3) | 2, sig.length]), sig]);
  return Buffer.concat([Buffer.from([0x0a, pair.length]), pair]);
}

describe("wallet signature verification", () => {
  const ecdsa = PrivateKey.generateECDSA();
  const ecdsaKey = { _type: "ECDSA_SECP256K1", key: ecdsa.publicKey.toStringRaw() };
  const prefixed = (m: string) => Buffer.concat([Buffer.from(`\x19Hedera Signed Message:\n${Buffer.byteLength(m)}`), Buffer.from(m)]);

  it("accepts an ECDSA secp256k1 signature of the challenge (hex, 0x-hex and base64)", () => {
    const sig = ecdsa.sign(Buffer.from(MESSAGE));
    expect(sig).toHaveLength(64);
    expect(verifyWalletSignature(MESSAGE, hex(sig), ecdsaKey)).toBe(true);
    expect(verifyWalletSignature(MESSAGE, `0x${hex(sig)}`, ecdsaKey)).toBe(true);
    expect(verifyWalletSignature(MESSAGE, Buffer.from(sig).toString("base64"), ecdsaKey)).toBe(true);
  });

  it("accepts the Hedera wallet-prefixed message and a SignatureMap as HashPack returns it", () => {
    const sig = ecdsa.sign(prefixed(MESSAGE));
    expect(verifyWalletSignature(MESSAGE, hex(sig), ecdsaKey)).toBe(true);
    expect(verifyWalletSignature(MESSAGE, Buffer.from(signatureMap(sig, 6)).toString("base64"), ecdsaKey)).toBe(true);
    expect(verifyWalletSignature(MESSAGE, hex(signatureMap(sig, 6)), ecdsaKey)).toBe(true);
  });

  it("rejects another message, another key and garbage", () => {
    const sig = hex(ecdsa.sign(Buffer.from(MESSAGE)));
    expect(verifyWalletSignature(`${MESSAGE} `, sig, ecdsaKey)).toBe(false);
    expect(verifyWalletSignature(MESSAGE, sig, { _type: "ECDSA_SECP256K1", key: PrivateKey.generateECDSA().publicKey.toStringRaw() })).toBe(false);
    for (const junk of ["", "zz", "00".repeat(64), "not base64!!", "ab".repeat(10), Buffer.from("x".repeat(200)).toString("base64")]) {
      expect(verifyWalletSignature(MESSAGE, junk, ecdsaKey), junk).toBe(false);
    }
  });

  it("works for ED25519 accounts and refuses key types it cannot check", () => {
    const ed = PrivateKey.generateED25519();
    const key = { _type: "ED25519", key: ed.publicKey.toStringRaw() };
    expect(verifyWalletSignature(MESSAGE, hex(ed.sign(Buffer.from(MESSAGE))), key)).toBe(true);
    expect(verifyWalletSignature(MESSAGE, hex(ecdsa.sign(Buffer.from(MESSAGE))), key)).toBe(false);
    expect(() => verifyWalletSignature(MESSAGE, "00", { _type: "ProtobufEncoded", key: "0a00" })).toThrow(ApiError);
  });

  it("signatureCandidates only yields 64-byte signatures", () => {
    expect(signatureCandidates("00".repeat(64))).toHaveLength(1);
    expect(signatureCandidates("00".repeat(65))).toHaveLength(0);
    expect(signatureCandidates("")).toHaveLength(0);
  });
});

describe("PKCE", () => {
  it("the challenge is the base64url SHA-256 of the verifier", () => {
    const { verifier, challenge } = pkcePair();
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(challenge).toBe(createHash("sha256").update(verifier).digest("base64url"));
    expect(pkcePair().verifier).not.toBe(verifier);
  });
});

describe("binding routes", () => {
  it("POST /bind/x/start, /bind/x/complete, /bind/wallet and GET /bind/status call the binding service for the request's user", async () => {
    const calls: unknown[][] = [];
    const binding: BindingService = {
      async start(...args) {
        calls.push(["start", ...args]);
        return { state: "s".repeat(10), authorizeUrl: "https://x.com/i/oauth2/authorize?x=1", challenge: "sign me", expiresAt: "2026-03-01T00:00:00.000Z" };
      },
      async completeX(...args) {
        calls.push(["completeX", ...args]);
        return { userId: "default", xUserId: "42", bound: false };
      },
      async bindWallet(...args) {
        calls.push(["bindWallet", ...args]);
        return { userId: "default", xUserId: "42", hederaAccount: "0.0.1001", bound: true };
      },
      async status(...args) {
        calls.push(["status", ...args]);
        return { userId: "default", bound: false };
      },
    };
    const { app } = createTestApi({ overrides: { binding } });
    const post = (path: string, body: unknown) => app.request(path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });

    const start = await post("/bind/x/start", { redirectUri: "http://localhost:3000/bind" });
    expect(start.status).toBe(200);
    expect(await start.json()).toMatchObject({ challenge: "sign me" });
    expect((await post("/bind/x/start", {})).status).toBe(200);
    expect((await (await post("/bind/x/complete", { state: "s".repeat(10), code: "abc" })).json())).toMatchObject({ xUserId: "42" });
    expect((await (await post("/bind/wallet", { state: "s".repeat(10), accountId: "0.0.1001", signature: "00" })).json())).toMatchObject({ bound: true });
    expect((await (await app.request("/bind/status")).json())).toEqual({ userId: "default", bound: false });
    expect(calls.map((c) => c[0])).toEqual(["start", "start", "completeX", "bindWallet", "status"]);
    expect(calls[0]).toEqual(["start", "default", { redirectUri: "http://localhost:3000/bind" }]);
    expect(calls[2]).toEqual(["completeX", "default", { state: "s".repeat(10), code: "abc" }]);
  });

  it("validates bodies", async () => {
    const { app } = createTestApi({ overrides: { binding: { start: async () => Promise.reject(new Error("unused")), completeX: async () => Promise.reject(new Error("unused")), bindWallet: async () => Promise.reject(new Error("unused")), status: async () => Promise.reject(new Error("unused")) } } });
    const post = (path: string, body: unknown) => app.request(path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
    expect((await post("/bind/x/complete", { state: "x" })).status).toBe(400);
    expect((await post("/bind/wallet", { state: "s".repeat(10), accountId: "bad", signature: "00" })).status).toBe(400);
    expect((await post("/bind/wallet", { state: "s".repeat(10), accountId: "0.0.1", signature: "00", extra: 1 })).status).toBe(400);
    expect((await post("/bind/x/start", { redirectUri: "nope" })).status).toBe(400);
  });
});

const db: TestDb | undefined = await createTestDb();
afterAll(() => db?.drop());

describe.skipIf(!db)("binding service (postgres)", () => {
  const clock = createManualClock(Date.parse("2026-03-01T12:00:00.000Z"));
  const env = parseEnv({ X_CLIENT_ID: "cid", X_CLIENT_SECRET: "csecret", X_REDIRECT_URI: "https://app.example/bind/x" });
  const key = PrivateKey.generateECDSA();
  const accounts = new Map<string, MirrorAccount>([
    ["0.0.1001", { account: "0.0.1001", key: { _type: "ECDSA_SECP256K1", key: key.publicKey.toStringRaw() }, balance: { balance: 0 } }],
    ["0.0.1002", { account: "0.0.1002", key: { _type: "ECDSA_SECP256K1", key: key.publicKey.toStringRaw() }, balance: { balance: 0 } }],
    ["0.0.1003", { account: "0.0.1003", key: { _type: "ProtobufEncoded", key: "0a00" }, balance: { balance: 0 } }],
  ]);
  const mirror = {
    async getAccount(id: string) {
      const a = accounts.get(id);
      if (!a) throw new Error("404");
      return a;
    },
  };
  /** X: the code `ok-<n>` belongs to X user <n>. */
  const seen: { verifier: string | null; redirect: string | null }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/2/oauth2/token")) {
      const body = new URLSearchParams(String(init?.body));
      seen.push({ verifier: body.get("code_verifier"), redirect: body.get("redirect_uri") });
      const code = body.get("code") ?? "";
      return code.startsWith("ok-") ? new Response(JSON.stringify({ access_token: `at-${code.slice(3)}` }), { status: 200 }) : new Response("{}", { status: 400 });
    }
    const user = new Headers(init?.headers).get("authorization")?.replace("Bearer at-", "");
    return new Response(JSON.stringify({ data: { id: user, username: `u${user}` } }), { status: 200 });
  }) as typeof fetch;
  const service = () => createBindingService({ db: db!.pool, mirror, env, clock, fetchImpl });
  const sign = (message: string, k = key) => Buffer.from(k.sign(Buffer.from(message))).toString("hex");

  beforeAll(async () => {
    await db!.pool.query("INSERT INTO users (id) VALUES ('bob') ON CONFLICT DO NOTHING");
  });

  it("start: PKCE challenge in the authorize URL, a challenge message to sign, a stored row", async () => {
    const out = await service().start("alice");
    const url = new URL(out.authorizeUrl);
    expect(url.origin + url.pathname).toBe("https://x.com/i/oauth2/authorize");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ response_type: "code", client_id: "cid", redirect_uri: "https://app.example/bind/x", state: out.state, code_challenge_method: "S256" });
    expect(url.searchParams.get("scope")).toBe("tweet.read users.read");
    const { rows } = await db!.pool.query("SELECT user_id, code_verifier, message FROM bind_challenges WHERE state = $1", [out.state]);
    expect(createHash("sha256").update(rows[0].code_verifier).digest("base64url")).toBe(url.searchParams.get("code_challenge"));
    expect(rows[0].message).toBe(out.challenge);
    expect(out.challenge).toMatch(/user: alice\nnonce: [0-9a-f]{32}\nexpires: /);
    expect(out.expiresAt).toBe("2026-03-01T12:15:00.000Z");
    await expect(service().start("alice", { redirectUri: "https://evil.example/cb" })).rejects.toMatchObject({ code: "validation_error" });
  });

  it("the full flow: X sign-in then a wallet signature binds the handle; the bot then recognizes the user", async () => {
    const svc = service();
    const start = await svc.start("alice");
    expect(await svc.status("alice")).toEqual({ userId: "alice", bound: false });

    const afterX = await svc.completeX("alice", { state: start.state, code: "ok-555" });
    expect(afterX).toMatchObject({ userId: "alice", xUserId: "555", xUsername: "u555", bound: false });
    expect(seen.at(-1)?.redirect).toBe("https://app.example/bind/x");
    expect(seen.at(-1)?.verifier).toBeTruthy();
    const store = createPgXbotStore(db!.pool);
    expect(await store.findBoundUser("555")).toBeUndefined(); // wallet missing: still cannot trade

    const afterWallet = await svc.bindWallet("alice", { state: start.state, accountId: "0.0.1001", signature: sign(start.challenge) });
    expect(afterWallet).toEqual({ userId: "alice", xUserId: "555", hederaAccount: "0.0.1001", bound: true });
    expect(await store.findBoundUser("555")).toEqual({ userId: "alice", hederaAccount: "0.0.1001" });
  });

  it("rejects replays, wrong signatures, other users' challenges, expired challenges and bad codes", async () => {
    const svc = service();
    const s = await svc.start("bob");
    await expect(svc.completeX("bob", { state: s.state, code: "bad-code" })).rejects.toMatchObject({ code: "validation_error" });
    await expect(svc.completeX("alice", { state: s.state, code: "ok-1" })).rejects.toMatchObject({ code: "not_found" }); // someone else's challenge
    await expect(svc.completeX("bob", { state: "does-not-exist", code: "ok-1" })).rejects.toMatchObject({ code: "not_found" });

    // the signature must be the one over THIS challenge, by the key of THAT account
    await expect(svc.bindWallet("bob", { state: s.state, accountId: "0.0.1001", signature: sign("some other message") })).rejects.toMatchObject({ code: "validation_error" });
    await expect(svc.bindWallet("bob", { state: s.state, accountId: "0.0.1001", signature: sign(s.challenge, PrivateKey.generateECDSA()) })).rejects.toMatchObject({ code: "validation_error" });
    await expect(svc.bindWallet("bob", { state: s.state, accountId: "0.0.1003", signature: sign(s.challenge) })).rejects.toMatchObject({ code: "validation_error" }); // threshold key: not supported yet
    await expect(svc.bindWallet("bob", { state: s.state, accountId: "0.0.9999", signature: sign(s.challenge) })).rejects.toMatchObject({ code: "upstream_error" });

    // an account (or X handle) belongs to one user
    await expect(svc.bindWallet("bob", { state: s.state, accountId: "0.0.1001", signature: sign(s.challenge) })).rejects.toMatchObject({ code: "conflict" });
    await svc.completeX("bob", { state: s.state, code: "ok-777" });
    await expect(svc.completeX("bob", { state: s.state, code: "ok-778" })).rejects.toMatchObject({ code: "conflict" }); // single use
    const s2 = await svc.start("bob");
    await expect(svc.completeX("bob", { state: s2.state, code: "ok-555" })).rejects.toMatchObject({ code: "conflict" }); // 555 is alice's

    // a second wallet bind with the same challenge, then expiry
    await svc.bindWallet("bob", { state: s2.state, accountId: "0.0.1002", signature: sign(s2.challenge) });
    await expect(svc.bindWallet("bob", { state: s2.state, accountId: "0.0.1002", signature: sign(s2.challenge) })).rejects.toMatchObject({ code: "conflict" });
    const s3 = await svc.start("bob");
    clock.advance(16 * 60_000);
    await expect(svc.bindWallet("bob", { state: s3.state, accountId: "0.0.1002", signature: sign(s3.challenge) })).rejects.toMatchObject({ code: "conflict" });
  });

  it("without X_CLIENT_ID the sign-in is reported as not configured", async () => {
    const bare = createBindingService({ db: db!.pool, mirror, env: parseEnv({}), clock });
    await expect(bare.start("alice", { redirectUri: "http://localhost:3000/bind" })).rejects.toMatchObject({ code: "upstream_error" });
  });
});
