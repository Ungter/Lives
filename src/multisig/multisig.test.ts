import * as proto from "@hiero-ledger/proto";
import { KeyList, PrivateKey, type PublicKey } from "@hiero-ledger/sdk";
import fc from "fast-check";
import { decodeFunctionData, zeroAddress, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { createApprovalService } from "../approvals/service.js";
import { createMemoryApprovalStore } from "../approvals/store.js";
import type { ScheduleSubmitter } from "../approvals/schedule.js";
import { decodeScheduleCreate } from "../approvals/schedule.js";
import { fastClock, mockHcs, envFor, OPERATOR_ID } from "../executor/testkit.js";
import { parseEcdsaKey } from "../lib/hedera.js";
import { evmAddressToHederaId, isLongZeroAddress } from "../lib/rpc.js";
import type { MirrorAccount, MirrorSchedule } from "../lib/mirror.js";
import { FIXTURE_VAULT, testProfile } from "../policy/fixtures.js";
import { takeVaultAbi } from "../vault/abis.js";
import { buildCreateAccount, freezeCreateAccount, ownerEvmAddress } from "./account.js";
import { OWNER_ACTION_KINDS, OwnerActionSchema, encodeOwnerAction, ownerActionTx, type OwnerAction } from "./actions.js";
import { USAGE_TEXT, actionFromArgs, parseArgs, runCommand, type CliContext } from "./cli-core.js";
import { MAX_THRESHOLD_KEYS, ThresholdKeyError, buildThresholdKey, parsePublicKey, rawKeyHex } from "./keys.js";
import { NATIVE_TOKEN, usdToBaseUnits, vaultLimitActions } from "./limits.js";
import { PREVIEW_OPERATOR, buildOwnerSchedule, createMultisigService, stepIdOf, vaultScope } from "./service.js";
import { createMemoryOwnerStore } from "./store.js";
import { decodeKeyProtobuf, isThresholdKey, keyNodeFromKeyList, keyNodeFromMirror, signatureStatus } from "./threshold.js";

// --- fixtures ---------------------------------------------------------------------------------------------------------------

const seed = (n: number): string => n.toString(16).padStart(2, "0").repeat(32);
const holder = (n: number): PrivateKey => (n % 2 === 0 ? parseEcdsaKey(seed(n)) : PrivateKey.fromStringED25519(seed(n)));
const HOLDERS = [1, 2, 3, 4, 5].map(holder);
const PUB = HOLDERS.map((k) => k.publicKey);
const PUB_STR = PUB.map((p) => `${p.toStringDer().includes("2b6570") ? "ed25519" : "ecdsa"}:${rawKeyHex(p)}`);

const OWNER = "0.0.7001";
const ADMIN_PARTY = "0.0.7002";
const VAULT = FIXTURE_VAULT;
const USDC = "0x0000000000000000000000000000000000001111";
const ADAPTER = "0x0000000000000000000000000000000000002222";
const FEED = "0x0000000000000000000000000000000000003333";
const HASH = `0x${"cd".repeat(32)}`;

const keyHex = (list: KeyList): string => Buffer.from(proto.proto.Key.encode(list._toProtobufKey() as proto.proto.IKey).finish()).toString("hex");
const mirrorKeyOf = (list: KeyList): MirrorAccount["key"] => ({ _type: "ProtobufEncoded", key: keyHex(list) });
const prefix = (key: PublicKey, bytes = 8): { public_key_prefix: string; type: string } => ({
  public_key_prefix: Buffer.from(key.toBytesRaw()).subarray(0, bytes).toString("base64"),
  type: "ED25519",
});

const ACTIONS: Record<string, unknown> = {
  setLimits: { kind: "setLimits", token: USDC, perTx: "1000000", perDay: "5000000" },
  setAdapter: { kind: "setAdapter", adapter: ADAPTER, allowed: true },
  approveRuleTemplate: { kind: "approveRuleTemplate", codehash: HASH, allowed: true },
  withdraw: { kind: "withdraw", token: USDC, amount: "250000" },
  revokeOperator: { kind: "revokeOperator" },
  pause: { kind: "pause", paused: true },
  setOperator: { kind: "setOperator", operator: ADAPTER },
  setFeed: { kind: "setFeed", token: USDC, feed: FEED, maxStalenessSec: 86_400 },
  transferOwnership: { kind: "transferOwnership", newOwner: "0.0.7001" },
  acceptOwnership: { kind: "acceptOwnership" },
};

// --- keys -------------------------------------------------------------------------------------------------------------------

describe("threshold KeyList", () => {
  it("builds t-of-n over distinct ED25519 and ECDSA keys and reports the raw keys", () => {
    const k = buildThresholdKey(2, PUB_STR.slice(0, 3));
    expect(k.threshold).toBe(2);
    expect(k.keys).toHaveLength(3);
    expect(k.keyList.threshold).toBe(2);
    expect(k.rawKeys).toEqual(PUB.slice(0, 3).map(rawKeyHex));
    expect(k.warnings).toEqual([]);
  });

  it("accepts PublicKey objects, DER strings and 0x-prefixed hex", () => {
    const k = buildThresholdKey(1, [PUB[0]!, PUB[1]!.toStringDer(), `0x${PUB[2]!.toStringDer()}`]);
    expect(k.keys.map(rawKeyHex)).toEqual(PUB.slice(0, 3).map(rawKeyHex));
  });

  it("enforces the threshold bounds: 1 <= t <= n, 2 <= n <= MAX", () => {
    expect(() => buildThresholdKey(0, PUB_STR.slice(0, 3))).toThrow(/between 1 and 3/);
    expect(() => buildThresholdKey(4, PUB_STR.slice(0, 3))).toThrow(/between 1 and 3/);
    expect(() => buildThresholdKey(1.5, PUB_STR.slice(0, 3))).toThrow(/integer/);
    expect(() => buildThresholdKey(1, PUB_STR.slice(0, 1))).toThrow(/at least 2 keys/);
    const many = Array.from({ length: MAX_THRESHOLD_KEYS + 1 }, (_, i) => holder(i + 10).publicKey);
    expect(() => buildThresholdKey(2, many)).toThrow(/at most 10/);
    expect(buildThresholdKey(2, many.slice(0, MAX_THRESHOLD_KEYS)).keys).toHaveLength(MAX_THRESHOLD_KEYS);
  });

  it("property: any (t, n) in range builds and any t outside it throws ThresholdKeyError", () => {
    const pool = Array.from({ length: MAX_THRESHOLD_KEYS }, (_, i) => holder(i + 20).publicKey);
    fc.assert(
      fc.property(fc.integer({ min: 2, max: MAX_THRESHOLD_KEYS }), fc.integer({ min: -2, max: 14 }), (n, t) => {
        const run = () => buildThresholdKey(t, pool.slice(0, n));
        if (t >= 1 && t <= n) expect(run().keyList.threshold).toBe(t);
        else expect(run).toThrow(ThresholdKeyError);
      }),
      { numRuns: 60 },
    );
  });

  it("rejects duplicate keys (one holder would count twice) and garbage", () => {
    expect(() => buildThresholdKey(2, [PUB_STR[0]!, PUB_STR[1]!, PUB_STR[0]!])).toThrow(/duplicate public key/);
    expect(() => parsePublicKey("not-a-key")).toThrow(ThresholdKeyError);
    expect(() => parsePublicKey("ecdsa:zz")).toThrow(ThresholdKeyError);
  });

  it("warns about 1-of-n and n-of-n", () => {
    expect(buildThresholdKey(1, PUB_STR.slice(0, 2)).warnings.join()).toMatch(/any single key holder/);
    expect(buildThresholdKey(3, PUB_STR.slice(0, 3)).warnings.join()).toMatch(/losing one key locks the vault/);
  });
});

// --- account ----------------------------------------------------------------------------------------------------------------

describe("threshold account creation (offline)", () => {
  const spec = { threshold: 2, keys: PUB_STR.slice(0, 3), initialHbar: 2 };

  it("freezes an AccountCreate with the threshold key, auto-association and no alias", () => {
    const frozen = freezeCreateAccount(spec, OPERATOR_ID, 1_800_000_000_000);
    const list = proto.proto.TransactionList.decode(frozen.bytes);
    const body = proto.proto.TransactionBody.decode(proto.proto.SignedTransaction.decode(list.transactionList[0]!.signedTransactionBytes!).bodyBytes!);
    const create = body.cryptoCreateAccount!;
    expect(create.key!.thresholdKey!.threshold).toBe(2);
    expect(create.key!.thresholdKey!.keys!.keys).toHaveLength(3);
    expect(create.initialBalance!.toString()).toBe("200000000");
    expect(create.maxAutomaticTokenAssociations).toBe(-1);
    expect(create.receiverSigRequired).toBeFalsy();
    expect(body.transactionID!.accountID!.accountNum!.toString()).toBe("1001");
    expect(frozen.transactionId.startsWith(`${OPERATOR_ID}@`)).toBe(true);
    expect(frozen.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(freezeCreateAccount(spec, OPERATOR_ID, 1_800_000_000_000).hash).toBe(frozen.hash);
  });

  it("validates the balance and association bounds", () => {
    expect(buildCreateAccount({ ...spec, maxAutoAssociations: 5000 }).maxAutoAssociations).toBe(5000);
    expect(() => buildCreateAccount({ ...spec, maxAutoAssociations: 5001 })).toThrow(/automatic associations/);
    expect(() => buildCreateAccount({ ...spec, maxAutoAssociations: -2 })).toThrow(/automatic associations/);
    expect(() => buildCreateAccount({ ...spec, initialHbar: -1 })).toThrow(/>= 0 HBAR/);
    expect(Buffer.byteLength(buildCreateAccount({ ...spec, memo: "m".repeat(300) }).memo)).toBeLessThanOrEqual(100);
  });

  it("derives the long-zero EVM address that the vault sees as msg.sender", () => {
    expect(ownerEvmAddress("0.0.1234")).toBe("0x00000000000000000000000000000000000004d2");
    expect(isLongZeroAddress(ownerEvmAddress("0.0.7001"))).toBe(true);
    expect(evmAddressToHederaId(ownerEvmAddress("0.0.7001"))).toBe("0.0.7001");
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 2 ** 31 }), (num) => evmAddressToHederaId(ownerEvmAddress(`0.0.${num}`)) === `0.0.${num}`),
      { numRuns: 50 },
    );
  });
});

