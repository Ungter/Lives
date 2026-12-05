// Threshold-owner wiring over the runtime (N8): a profile caps change becomes scheduled vault setLimits for a registered threshold owner.
import { KeyList, PrivateKey } from "@hiero-ledger/sdk";
import * as proto from "@hiero-ledger/proto";
import { decodeFunctionData } from "viem";
import { afterAll, describe, expect, it } from "vitest";
import { parseEnv } from "../config/env.js";
import { createTestDb } from "../db/testing.js";
import { createMockHcsPublisher } from "../hcs/index.js";
import { createManualClock } from "../lib/clock.js";
import type { MirrorAccount, MirrorClient } from "../lib/mirror.js";
import { createMockLlm } from "../llm/index.js";
import { ownerEvmAddress, rawKeyHex, vaultScope } from "../multisig/index.js";
import { fakePrices } from "../policy/fixtures.js";
import { takeVaultAbi } from "../vault/abis.js";
import { installMultisig, limitTokensOf } from "./multisig.js";
import { createRuntime } from "./runtime.js";

const db = await createTestDb();
afterAll(() => db?.drop());

const OWNER = "0.0.7001";
const VAULT = "0.0.161";
const keys = [1, 2, 3].map((n) => PrivateKey.fromStringED25519(n.toString(16).padStart(2, "0").repeat(32)).publicKey);
const list = new KeyList(keys, 2);
const account: MirrorAccount = { account: OWNER, balance: { balance: 1 }, key: { _type: "ProtobufEncoded", key: Buffer.from(proto.proto.Key.encode(list._toProtobufKey() as proto.proto.IKey).finish()).toString("hex") } };
const mirror = { baseUrl: "http://mirror.invalid", getAccount: async () => account } as unknown as MirrorClient;

describe.skipIf(!db)("multisig over the runtime (postgres)", () => {
  const env = parseEnv({
    NETWORK: "testnet",
    TAKE_VAULT_TESTNET: VAULT,
    HEDERA_TESTNET_OPERATOR_ID: "0.0.1001",
    HEDERA_TESTNET_OPERATOR_KEY: "11".repeat(32),
  });
  const runtime = () => {
    const clock = createManualClock(1_800_000_000_000);
    return createRuntime({
      env,
      db: db!.pool,
      mirror,
      hcs: createMockHcsPublisher(),
      prices: fakePrices(clock, { "HBAR/USD": 0.25 }),
      llm: createMockLlm({}),
      pgEvents: false,
      clock,
    });
  };

  it("prices the catalog tokens that have a price (HBAR native in tinybars, stables at 1)", async () => {
    const rt = await runtime();
    const tokens = await limitTokensOf(rt);
    const hbar = tokens.find((t) => t.id === "HBAR");
    expect(hbar).toMatchObject({ address: "0x0000000000000000000000000000000000000000", decimals: 8, priceUsd: 0.25 });
    expect(tokens.every((t) => t.priceUsd > 0)).toBe(true);
    await rt.close();
  });

  it("installMultisig (what dev.ts calls) registers the profile hook once, and only when a vault is configured", async () => {
    const withVault = await runtime();
    expect(withVault.profileHooks).toHaveLength(0);
    expect(installMultisig(withVault)).toBeDefined();
    expect(installMultisig(withVault)).toBeUndefined(); // already installed: no duplicate proposals
    expect(withVault.profileHooks).toHaveLength(1);
    await withVault.close();

    const noVault = await createRuntime({ env: parseEnv({ NETWORK: "testnet" }), db: db!.pool, mirror, hcs: createMockHcsPublisher(), llm: createMockLlm({}), pgEvents: false });
    expect(installMultisig(noVault)).toBeUndefined();
    expect(noVault.profileHooks).toHaveLength(0);
    await noVault.close();
  });

  it("a hard-rule caps change proposes setLimits to the registered threshold owner; a soft change proposes nothing (wired as dev.ts does)", async () => {
    const rt = await runtime();
    const { service } = installMultisig(rt)!;
    const first = await rt.saveProfile({ ...(await rt.getProfile()), ownerSig: "sig" });
    // not registered yet: no proposals
    expect(await rt.approvals.list({ takeId: vaultScope(service.vaultAddress()) })).toEqual([]);

    await service.registerOwner({ userId: rt.userId, network: "testnet", accountId: OWNER, evmAddress: ownerEvmAddress(OWNER), threshold: 2, keys: keys.map(rawKeyHex), status: "owner" });
    await rt.saveProfile({ ...first, tauTrim: Math.min(0.95, first.tauTrim + 0.01) });
    expect(await rt.approvals.list({ takeId: vaultScope(service.vaultAddress()) })).toEqual([]);

    await rt.saveProfile({ ...first, caps: { ...first.caps, perTxUsd: first.caps.perTxUsd + 1, perDayUsd: first.caps.perDayUsd + 1 }, ownerSig: "sig" });
    const rows = await rt.approvals.list({ takeId: vaultScope(service.vaultAddress()) });
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(r.payload).toMatchObject({ source: "owner", owner: OWNER, ownerAction: { name: "setLimits" } });
      expect(r.dryRun).toBe(true); // LIVE_TX is off
      if (r.payload.action.kind !== "evm") throw new Error("expected an EVM action");
      expect(decodeFunctionData({ abi: takeVaultAbi, data: r.payload.action.tx.calldata as `0x${string}` }).functionName).toBe("setLimits");
    }
    await rt.close();
  });
});