// --- owner actions ----------------------------------------------------------------------------------------------------------

describe("owner action schedule payloads", () => {
  it("covers every kind", () => {
    expect(Object.keys(ACTIONS).sort()).toEqual([...OWNER_ACTION_KINDS].sort());
  });

  for (const [name, raw] of Object.entries(ACTIONS)) {
    it(`${name}: a scheduled ContractExecute from the owner, to the vault, with the vault ABI calldata`, () => {
      const action = OwnerActionSchema.parse(raw);
      const built = buildOwnerSchedule({ vault: VAULT, owner: OWNER, action, nowMs: 1_800_000_000_000 });
      const d = decodeScheduleCreate(built.bytes);
      expect(d.payerAccountId).toBe(OWNER);
      expect(d.inner.type).toBe("ContractExecuteTransaction");
      expect(d.inner.contractId).toBe(evmAddressToHederaId(VAULT));
      const calldata = encodeOwnerAction(action);
      expect(d.inner.functionParameters).toBe(calldata.slice(2));
      expect(d.inner.payableAmountTinybar).toBeUndefined();
      expect(Number(d.inner.gas)).toBe(ownerActionTx(VAULT, action).gas);
      const decoded = decodeFunctionData({ abi: takeVaultAbi, data: calldata });
      expect(decoded.functionName).toBe(name === "pause" ? "setPaused" : name);
      expect(d.memo).toContain(vaultScope(VAULT).slice(0, 18));
      expect(built.hash).toMatch(/^sha256:/);
      expect(built.placeholderOperator).toBe(true);
      expect(d.transactionId?.startsWith(`${PREVIEW_OPERATOR}@`)).toBe(true);
    });
  }

  it("decodes back to the arguments that were proposed", () => {
    const args = (raw: unknown) => decodeFunctionData({ abi: takeVaultAbi, data: encodeOwnerAction(OwnerActionSchema.parse(raw)) }).args;
    expect(args(ACTIONS.setLimits)).toEqual([USDC, 1_000_000n, 5_000_000n]);
    expect(args(ACTIONS.setAdapter)).toEqual([ADAPTER, true]);
    expect(args(ACTIONS.approveRuleTemplate)).toEqual([HASH, true]);
    expect(args(ACTIONS.withdraw)).toEqual([USDC, 250_000n]);
    expect(args(ACTIONS.pause)).toEqual([true]);
    expect(args(ACTIONS.setFeed)).toEqual([USDC, FEED, 86_400]);
    expect((args(ACTIONS.transferOwnership) as unknown as string[]).map((a) => a.toLowerCase())).toEqual([ownerEvmAddress("0.0.7001")]);
    expect(args(ACTIONS.revokeOperator)).toBeUndefined();
  });

  it("accepts Hedera ids as addresses and rejects malformed input", () => {
    const a = OwnerActionSchema.parse({ kind: "withdraw", token: "0.0.456858", amount: "1" });
    expect(a.kind === "withdraw" && a.token.toLowerCase()).toBe(ownerEvmAddress("0.0.456858"));
    expect(() => OwnerActionSchema.parse({ kind: "setLimits", token: USDC, perTx: "-1", perDay: "5" })).toThrow();
    expect(() => OwnerActionSchema.parse({ kind: "approveRuleTemplate", codehash: "0x12", allowed: true })).toThrow();
    expect(() => OwnerActionSchema.parse({ kind: "nope" })).toThrow();
  });

  it("property: setLimits round-trips through the vault ABI", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 2n ** 128n }), fc.bigInt({ min: 0n, max: 2n ** 128n }), (a, b) => {
        const action = OwnerActionSchema.parse({ kind: "setLimits", token: USDC, perTx: a.toString(), perDay: b.toString() });
        const { args } = decodeFunctionData({ abi: takeVaultAbi, data: encodeOwnerAction(action) });
        return args![1] === a && args![2] === b;
      }),
      { numRuns: 40 },
    );
  });

  it("the same action has the same step id; a different one does not", () => {
    const a = OwnerActionSchema.parse(ACTIONS.pause);
    expect(stepIdOf(a)).toBe(stepIdOf(OwnerActionSchema.parse(ACTIONS.pause)));
    expect(stepIdOf(a)).not.toBe(stepIdOf(OwnerActionSchema.parse({ kind: "pause", paused: false })));
  });
});

// --- signature status from the mirror -----------------------------------------------------------------------------------------

describe("signature threshold status (mocked mirror responses)", () => {
  const twoOfThree = new KeyList(PUB.slice(0, 3), 2);

  it("decodes a protobuf-encoded threshold key as returned by the mirror node", () => {
    const node = keyNodeFromMirror(mirrorKeyOf(twoOfThree));
    expect(isThresholdKey(node)).toBe(true);
    expect(node).toMatchObject({ kind: "list", threshold: 2 });
    expect(node.kind === "list" && node.children.map((c) => (c.kind === "key" ? c.raw : ""))).toEqual(PUB.slice(0, 3).map(rawKeyHex));
    expect(decodeKeyProtobuf(Buffer.from(keyHex(twoOfThree), "hex"))).toEqual(node);
    expect(keyNodeFromKeyList(twoOfThree)).toEqual(node);
  });

  it("a plain KeyList (no threshold) needs every key; a simple key is a 1-of-1", () => {
    const all = keyNodeFromMirror(mirrorKeyOf(new KeyList(PUB.slice(0, 2))));
    expect(all).toMatchObject({ kind: "list", threshold: 2 });
    expect(keyNodeFromMirror({ _type: "ED25519", key: rawKeyHex(PUB[0]!) })).toMatchObject({ kind: "key", type: "ED25519" });
    expect(isThresholdKey(keyNodeFromMirror({ _type: "ECDSA_SECP256K1", key: rawKeyHex(PUB[1]!) }))).toBe(false);
    expect(() => keyNodeFromMirror(null)).toThrow(/no key/);
    expect(() => keyNodeFromMirror({ _type: "RSA_3072", key: "00" })).toThrow(/unsupported/);
  });

  it("counts signatures against the threshold: 0, 1 and 2 of 2 required", () => {
    const node = keyNodeFromMirror(mirrorKeyOf(twoOfThree));
    const none = signatureStatus(node, []);
    expect(none).toMatchObject({ required: 2, total: 3, collected: 0, satisfied: false, signed: [] });
    expect(none.pending).toHaveLength(3);
    const one = signatureStatus(node, [prefix(PUB[0]!)]);
    expect(one).toMatchObject({ collected: 1, satisfied: false, signed: [rawKeyHex(PUB[0]!)] });
    expect(one.pending).toEqual([rawKeyHex(PUB[1]!), rawKeyHex(PUB[2]!)]);
    const two = signatureStatus(node, [prefix(PUB[0]!), prefix(PUB[2]!, 5)]);
    expect(two).toMatchObject({ collected: 2, satisfied: true });
    expect(two.signed.sort()).toEqual([rawKeyHex(PUB[0]!), rawKeyHex(PUB[2]!)].sort());
  });

  it("ignores signatures of keys outside the list (the schedule creator's) and duplicates of one key", () => {
    const node = keyNodeFromMirror(mirrorKeyOf(twoOfThree));
    const s = signatureStatus(node, [prefix(PUB[4]!), prefix(PUB[0]!), prefix(PUB[0]!), { public_key_prefix: "" }, {}]);
    expect(s.collected).toBe(1);
    expect(s.satisfied).toBe(false);
  });

  it("handles a nested list: a 2-of-2 whose second member is a 1-of-2", () => {
    const nested = new KeyList([PUB[0]!, new KeyList([PUB[1]!, PUB[2]!], 1)], 2);
    const node = keyNodeFromMirror(mirrorKeyOf(nested));
    expect(signatureStatus(node, [prefix(PUB[0]!)]).satisfied).toBe(false);
    expect(signatureStatus(node, [prefix(PUB[0]!), prefix(PUB[2]!)])).toMatchObject({ satisfied: true, collected: 2 });
    expect(signatureStatus(node, [prefix(PUB[1]!), prefix(PUB[2]!)])).toMatchObject({ satisfied: false, collected: 1 });
  });

  it("property: satisfied exactly when at least `threshold` distinct holders signed", () => {
    fc.assert(
      fc.property(fc.integer({ min: 2, max: 5 }), fc.integer({ min: 1, max: 5 }), fc.array(fc.integer({ min: 0, max: 4 }), { maxLength: 8 }), (n, t0, signers) => {
        const t = Math.min(t0, n);
        const node = keyNodeFromMirror(mirrorKeyOf(new KeyList(PUB.slice(0, n), t)));
        const entries = signers.map((i) => prefix(PUB[i]!));
        const distinct = new Set(signers.filter((i) => i < n && i < PUB.length)).size;
        return signatureStatus(node, entries).satisfied === distinct >= t;
      }),
      { numRuns: 80 },
    );
  });
});

// --- limits -----------------------------------------------------------------------------------------------------------------

describe("profile caps -> vault limits", () => {
  it("converts USD caps to token units, floored, perTx never above perDay", () => {
    expect(usdToBaseUnits(250, 1, 6)).toBe(250_000_000n);
    expect(usdToBaseUnits(250, 0.25, 8)).toBe(100_000_000_000n);
    expect(usdToBaseUnits(0, 1, 6)).toBe(0n);
    expect(() => usdToBaseUnits(1, 0, 6)).toThrow(RangeError);
    const plan = vaultLimitActions(
      { perTxUsd: 250, perDayUsd: 500 },
      [
        { id: "USDC", address: USDC, decimals: 6, priceUsd: 1 },
        { id: "HBAR", address: NATIVE_TOKEN, decimals: 8, priceUsd: 0.25 },
        { id: "JUNK", address: ADAPTER, decimals: 6, priceUsd: 0 },
      ],
    );
    expect(plan.actions).toEqual([
      { kind: "setLimits", token: USDC, perTx: "250000000", perDay: "500000000" },
      { kind: "setLimits", token: zeroAddress, perTx: "100000000000", perDay: "200000000000" },
    ]);
    expect(plan.skipped).toEqual([{ id: "JUNK", reason: "no USD price" }]);
    const inverted = vaultLimitActions({ perTxUsd: 900, perDayUsd: 100 }, [{ id: "USDC", address: USDC, decimals: 6, priceUsd: 1 }]);
    expect(inverted.actions[0]).toMatchObject({ perTx: "100000000", perDay: "100000000" });
  });
});

// --- service ----------------------------------------------------------------------------------------------------------------

function harness(live = false) {
  const clock = fastClock();
  const store = createMemoryApprovalStore();
  const owners = createMemoryOwnerStore();
  const chain = new Map<string, MirrorSchedule>();
  const created: string[] = [];
  const submitter: ScheduleSubmitter = {
    async create() {
      const scheduleId = `0.0.${9000 + created.length + 1}`;
      created.push(scheduleId);
      chain.set(scheduleId, { schedule_id: scheduleId, payer_account_id: OWNER, executed_timestamp: null, deleted: false, signatures: [] });
      return { scheduleId, transactionId: `${OPERATOR_ID}@1.1` };
    },
    async delete(id) {
      chain.set(id, { ...chain.get(id)!, deleted: true });
      return { transactionId: `${OPERATOR_ID}@2.2` };
    },
  };
  const thresholdKey = new KeyList(PUB.slice(0, 3), 2);
  const accounts = new Map<string, MirrorAccount>([
    [OWNER, { account: OWNER, balance: { balance: 1 }, key: mirrorKeyOf(thresholdKey) }],
    ["0.0.7101", { account: "0.0.7101", balance: { balance: 1 }, key: { _type: PUB[0]!.toStringDer().includes("2b6570") ? "ED25519" : "ECDSA_SECP256K1", key: rawKeyHex(PUB[0]!) } }],
    ["0.0.7104", { account: "0.0.7104", balance: { balance: 1 }, key: { _type: "ED25519", key: rawKeyHex(PUB[4]!) } }],
    [ADMIN_PARTY, { account: ADMIN_PARTY, balance: { balance: 1 }, key: { _type: "ED25519", key: rawKeyHex(PUB[3]!) } }],
  ]);
  const mirror = {
    async getAccount(id: string): Promise<MirrorAccount> {
      const a = accounts.get(id);
      if (!a) throw new Error(`mirror: ${id} not found`);
      return a;
    },
  };
  const approvals = createApprovalService({
    env: envFor(live),
    network: "testnet",
    store,
    hcs: mockHcs(),
    clock,
    submitter,
    schedules: { get: async (id) => chain.get(id) },
    logger: { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } },
  });
  const service = createMultisigService({
    env: envFor(live),
    network: "testnet",
    approvals,
    approvalStore: store,
    owners,
    mirror,
    schedules: { get: async (id) => chain.get(id) },
    vault: VAULT,
    clock,
    logger: { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } },
  });
  const sign = (scheduleId: string, ...keys: PublicKey[]) => {
    const s = chain.get(scheduleId)!;
    chain.set(scheduleId, { ...s, signatures: [...(s.signatures ?? []), ...keys.map((k) => prefix(k))] });
  };
  const execute = (scheduleId: string) => chain.set(scheduleId, { ...chain.get(scheduleId)!, executed_timestamp: "1800000100.000000001" });
  return { service, approvals, store, owners, chain, created, accounts, sign, execute, clock };
}

describe("multisig service", () => {
  it("a dry run proposes a stored pending approval with no schedule on the network", async () => {
    const h = harness(false);
    const p = await h.service.propose(ACTIONS.setLimits as never, { owner: OWNER, dryRun: false });
    expect(p.mode).toBe("scheduled");
    expect(p.submitted).toBe(false);
    expect(h.created).toEqual([]);
    expect(p.approval).toMatchObject({ status: "pending", dryRun: true, owner: OWNER, source: "owner", ownerAction: { name: "setLimits", vault: expect.any(String) } });
    expect(p.approval.inner).toMatchObject({ kind: "evm", type: "ContractExecuteTransaction" });
    const status = await h.service.status(p.approval.id);
    expect(status).toMatchObject({ state: "dry_run", approvalId: p.approval.id, action: "setLimits" });
  });

  it("LIVE_TX=1 creates the schedule; status follows the signatures until the threshold and the execution", async () => {
    const h = harness(true);
    const p = await h.service.propose(ACTIONS.pause as never, { owner: OWNER, dryRun: false });
    expect(p.submitted).toBe(true);
    const scheduleId = p.approval.scheduleId!;
    expect(h.created).toEqual([scheduleId]);

    expect(await h.service.status(scheduleId)).toMatchObject({ state: "collecting", required: 2, total: 3, collected: 0, owner: OWNER, action: "pause" });
    h.sign(scheduleId, PUB[0]!);
    expect(await h.service.status(p.approval.id)).toMatchObject({ state: "collecting", collected: 1, signed: [rawKeyHex(PUB[0]!)] });
    // the progress is stored on the approvals row
    expect((await h.approvals.get(p.approval.id))!.payload.signatures).toMatchObject({ required: 2, total: 3, collected: 1 });

    h.sign(scheduleId, PUB[1]!);
    expect(await h.service.status(scheduleId)).toMatchObject({ state: "ready", collected: 2 });
    expect((await h.approvals.get(p.approval.id))!.status).toBe("pending");

    h.execute(scheduleId);
    const done = await h.service.status(scheduleId);
    expect(done).toMatchObject({ state: "executed", executedTimestamp: "1800000100.000000001" });
    expect((await h.approvals.get(p.approval.id))!).toMatchObject({ status: "executed", executedTimestamp: "1800000100.000000001" });
  });

  it("a deleted schedule and an expired approval are reported as such", async () => {
    const h = harness(true);
    const a = await h.service.propose(ACTIONS.revokeOperator as never, { owner: OWNER, dryRun: false });
    h.chain.set(a.approval.scheduleId!, { ...h.chain.get(a.approval.scheduleId!)!, deleted: true });
    expect(await h.service.status(a.approval.id)).toMatchObject({ state: "deleted" });
    const b = await h.service.propose(ACTIONS.setOperator as never, { owner: OWNER, dryRun: false });
    h.clock.t += 3 * 24 * 3600 * 1000;
    expect(await h.service.status(b.approval.id)).toMatchObject({ state: "expired" });
  });

  it("unknown schedules and unknown approvals", async () => {
    const h = harness(true);
    expect(await h.service.status("0.0.12345")).toMatchObject({ state: "unknown", scheduleId: "0.0.12345" });
    await expect(h.service.status("apr_missing")).rejects.toThrow(/not found/);
  });

  it("an identical pending proposal is reused; the same action can be proposed again once it executed", async () => {
    const h = harness(true);
    const first = await h.service.propose(ACTIONS.pause as never, { owner: OWNER, dryRun: false });
    const again = await h.service.propose(ACTIONS.pause as never, { owner: OWNER, dryRun: false });
    expect(again.approval.id).toBe(first.approval.id);
    expect(h.created).toHaveLength(1);
    h.execute(first.approval.scheduleId!);
    await h.service.status(first.approval.id);
    const third = await h.service.propose(ACTIONS.pause as never, { owner: OWNER, dryRun: false });
    expect(third.approval.id).not.toBe(first.approval.id);
    expect(h.created).toHaveLength(2);
    expect((await h.approvals.list({ takeId: vaultScope(VAULT) })).length).toBe(2);
  });

  it("sync refreshes the pending owner approvals", async () => {
    const h = harness(true);
    const a = await h.service.propose(ACTIONS.setAdapter as never, { owner: OWNER, dryRun: false });
    const b = await h.service.propose(ACTIONS.withdraw as never, { owner: OWNER, dryRun: false });
    h.sign(a.approval.scheduleId!, PUB[0]!, PUB[1]!);
    h.execute(b.approval.scheduleId!);
    expect(await h.service.sync()).toEqual({ checked: 2, executed: 1, ready: 1, errors: 0 });
  });

  it("sign bytes are frozen for one key holder and refused for a stranger or a dry-run approval", async () => {
    const h = harness(true);
    const p = await h.service.propose(ACTIONS.pause as never, { owner: OWNER, dryRun: false });
    const bytes = await h.service.signBytesFor(p.approval.id, "0.0.7101");
    expect(bytes).toMatchObject({ signer: "0.0.7101", scheduleId: p.approval.scheduleId });
    expect(bytes.transactionId.startsWith("0.0.7101@")).toBe(true);
    await expect(h.service.signBytesFor(p.approval.id, "0.0.7104")).rejects.toThrow(/not one of the keys/);
    await expect(h.service.signBytesFor(p.approval.id, OWNER)).rejects.toThrow(/single-key/);
    const dry = harness(false);
    const q = await dry.service.propose(ACTIONS.pause as never, { owner: OWNER });
    await expect(dry.service.signBytesFor(q.approval.id, "0.0.7101")).rejects.toThrow(/dry-run/);
  });

  it("routes by owner kind: scheduled for a threshold account, a direct call for a single key", async () => {
    const h = harness(false);
    const t = await h.service.route(ACTIONS.pause as never, { owner: OWNER });
    expect(t.mode).toBe("scheduled");
    const s = await h.service.route(ACTIONS.pause as never, { owner: "0.0.7101" });
    expect(s).toMatchObject({ mode: "direct", owner: "0.0.7101", gas: 100_000 });
    expect(s.mode === "direct" && s.tx.target.toLowerCase()).toBe(VAULT.toLowerCase());
    expect(await h.service.ownerKind(OWNER)).toMatchObject({ kind: "threshold", required: 2, total: 3 });
    expect(await h.service.ownerKind("0.0.7101")).toMatchObject({ kind: "single" });
    // a registered owner needs no mirror lookup
    await h.service.registerOwner({ userId: "u", network: "testnet", accountId: "0.0.8888", evmAddress: ownerEvmAddress("0.0.8888"), threshold: 2, keys: PUB.slice(0, 3).map(rawKeyHex), status: "created" });
    expect((await h.service.route(ACTIONS.pause as never, { owner: "0.0.8888" })).mode).toBe("scheduled");
  });

  it("hands the vault over in two steps: transferOwnership by the current owner, acceptOwnership scheduled from the threshold account", async () => {
    const h = harness(true);
    await h.service.registerOwner({ userId: "u", network: "testnet", accountId: OWNER, evmAddress: ownerEvmAddress(OWNER), threshold: 2, keys: PUB.slice(0, 3).map(rawKeyHex), status: "created" });
    const plan = await h.service.planOwnershipTransfer({ newOwner: OWNER, dryRun: false });
    expect(plan.transfer).toMatchObject({ mode: "direct" });
    const transfer = decodeFunctionData({ abi: takeVaultAbi, data: (plan.transfer as { calldata: Hex }).calldata });
    expect(transfer.functionName).toBe("transferOwnership");
    expect((transfer.args as unknown as string[])[0]!.toLowerCase()).toBe(ownerEvmAddress(OWNER));
    expect(plan.accept.approval).toMatchObject({ owner: OWNER, ownerAction: { name: "acceptOwnership" }, dryRun: false });
    const inner = plan.accept.approval.inner as { calldata: Hex; target: string };
    expect(decodeFunctionData({ abi: takeVaultAbi, data: inner.calldata }).functionName).toBe("acceptOwnership");
    expect(inner.target.toLowerCase()).toBe(VAULT.toLowerCase());
  });

  it("when acceptOwnership executes, the registered owner becomes the vault owner", async () => {
    const h = harness(true);
    await h.service.registerOwner({ userId: "u", network: "testnet", accountId: OWNER, evmAddress: ownerEvmAddress(OWNER), threshold: 2, keys: PUB.slice(0, 3).map(rawKeyHex), status: "created" });
    const p = await h.service.propose({ kind: "acceptOwnership" }, { owner: OWNER, dryRun: false });
    h.sign(p.approval.scheduleId!, PUB[0]!, PUB[2]!);
    h.execute(p.approval.scheduleId!);
    await h.service.status(p.approval.id);
    expect((await h.owners.get("testnet", OWNER))!.status).toBe("owner");
    expect((await h.owners.forUser("u", "testnet"))!.accountId).toBe(OWNER);
  });

  it("the transfer is scheduled too when the current owner is itself a threshold account", async () => {
    const h = harness(false);
    const plan = await h.service.planOwnershipTransfer({ newOwner: "0.0.7103", currentOwner: OWNER });
    expect(plan.transfer).toMatchObject({ mode: "scheduled", approval: { ownerAction: { name: "transferOwnership" } } });
  });

  it("profile cap changes become scheduled setLimits for a threshold owner, direct calls otherwise", async () => {
    const h = harness(false);
    const tokens = [
      { id: "USDC", address: USDC, decimals: 6, priceUsd: 1 },
      { id: "HBAR", address: NATIVE_TOKEN, decimals: 8, priceUsd: 0.25 },
    ];
    const before = testProfile();
    const same = await h.service.syncProfileLimits({ profile: { ...before, tauTrim: 0.5 }, previous: before, tokens, owner: OWNER });
    expect(same).toMatchObject({ changed: false, proposals: [] });

    const after = testProfile({ caps: { perTxUsd: 100, perDayUsd: 300 } });
    const sync = await h.service.syncProfileLimits({ profile: after, previous: before, tokens, owner: OWNER });
    expect(sync.changed).toBe(true);
    expect(sync.policyHash).toMatch(/^sha256:/);
    expect(sync.proposals.map((p) => p.mode)).toEqual(["scheduled", "scheduled"]);
    const first = sync.proposals[0]!;
    expect(first.mode === "scheduled" && first.approval.ownerAction?.name).toBe("setLimits");
    const calldata = first.mode === "scheduled" && first.approval.inner.kind === "evm" ? (first.approval.inner.calldata as unknown as Hex) : undefined;
    expect(decodeFunctionData({ abi: takeVaultAbi, data: calldata! }).args).toEqual([USDC, 100_000_000n, 300_000_000n]);

    const single = await h.service.syncProfileLimits({ profile: after, previous: before, tokens, owner: "0.0.7101" });
    expect(single.proposals.map((p) => p.mode)).toEqual(["direct", "direct"]);
  });
});

// --- CLI --------------------------------------------------------------------------------------------------------------------

describe("multisig CLI", () => {
  const printed: unknown[] = [];
  const ctx = (live = false, over: Partial<CliContext> = {}): CliContext => ({
    env: envFor(live),
    network: "testnet",
    print: (v) => void printed.push(v),
    now: () => 1_800_000_000_000,
    ...over,
  });
  const run = (argv: string[], c: CliContext) => runCommand(parseArgs(argv), c);

  it("parses `--k v` and `--k=v`, and --dry is a bare flag", () => {
    const a = parseArgs(["propose", "pause", "--owner", "0.0.1", "--vault=0.0.2", "--dry", "--paused", "false"]);
    expect(a).toMatchObject({ command: "propose", positional: ["pause"], flags: { owner: "0.0.1", vault: "0.0.2", dry: true, paused: "false" } });
    expect(parseArgs(["create", "--assoc", "-1"]).flags.assoc).toBe("-1");
    expect(parseArgs(["bogus"]).command).toBeUndefined();
    expect(USAGE_TEXT).toContain("multisig create");
  });

  it("create --dry prints the frozen AccountCreate and sends nothing", async () => {
    printed.length = 0;
    let sent = 0;
    const code = await run(["create", "--threshold", "2", "--keys", PUB_STR.slice(0, 3).join(","), "--dry"], ctx(true, { accountSubmitter: async () => ({ create: async () => (sent++, { accountId: "0.0.1", evmAddress: "0x", transactionId: "x" }) }) }));
    expect(code).toBe(0);
    expect(sent).toBe(0);
    expect(printed[0]).toMatchObject({ dryRun: true, submitted: false, threshold: 2, maxAutomaticTokenAssociations: -1, payer: OPERATOR_ID, reason: "--dry" });
  });

  it("create without LIVE_TX is a dry run; with LIVE_TX and no --dry it uses the submitter", async () => {
    printed.length = 0;
    const args = ["create", "--threshold", "2", "--keys", PUB_STR.slice(0, 3).join(",")];
    expect(await run(args, ctx(false))).toBe(0);
    expect(printed[0]).toMatchObject({ dryRun: true, reason: "LIVE_TX is not 1" });
    const submitter = { create: async () => ({ accountId: "0.0.7001", evmAddress: ownerEvmAddress("0.0.7001"), transactionId: `${OPERATOR_ID}@1.2` }) };
    expect(await run(args, ctx(true, { accountSubmitter: async () => submitter }))).toBe(0);
    expect(printed[1]).toMatchObject({ dryRun: false, submitted: true, accountId: "0.0.7001", ownerAddress: ownerEvmAddress("0.0.7001") });
  });

  it("create rejects bad thresholds with exit code 2", async () => {
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      expect(await run(["create", "--threshold", "4", "--keys", PUB_STR.slice(0, 3).join(","), "--dry"], ctx())).toBe(2);
      expect(await run(["create", "--keys", PUB_STR.slice(0, 3).join(",")], ctx())).toBe(2);
      expect(await run(["propose", "nope", "--dry"], ctx())).toBe(2);
    } finally {
      process.stderr.write = write;
    }
  });

  it("propose --dry prints the schedule payload without a database", async () => {
    printed.length = 0;
    const code = await run(["propose", "set-limits", "--token", USDC, "--per-tx", "1000000", "--per-day", "5000000", "--owner", OWNER, "--vault", VAULT, "--dry"], ctx());
    expect(code).toBe(0);
    const out = printed[0] as { calldata: Hex; schedule: { payerAccountId: string; inner: { type: string; functionParameters: string } }; scheduleCreateHash: string };
    expect(out.schedule.payerAccountId).toBe(OWNER);
    expect(out.schedule.inner.type).toBe("ContractExecuteTransaction");
    expect(out.schedule.inner.functionParameters).toBe(out.calldata.slice(2));
    expect(decodeFunctionData({ abi: takeVaultAbi, data: out.calldata }).functionName).toBe("setLimits");
    expect(out.scheduleCreateHash).toMatch(/^sha256:/);
  });

  it("maps every action name to a valid owner action", () => {
    const f = (o: Record<string, string>) => o;
    expect(actionFromArgs("pause", f({ paused: "false" }))).toEqual({ kind: "pause", paused: false });
    expect(actionFromArgs("revoke-operator", {})).toEqual({ kind: "revokeOperator" });
    expect(actionFromArgs("accept-ownership", {})).toEqual({ kind: "acceptOwnership" });
    expect(actionFromArgs("set-adapter", f({ adapter: ADAPTER, allowed: "false" })).kind).toBe("setAdapter");
    expect(actionFromArgs("approve-rule-template", f({ codehash: HASH })).kind).toBe("approveRuleTemplate");
    expect(actionFromArgs("withdraw", f({ token: USDC, amount: "5" })).kind).toBe("withdraw");
    expect(actionFromArgs("set-operator", f({ operator: ADAPTER })).kind).toBe("setOperator");
    expect(actionFromArgs("set-feed", f({ token: USDC, feed: FEED, "max-staleness": "3600" })).kind).toBe("setFeed");
    expect(actionFromArgs("transfer-ownership", f({ to: "0.0.7001" })).kind).toBe("transferOwnership");
    expect(actionFromArgs("set-limits", f({ token: USDC, "per-tx": "1", "per-day": "2" })).kind).toBe("setLimits");
  });

  it("status and sign go through the service", async () => {
    const h = harness(true);
    const p = await h.service.propose(ACTIONS.pause as never, { owner: OWNER, dryRun: false });
    printed.length = 0;
    expect(await run(["status", p.approval.scheduleId!], ctx(true, { service: async () => h.service }))).toBe(0);
    expect(printed[0]).toMatchObject({ state: "collecting", required: 2 });
    expect(await run(["sign", p.approval.id, "--signer", "0.0.7101"], ctx(true, { service: async () => h.service }))).toBe(0);
    expect(printed[1]).toMatchObject({ signer: "0.0.7101" });
  });
});

describe("owner action types", () => {
  it("OwnerAction is a closed union", () => {
    const kinds: OwnerAction["kind"][] = [...OWNER_ACTION_KINDS];
    expect(kinds).toHaveLength(10);
  });
});
