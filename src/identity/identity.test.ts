// N5: ERC-8004 identity + reputation and the HCS-14 UAID. No network and no database: registry calls are built, decoded and "sent" through
// a fake sender behind the real policy engine; the mirror node is faked. Live reads of the deployed registries are gated by LIVE_READ=1.
import { Hono } from "hono";
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, getAddress, keccak256, pad, toBytes, type Hex } from "viem";
import { describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { parseEnv } from "../config/env.js";
import type { SendResult, TxSender } from "../executor/types.js";
import { errorResponse } from "../api/errors.js";
import { createMockHcsPublisher } from "../hcs/mock.js";
import { canonicalJson, hashJson } from "../lib/hash.js";
import { createManualClock } from "../lib/clock.js";
import type { MirrorClient, MirrorContractLog } from "../lib/mirror.js";
import { evmAddressFromPrivateKey } from "../lib/rpc.js";
import { FIXTURE_PRICES, fakePrices, fixtureCatalog, testProfile } from "../policy/fixtures.js";
import { createPolicyEngine } from "../policy/index.js";
import type { PolicyEngine } from "../shared/ports.js";
import { identityRegistryAbi, reputationRegistryAbi } from "./abis.js";
import { createIdentityDecoder, decodeIdentityCall, encodeGiveFeedback, encodeRegister, encodeSetAgentURI, keccakText } from "./calldata.js";
import { USAGE_TEXT, parseArgs, runCommand } from "./cli-core.js";
import { ERC8004_HEDERA_TESTNET, agentRef, registriesFor } from "./registries.js";
import {
  AGENT_PROFILE,
  REGISTRATION_TYPE,
  RegistrationFileSchema,
  SKEPTIC_PROFILE,
  WELL_KNOWN_REGISTRATION_PATH,
  agentUriFor,
  buildRegistrationFile,
  parseRegistrationDataUri,
  registrationText,
} from "./registration.js";
import { buildReputationRecord, horizonTag, outcomeKind, reputationId, signalOf, type TakeOutcome } from "./reputation.js";
import { registerIdentityRoutes } from "./routes.js";
import { IdentityError, createIdentityService, type IdentityServiceDeps } from "./service.js";
import { signIdentityRecord, verifyIdentityRecord, type IdentityRecordBody } from "./signing.js";
import { createMemoryIdentityStore } from "./store.js";
import { UaidError, aidHash, base58Encode, canonicalizeAgentData, createUaid, parseUaid, verifyUaid } from "./uaid.js";
import { vaultTemplateCodehash } from "./vault.js";

const OPERATOR_KEY = `0x${"11".repeat(32)}`;
const REPORTER_KEY = `0x${"22".repeat(32)}`;
const OPERATOR = getAddress(evmAddressFromPrivateKey(OPERATOR_KEY));
const REPORTER = getAddress(evmAddressFromPrivateKey(REPORTER_KEY));
const TAKE = `0x${"ab".repeat(32)}`;
const THESIS = `sha256:${"cd".repeat(32)}`;
const TS = Date.parse("2026-03-01T12:00:00Z");

const envOf = (extra: Record<string, string> = {}) =>
  parseEnv({
    NETWORK: "testnet",
    HEDERA_TESTNET_OPERATOR_ID: "0.0.1001",
    HEDERA_TESTNET_OPERATOR_KEY: OPERATOR_KEY,
    HCS_AGENT_TOPIC_ID: "0.0.5005",
    AGENT_PUBLIC_URL: "https://agent.example.com",
    ...extra,
  });

const reg = registriesFor(envOf())!;

function fakeSender(): TxSender & { sent: { target: string; calldata: string }[] } {
  const sent: { target: string; calldata: string }[] = [];
  let n = 0;
  return {
    sent,
    accountId: "0.0.1001",
    newTransactionId: () => `0.0.1001@1800000000.${String(++n).padStart(9, "0")}`,
    async sendEvm(tx, options): Promise<SendResult> {
      sent.push({ target: tx.target, calldata: tx.calldata });
      return { txId: options.transactionId, success: true, status: "SUCCESS", balanceChanges: [] };
    },
    async sendNative() {
      throw new Error("not used");
    },
    async lookup() {
      return undefined;
    },
  };
}

const okMirror = (logs: MirrorContractLog[] = []): MirrorClient =>
  ({
    baseUrl: "https://mirror.test",
    callContract: vi.fn(async () => ({ ok: true as const, result: "0x", gasEstimate: 250_000n })),
    getContractLogs: vi.fn(async () => logs),
    getAccount: vi.fn(),
  }) as unknown as MirrorClient;

function engine(allowed: string[] = [reg.identity, reg.reputation]): PolicyEngine {
  const clock = createManualClock(1_800_000_000_000);
  return createPolicyEngine({
    network: "testnet",
    profile: testProfile(),
    catalog: fixtureCatalog(),
    prices: fakePrices(clock, FIXTURE_PRICES),
    clock,
    allowedContracts: allowed,
    decoders: [createIdentityDecoder(reg)],
  });
}

function build(over: { env?: Record<string, string>; deps?: Partial<IdentityServiceDeps> } = {}) {
  const env = envOf(over.env);
  const hcs = createMockHcsPublisher("0.0.5005");
  const store = createMemoryIdentityStore();
  const clock = createManualClock(TS);
  const sender = fakeSender();
  const reporterSender = fakeSender();
  const service = createIdentityService({
    env,
    store,
    hcs,
    clock,
    logger: { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } },
    policy: engine(),
    sender,
    reporter: { address: REPORTER, sender: reporterSender },
    mirror: okMirror(),
    ...over.deps,
  });
  return { env, hcs, store, clock, sender, reporterSender, service };
}

describe("registries", () => {
  it("uses the official Hedera testnet deployments, overridable from env, and nothing on mainnet", () => {
    expect(reg).toMatchObject({ chainId: 296, identity: getAddress(ERC8004_HEDERA_TESTNET.identity), reputation: getAddress(ERC8004_HEDERA_TESTNET.reputation), source: "official" });
    expect(reg.agentRegistry).toBe(`eip155:296:${getAddress(ERC8004_HEDERA_TESTNET.identity)}`);
    const other = registriesFor(envOf({ ERC8004_IDENTITY_REGISTRY_TESTNET: `0x${"12".repeat(20)}` }));
    expect(other).toMatchObject({ source: "env", identity: getAddress(`0x${"12".repeat(20)}`) });
    expect(registriesFor(parseEnv({ NETWORK: "mainnet" }), "mainnet")).toBeUndefined();
    expect(agentRef(296, reg.identity, 7)).toBe(`296:${reg.identity}:7`);
  });
});

describe("HCS-14 UAID", () => {
  const input = { registry: "ERC-8004 ", name: " Living Takes", version: "1.0.0", protocol: "ERC-8004", nativeId: `eip155:296:${OPERATOR}`, skills: [33, 9, 10] };

  it("is deterministic and normalised: case, whitespace and skill order do not change it", () => {
    const a = createUaid(input, { uid: "agent" });
    const b = createUaid({ ...input, registry: "erc-8004", name: "Living Takes", protocol: "erc-8004", skills: [10, 33, 9] }, { uid: "agent" });
    expect(a).toBe(b);
    expect(a).toMatch(/^uaid:aid:[1-9A-HJ-NP-Za-km-z]{60,70};uid=agent;registry=erc-8004;proto=erc-8004;nativeId=eip155:296:0x/);
    expect(canonicalizeAgentData(input).canonicalJson).toBe(
      `{"skills":[9,10,33],"name":"Living Takes","nativeId":"eip155:296:${OPERATOR}","protocol":"erc-8004","registry":"erc-8004","version":"1.0.0"}`,
    );
  });

  it("changes with any of the six canonical inputs but not with routing (uid) or the endpoint", () => {
    const base = aidHash(input);
    expect(aidHash({ ...input, name: "Other" })).not.toBe(base);
    expect(aidHash({ ...input, version: "1.0.1" })).not.toBe(base);
    expect(aidHash({ ...input, nativeId: `eip155:296:${REPORTER}` })).not.toBe(base);
    expect(aidHash({ ...input, skills: [9] })).not.toBe(base);
    expect(createUaid(input, { uid: "a" }).split(";")[0]).toBe(createUaid(input, { uid: "b" }).split(";")[0]);
  });

  it("rejects the reserved skill range and missing fields; parses and verifies", () => {
    expect(() => canonicalizeAgentData({ ...input, skills: [40] })).toThrow(UaidError);
    expect(() => canonicalizeAgentData({ ...input, name: " " })).toThrow(/name is required/);
    const uaid = createUaid(input, { uid: "agent" });
    expect(parseUaid(uaid)).toMatchObject({ target: "aid", params: { uid: "agent", registry: "erc-8004", proto: "erc-8004" } });
    expect(verifyUaid(uaid, input)).toBe(true);
    expect(verifyUaid(uaid, { ...input, name: "Other" })).toBe(false);
    expect(verifyUaid("uaid:aid:nope", input)).toBe(false);
  });

  it("base58 matches known vectors and round-trips leading zeros", () => {
    expect(base58Encode(Buffer.from("hello world"))).toBe("StV1DL6CwTryKyV");
    expect(base58Encode(new Uint8Array([0, 0, 1]))).toBe("112");
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 1, maxLength: 48 }), (bytes) => /^[1-9A-HJ-NP-Za-km-z]+$/.test(base58Encode(bytes))),
      { numRuns: 50 },
    );
  });

  it("agrees with @hashgraphonline/standards-sdk createUaid", async () => {
    // The package's published typings do not list these helpers although the runtime exports them.
    const sdk = (await import("@hashgraphonline/standards-sdk")) as unknown as {
      createUaid(data: object, params?: object): Promise<string>;
      canonicalizeAgentData(data: object): { canonicalJson: string };
    };
    const normalized = canonicalizeAgentData(input).normalized;
    const theirs = await sdk.createUaid(normalized, { uid: "agent", registry: normalized.registry, proto: normalized.protocol, nativeId: normalized.nativeId });
    expect(createUaid(input, { uid: "agent" })).toBe(theirs);
    expect(canonicalizeAgentData(input).canonicalJson).toBe(sdk.canonicalizeAgentData(input).canonicalJson);
  }, 60_000);
});

describe("registration file", () => {
  const uaid = createUaid({ registry: "erc-8004", name: AGENT_PROFILE.name, version: AGENT_PROFILE.version, protocol: "erc-8004", nativeId: `eip155:296:${OPERATOR}`, skills: AGENT_PROFILE.skills }, { uid: "agent" });

  it("has the ERC-8004 shape: type, name, description, services (web, API, HCS topic, DID/UAID), registrations, supportedTrust", () => {
    const file = buildRegistrationFile({
      profile: AGENT_PROFILE,
      network: "testnet",
      uaid,
      registries: reg,
      agentId: 7,
      publicUrl: "https://agent.example.com/",
      hcsTopicId: "0.0.5005",
      operatorAccount: "0.0.1001",
      operatorAddress: OPERATOR,
      policyHash: `sha256:${"aa".repeat(32)}`,
      vaultTemplateCodehash: `0x${"bb".repeat(32)}`,
    });
    expect(RegistrationFileSchema.parse(file)).toBeTruthy();
    expect(file.type).toBe(REGISTRATION_TYPE);
    expect(file.services).toEqual(
      expect.arrayContaining([
        { name: "web", endpoint: "https://agent.example.com/" },
        { name: "api", endpoint: "https://agent.example.com/", version: "living-takes-v1" },
        { name: "HCS", endpoint: "https://hashscan.io/testnet/topic/0.0.5005", topicId: "0.0.5005" },
        { name: "DID", endpoint: uaid, version: "HCS-14" },
      ]),
    );
    expect(file.registrations).toEqual([{ agentId: 7, agentRegistry: reg.agentRegistry }]);
    expect(file).toMatchObject({ active: true, x402Support: false, supportedTrust: ["reputation"], livingTakes: { uaid, hcsTopicId: "0.0.5005", vaultTemplateCodehash: `0x${"bb".repeat(32)}` } });
  });

  it("has no registrations before an agent id exists, and the agentURI is the well-known path (primary) or a data: URI", () => {
    const file = buildRegistrationFile({ profile: AGENT_PROFILE, network: "testnet", uaid, registries: reg });
    expect(file.registrations).toEqual([]);
    expect(agentUriFor(AGENT_PROFILE, file, "https://agent.example.com/")).toBe(`https://agent.example.com${WELL_KNOWN_REGISTRATION_PATH}`);
    expect(agentUriFor(SKEPTIC_PROFILE, file, "https://agent.example.com")).toBe("https://agent.example.com/identity/skeptic/registration.json");
    const dataUri = agentUriFor(AGENT_PROFILE, file);
    expect(dataUri).toMatch(/^data:application\/json;base64,/);
    expect(parseRegistrationDataUri(dataUri)).toEqual(file);
    expect(parseRegistrationDataUri("https://x")).toBeUndefined();
  });

  it("is built by the service from env: operator account, topic, UAID, vault codehash; the Skeptic gets its own UAID and topic", async () => {
    const { service } = build({
      env: { SKEPTIC_HCS_TOPIC_ID: "0.0.6006", X402_SELL_ENABLED: "1" },
      deps: { vaultTemplateCodehash: () => `0x${"bb".repeat(32)}`, policyHash: () => `sha256:${"aa".repeat(32)}` },
    });
    const agent = await service.describe("agent");
    const skeptic = await service.describe("skeptic");
    expect(agent.uaid).not.toBe(skeptic.uaid);
    expect(agent.registration.livingTakes).toMatchObject({ operatorAccount: "0.0.1001", operatorAddress: OPERATOR, hcsTopicId: "0.0.5005", policyHash: `sha256:${"aa".repeat(32)}` });
    expect(skeptic.registration.livingTakes?.hcsTopicId).toBe("0.0.6006");
    expect(agent.registration.x402Support).toBe(true);
    expect(agent.agentUri).toBe(`https://agent.example.com${WELL_KNOWN_REGISTRATION_PATH}`);
    expect(skeptic.agentUri).toBe("https://agent.example.com/identity/skeptic/registration.json");
    await expect(service.describe("nobody")).rejects.toThrow(IdentityError);
    expect(vaultTemplateCodehash(new URL("file:///does/not/exist.json"))).toBeUndefined();
  });

  it("needs an operator key for the UAID", async () => {
    const env = parseEnv({ NETWORK: "testnet" });
    const service = createIdentityService({ env, store: createMemoryIdentityStore(), hcs: createMockHcsPublisher() });
    await expect(service.describe("agent")).rejects.toMatchObject({ code: "no_operator" });
  });

  it("on mainnet (no ERC-8004 registries) rests on an HCS UAID anchored by the signed IDENTITY record", async () => {
    const env = parseEnv({ NETWORK: "mainnet", HEDERA_MAINNET_OPERATOR_ID: "0.0.2002", HEDERA_MAINNET_OPERATOR_KEY: OPERATOR_KEY, HCS_AGENT_TOPIC_ID_MAINNET: "0.0.7007" });
    const hcs = createMockHcsPublisher();
    const service = createIdentityService({ env, store: createMemoryIdentityStore(), hcs });
    const view = await service.describe("agent");
    const input = { registry: "hcs", name: AGENT_PROFILE.name, version: AGENT_PROFILE.version, protocol: "living-takes-v1", nativeId: "hedera:mainnet:0.0.2002", skills: AGENT_PROFILE.skills };
    expect(view).toMatchObject({ network: "mainnet", chainId: 295, registered: false });
    expect(view.registries).toBeUndefined();
    expect(view.uaid).toBe(createUaid(input, { uid: "agent" }));
    expect(verifyUaid(view.uaid, input)).toBe(true);
    expect(parseUaid(view.uaid).params).toMatchObject({ uid: "agent", registry: "hcs", proto: "living-takes-v1", nativeId: "hedera:mainnet:0.0.2002" });
    expect(view.registration.registrations).toEqual([]);
    expect(view.registration.services).toContainEqual(expect.objectContaining({ name: "DID", endpoint: view.uaid, version: "HCS-14" }));
    expect(RegistrationFileSchema.safeParse(view.registration).success).toBe(true);
    await expect(service.register("agent")).rejects.toMatchObject({ code: "no_registry" });
    const published = await service.publishIdentity("agent");
    expect(published).toMatchObject({ published: true, topicId: "0.0.7007" });
    expect(published.record).toMatchObject({ network: "mainnet", chainId: 295, uaid: view.uaid, operatorAccount: "0.0.2002", signature: { signer: OPERATOR } });
    expect(published.record).not.toHaveProperty("agentRegistry");
    expect(await service.verify(hcs.ofType("IDENTITY")[0], { expectedSigner: OPERATOR })).toEqual({ ok: true, signer: OPERATOR });
  });
});

describe("calldata", () => {
  it("encodes register(agentURI) and setAgentURI against the Identity Registry ABI", () => {
    const data = encodeRegister("https://agent.example.com/.well-known/agent-registration.json");
    expect(data.slice(0, 10)).toBe("0xf2c298be"); // register(string)
    expect(decodeFunctionData({ abi: identityRegistryAbi, data })).toMatchObject({ functionName: "register", args: ["https://agent.example.com/.well-known/agent-registration.json"] });
    expect(decodeFunctionData({ abi: identityRegistryAbi, data: encodeSetAgentURI(9n, "ipfs://x") })).toMatchObject({ functionName: "setAgentURI", args: [9n, "ipfs://x"] });
  });

  it("encodes giveFeedback with the fixed-point signature and rejects out-of-range values", () => {
    const args = { agentId: 7n, value: -320n, valueDecimals: 2, tag1: "tradingYield", tag2: "week", endpoint: "https://a/", feedbackURI: "https://a/f.json", feedbackHash: keccakText("{}") };
    const data = encodeGiveFeedback(args);
    expect(decodeFunctionData({ abi: reputationRegistryAbi, data })).toMatchObject({
      functionName: "giveFeedback",
      args: [7n, -320n, 2, "tradingYield", "week", "https://a/", "https://a/f.json", keccak256(toBytes("{}"))],
    });
    expect(() => encodeGiveFeedback({ ...args, valueDecimals: 19 })).toThrow(/0..18/);
    expect(() => encodeGiveFeedback({ ...args, value: 2n ** 127n })).toThrow(/int128/);
  });

  it("the policy decoder knows exactly these calls on exactly these registries", () => {
    const decode = createIdentityDecoder(reg);
    expect(decode(reg.identity, encodeRegister("x"))).toMatchObject({ functionName: "register", tokens: [], amountsIn: [], usesNativeValue: false, riskReducing: false });
    expect(decode(reg.identity, encodeSetAgentURI(1n, "x"))).toBeDefined();
    // a call to the wrong registry, an unlisted function and a different contract are all refused
    expect(decode(reg.reputation, encodeRegister("x"))).toBeUndefined();
    expect(decode(`0x${"99".repeat(20)}`, encodeRegister("x"))).toBeUndefined();
    expect(decodeIdentityCall(reg, reg.identity, "0x095ea7b3".padEnd(138, "0") as Hex)).toBeUndefined();
    const registerNoArg = "0x1aa3a008" as Hex; // register()
    expect(decode(reg.identity, registerNoArg)).toBeUndefined();
  });
});

describe("signed IDENTITY record", () => {
  const body: IdentityRecordBody = {
    kind: "agent_identity",
    version: 1,
    key: "agent",
    name: "Living Takes",
    purpose: "test",
    network: "testnet",
    chainId: 296,
    operatorAccount: "0.0.1001",
    operatorAddress: OPERATOR,
    uaid: "uaid:aid:abc;uid=agent",
    agentUri: "https://agent.example.com/.well-known/agent-registration.json",
    registrationHash: `sha256:${"11".repeat(32)}`,
    issuedAt: "2026-03-01T12:00:00.000Z",
  };

  it("verifies against its own operator and an expected signer, and fails on any tampering", async () => {
    const signed = await signIdentityRecord(OPERATOR_KEY, body);
    expect(signed.signature).toMatchObject({ scheme: "eip191-secp256k1", signer: OPERATOR });
    expect(await verifyIdentityRecord(signed)).toEqual({ ok: true, signer: OPERATOR });
    expect(await verifyIdentityRecord(signed, { expectedSigner: OPERATOR.toLowerCase() })).toMatchObject({ ok: true });
    expect(await verifyIdentityRecord({ ...signed, name: "Evil" })).toMatchObject({ ok: false });
    expect(await verifyIdentityRecord(signed, { expectedSigner: REPORTER })).toMatchObject({ ok: false, reason: expect.stringContaining("expected operator") });
    expect(await verifyIdentityRecord({ ...signed, signature: { ...signed.signature, value: `0x${"00".repeat(65)}` } })).toMatchObject({ ok: false });
    expect(await verifyIdentityRecord({ ...body })).toMatchObject({ ok: false, reason: "missing or unsupported signature" });
    // signed by another key but claiming the operator
    const forged = await signIdentityRecord(REPORTER_KEY, { ...body, operatorAddress: REPORTER });
    expect(await verifyIdentityRecord({ ...forged, operatorAddress: OPERATOR })).toMatchObject({ ok: false });
  });

  it("refuses to sign with a key that is not the operator's", async () => {
    await expect(signIdentityRecord(REPORTER_KEY, body)).rejects.toThrow(/does not belong/);
  });

  it("publishes an IDENTITY envelope with matching hashes, once, and verifies it through the service", async () => {
    const { service, hcs, store } = build();
    const first = await service.publishIdentity("agent");
    expect(first).toMatchObject({ published: true, topicId: "0.0.5005", seq: 1, dryRun: true });
    const [env] = hcs.ofType("IDENTITY");
    expect(env!.hashes).toMatchObject({ identity: hashJson(env!.body), registration: expect.stringMatching(/^sha256:/) });
    expect(await service.verify(env, { expectedSigner: OPERATOR })).toEqual({ ok: true, signer: OPERATOR });
    expect(await service.verify({ ...env!, hashes: { ...env!.hashes, identity: `sha256:${"00".repeat(32)}` } })).toMatchObject({ ok: false, reason: "hashes.identity does not match the body" });
    // identical content: nothing new is published; --dry only signs
    expect(await service.publishIdentity("agent")).toMatchObject({ published: false, seq: 1 });
    expect(hcs.ofType("IDENTITY")).toHaveLength(1);
    expect((await store.getIdentity("agent", "testnet"))?.signedRecord?.signature.signer).toBe(OPERATOR);
    const dry = await service.publishIdentity("skeptic", { dryRun: true });
    expect(dry).toMatchObject({ published: false, seq: 0 });
    expect(hcs.ofType("IDENTITY")).toHaveLength(1);
  });

  it("verifies the first IDENTITY message of a topic read from the mirror node", async () => {
    const { service, hcs } = build();
    await service.publishIdentity("agent");
    const envelope = hcs.ofType("IDENTITY")[0]!;
    const mirror = {
      baseUrl: "x",
      getAccount: vi.fn(async () => ({ account: "0.0.1001", evm_address: OPERATOR.toLowerCase(), balance: { balance: 1 } })),
      getTopicMessages: vi.fn(),
    } as unknown as MirrorClient;
    const reader = await import("../hcs/reader.js");
    const spy = vi.spyOn(reader, "readTopicTimeline").mockResolvedValue([{ topicId: "0.0.5005", seq: 1, consensusTimestamp: "1.1", text: canonicalJson(envelope), envelope }]);
    const verifying = createIdentityService({ env: envOf(), store: createMemoryIdentityStore(), hcs, mirror });
    expect(await verifying.verifyTopic("0.0.5005")).toMatchObject({ ok: true, seq: 1, signer: OPERATOR });
    // setup:hcs opens the topic with an unsigned IDENTITY announcement: the first signed record is the one verified
    const announcement = { ...envelope, body: { name: "Living Takes agent", purpose: "announcement" } } as typeof envelope;
    spy.mockResolvedValue([
      { topicId: "0.0.5005", seq: 1, consensusTimestamp: "1.1", text: canonicalJson(announcement), envelope: announcement },
      { topicId: "0.0.5005", seq: 5, consensusTimestamp: "5.1", text: canonicalJson(envelope), envelope },
    ]);
    expect(await verifying.verifyTopic("0.0.5005")).toMatchObject({ ok: true, seq: 5, signer: OPERATOR });
    spy.mockResolvedValue([{ topicId: "0.0.5005", seq: 1, consensusTimestamp: "1.1", text: canonicalJson(announcement), envelope: announcement }]);
    expect(await verifying.verifyTopic("0.0.5005")).toMatchObject({ ok: false, seq: 1 });
    spy.mockResolvedValue([]);
    expect(await verifying.verifyTopic("0.0.5005")).toMatchObject({ ok: false });
    spy.mockRestore();
  });
});

describe("registration send path", () => {
  it("dry run by default: builds the register calldata, shows the policy verdict, sends nothing", async () => {
    const { service, sender, store } = build();
    const out = await service.register("agent");
    expect(out).toMatchObject({ action: "register", dryRun: true, sent: false, reason: "LIVE_TX is not 1", policy: { outcome: "allow" } });
    expect(out.tx.target).toBe(reg.identity);
    expect(decodeFunctionData({ abi: identityRegistryAbi, data: out.tx.calldata as Hex })).toMatchObject({ functionName: "register", args: [out.agentUri] });
    expect(sender.sent).toEqual([]);
    expect((await store.getIdentity("agent", "testnet"))?.agentUri).toBe(out.agentUri);
  });

  it("LIVE_TX=1: sends through the policy-gated sender and adopts the agent id from the Registered event", async () => {
    const mirror = okMirror();
    const { service, sender } = build({ env: { LIVE_TX: "1" }, deps: { mirror } });
    const view = await service.describe("agent");
    const topics = encodeEventTopics({ abi: identityRegistryAbi, eventName: "Registered", args: { agentId: 42n, owner: OPERATOR } });
    const data = encodeAbiParameters([{ type: "string" }], [view.agentUri]);
    vi.mocked(mirror.getContractLogs).mockResolvedValue([{ address: reg.identity, contract_id: "0.0.7919997", data, index: 0, topics: topics as string[], timestamp: "1.1", transaction_hash: "0x1" }]);
    const out = await service.register("agent");
    expect(out).toMatchObject({ sent: true, dryRun: false, agentId: "42" });
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0]!.target).toBe(reg.identity);
    const after = await service.describe("agent");
    expect(after).toMatchObject({ registered: true, agentId: "42", ref: `296:${reg.identity}:42` });
    expect(after.registration.registrations).toEqual([{ agentId: 42, agentRegistry: reg.agentRegistry }]);
    // already registered with this agentURI: no second transaction
    const again = await service.register("agent");
    expect(again).toMatchObject({ action: "none", sent: false });
    expect(sender.sent).toHaveLength(1);
  });

  it("LIVE_TX=1 with --dry, a policy denial, a missing policy engine or a missing sender never sends", async () => {
    const dry = build({ env: { LIVE_TX: "1" } });
    expect(await dry.service.register("agent", { dryRun: true })).toMatchObject({ sent: false, reason: "dry run requested" });
    expect(dry.sender.sent).toEqual([]);

    // the registries are not on the allowlist -> contract_not_allowed
    const denied = build({ env: { LIVE_TX: "1" }, deps: { policy: engine([`0x${"77".repeat(20)}`]) } });
    const out = await denied.service.register("agent");
    expect(out).toMatchObject({ sent: false, policy: { outcome: "deny" } });
    expect(out.reason).toContain("contract_not_allowed");
    expect(denied.sender.sent).toEqual([]);

    const noPolicy = build({ env: { LIVE_TX: "1" }, deps: { policy: undefined as never } });
    expect((await noPolicy.service.register("agent")).reason).toContain("no policy engine");
    expect(noPolicy.sender.sent).toEqual([]);

    const noSender = build({ env: { LIVE_TX: "1" }, deps: { sender: undefined as never } });
    expect((await noSender.service.register("agent")).reason).toContain("no operator sender");

    const throwing = build({ env: { LIVE_TX: "1" }, deps: { policy: { evaluate: async () => { throw new Error("db down"); }, recordSpend: async () => undefined } } });
    expect((await throwing.service.register("agent")).reason).toContain("policy check failed: db down");
    expect(throwing.sender.sent).toEqual([]);
  });

  it("a failed simulation stops the send", async () => {
    const mirror = okMirror();
    vi.mocked(mirror.callContract).mockResolvedValue({ ok: false, error: "CONTRACT_REVERT_EXECUTED" });
    const { service, sender } = build({ env: { LIVE_TX: "1" }, deps: { mirror } });
    expect(await service.register("agent")).toMatchObject({ sent: false, reason: expect.stringContaining("simulation failed") });
    expect(sender.sent).toEqual([]);
  });
});

describe("reputation on close", () => {
  const outcome: TakeOutcome = {
    takeId: TAKE,
    thesisHash: THESIS,
    pnlUsd: -3.2,
    costUsd: 100,
    killReason: "kill condition priceCross",
    exitSource: "rule",
    openedAt: "2026-02-26T12:00:00.000Z",
    closedAt: "2026-03-01T12:00:00.000Z",
  };

  it("maps realized P&L to the fixed-point yield signal and classifies the outcome", () => {
    expect(signalOf(outcome)).toMatchObject({ value: -320n, valueDecimals: 2, tag1: "tradingYield", tag2: "week", returnPct: -3.2 });
    expect(signalOf({ pnlUsd: 12.345 })).toMatchObject({ value: 1235n, valueDecimals: 2, tag1: "pnlUsd", tag2: "take" });
    expect(signalOf({})).toBeUndefined();
    expect(outcomeKind(outcome)).toBe("loss");
    expect(outcomeKind({ pnlUsd: 5, costUsd: 100 })).toBe("win");
    expect(outcomeKind({ pnlUsd: 0.1, costUsd: 100 })).toBe("flat");
    expect(outcomeKind({})).toBe("unknown");
    expect(horizonTag("2026-03-01T00:00:00Z", "2026-03-01T10:00:00Z")).toBe("day");
    expect(horizonTag("2026-01-01T00:00:00Z", "2026-03-01T00:00:00Z")).toBe("year");
    expect(horizonTag(undefined, undefined)).toBe("");
  });

  it("property: value/valueDecimals always encode into valid giveFeedback calldata", () => {
    fc.assert(
      fc.property(fc.double({ min: -1e7, max: 1e7, noNaN: true }), fc.double({ min: 0.01, max: 1e7, noNaN: true }), (pnlUsd, costUsd) => {
        const rec = buildReputationRecord({ takeId: TAKE, pnlUsd, costUsd }, { registries: reg, agentId: "7", reporter: REPORTER, now: new Date(TS) });
        const call = decodeIdentityCall(reg, rec.tx!.target, rec.tx!.calldata as Hex)!;
        return call.functionName === "giveFeedback" && (call.args[2] as number) === 2;
      }),
      { numRuns: 100 },
    );
  });

  it("builds the record with thesis hash, P&L and kill reason in the off-chain file the feedbackHash commits to", () => {
    const rec = buildReputationRecord(outcome, { registries: reg, agentId: "7", reporter: REPORTER, owner: OPERATOR, publicUrl: "https://agent.example.com/", now: new Date(TS) });
    expect(rec).toMatchObject({ status: "dry_run", outcome: "loss", returnPct: -3.2, agentId: "7", id: reputationId("agent", TAKE) });
    expect(rec.feedback).toMatchObject({ value: "-320", valueDecimals: 2, tag1: "tradingYield", tag2: "week", endpoint: "https://agent.example.com/", feedbackURI: `https://agent.example.com/identity/feedback/${rec.id}.json` });
    expect(rec.file).toMatchObject({
      agentRegistry: reg.agentRegistry,
      agentId: 7,
      clientAddress: `eip155:296:${REPORTER}`,
      value: -320,
      valueDecimals: 2,
      livingTakes: { takeId: TAKE, thesisHash: THESIS, realizedPnlUsd: -3.2, killReason: "kill condition priceCross", exitSource: "rule" },
    });
    expect(rec.feedback!.feedbackHash).toBe(keccakText(canonicalJson(rec.file)));
    expect(decodeFunctionData({ abi: reputationRegistryAbi, data: rec.tx!.calldata as Hex }).args).toEqual([7n, -320n, 2, "tradingYield", "week", "https://agent.example.com/", rec.feedback!.feedbackURI, rec.feedback!.feedbackHash]);
  });

  it("a record is no_signal without P&L, no_registry without registries, unregistered without an agent id, blocked for self-feedback", () => {
    const ctx = { registries: reg, agentId: "7", reporter: REPORTER, now: new Date(TS) };
    expect(buildReputationRecord({ takeId: TAKE }, ctx).status).toBe("no_signal");
    expect(buildReputationRecord(outcome, { now: new Date(TS) }).status).toBe("no_registry");
    expect(buildReputationRecord(outcome, { registries: reg, now: new Date(TS) }).status).toBe("unregistered");
    const self = buildReputationRecord(outcome, { ...ctx, reporter: OPERATOR, owner: OPERATOR });
    expect(self.status).toBe("blocked_self_feedback");
    expect(self.error).toMatch(/rejects feedback from the agent's owner/);
  });

  async function registered(over: Parameters<typeof build>[0] = {}) {
    const t = build(over);
    const view = await t.service.describe("agent");
    await t.store.saveIdentity({
      key: "agent",
      network: "testnet",
      agentId: "7",
      agentRegistry: reg.agentRegistry,
      uaid: view.uaid,
      agentUri: view.agentUri,
      registeredUri: view.agentUri,
      registration: view.registration,
      registrationHash: view.registrationHash,
      dryRun: false,
      updatedAt: new Date(TS).toISOString(),
    });
    return t;
  }

  it("on close: dry-runs giveFeedback, stores the record once and publishes one REPUTATION envelope on the take", async () => {
    const { service, hcs, reporterSender, store } = await registered();
    const rec = await service.recordOutcome(outcome);
    expect(rec).toMatchObject({ status: "dry_run", dryRun: true, outcome: "loss", reporter: REPORTER });
    expect(reporterSender.sent).toEqual([]);
    const [env] = hcs.ofType("REPUTATION");
    expect(env).toMatchObject({
      takeId: TAKE,
      hashes: { thesis: THESIS, record: rec.hash, feedback: hashJson(rec.file) },
      body: { identity: "agent", outcome: "loss", pnlUsd: -3.2, killReason: "kill condition priceCross", feedback: { value: "-320", tag1: "tradingYield" }, onchain: { sent: false, dryRun: true } },
    });
    expect(await service.feedbackFile(rec.id)).toBe(canonicalJson(rec.file));
    // idempotent: the same take again changes nothing
    const again = await service.recordOutcome(outcome);
    expect(again.hash).toBe(rec.hash);
    expect(hcs.ofType("REPUTATION")).toHaveLength(1);
    expect(await store.listReputation()).toHaveLength(1);
  });

  it("LIVE_TX=1: the reporter account sends giveFeedback through the policy gate, once", async () => {
    const { service, reporterSender, sender } = await registered({ env: { LIVE_TX: "1" } });
    const rec = await service.recordOutcome(outcome);
    expect(rec).toMatchObject({ status: "sent", dryRun: false, txId: expect.stringContaining("0.0.1001@") });
    expect(reporterSender.sent).toHaveLength(1);
    expect(reporterSender.sent[0]!.target).toBe(reg.reputation);
    expect(sender.sent).toEqual([]);
    await service.recordOutcome(outcome);
    expect(reporterSender.sent).toHaveLength(1);
  });

  it("LIVE_TX=1 but the reporter is the agent owner: the registry would revert, so nothing is sent", async () => {
    const { service, reporterSender, hcs } = await registered({ env: { LIVE_TX: "1" }, deps: { reporter: { address: OPERATOR, sender: fakeSender() } } });
    const rec = await service.recordOutcome(outcome);
    expect(rec.status).toBe("blocked_self_feedback");
    expect(reporterSender.sent).toEqual([]);
    expect(hcs.ofType("REPUTATION")).toHaveLength(1);
  });

  it("an unregistered agent keeps the record as 'unregistered' and completes it once an agent id exists", async () => {
    const t = build();
    expect((await t.service.recordOutcome(outcome)).status).toBe("unregistered");
    const view = await t.service.describe("agent");
    await t.store.saveIdentity({ key: "agent", network: "testnet", agentId: "7", uaid: view.uaid, agentUri: view.agentUri, registration: view.registration, registrationHash: view.registrationHash, dryRun: false, updatedAt: new Date(TS).toISOString() });
    const next = await t.service.recordOutcome(outcome);
    expect(next).toMatchObject({ status: "dry_run", agentId: "7" });
    expect(t.hcs.ofType("REPUTATION")).toHaveLength(2);
    expect((await t.store.listReputation()).map((r) => r.status)).toEqual(["dry_run"]);
  });

  it("the Skeptic's identity gets its own record per take and its attribution string once registered", async () => {
    const { service, store } = await registered({ env: { SKEPTIC_IDENTITY: "11155111:0xabc:7" } });
    expect(await service.skepticIdentity()).toBe("11155111:0xabc:7");
    const view = await service.describe("skeptic");
    await store.saveIdentity({ key: "skeptic", network: "testnet", agentId: "8", uaid: view.uaid, agentUri: view.agentUri, registration: view.registration, registrationHash: view.registrationHash, dryRun: false, updatedAt: new Date(TS).toISOString() });
    expect(await service.skepticIdentity()).toBe(`296:${reg.identity}:8`);
    const a = await service.recordOutcome(outcome);
    const s = await service.recordOutcome({ ...outcome, identityKey: "skeptic" });
    expect(a.id).not.toBe(s.id);
    expect(s).toMatchObject({ identityKey: "skeptic", agentId: "8", status: "dry_run" });
  });

  it("sweep records closed takes from the outcome source and skips ones that fail", async () => {
    const outcomes = {
      pendingTakeIds: vi.fn(async () => [TAKE, `0x${"ee".repeat(32)}`]),
      outcomeOf: vi.fn(async (id: string): Promise<TakeOutcome | undefined> => {
        if (id !== TAKE) throw new Error("db error");
        return outcome;
      }),
    };
    const { service, hcs } = await registered({ deps: { outcomes } });
    expect(await service.sweep()).toEqual({ recorded: 1, retried: 0, failed: 1 });
    expect(hcs.ofType("REPUTATION")).toHaveLength(1);
    expect((await service.recordForTake(TAKE))?.takeId).toBe(TAKE);
  });
});

describe("routes", () => {
  async function app() {
    const t = build();
    const hono = new Hono();
    hono.onError((err, c) => errorResponse(c, err));
    registerIdentityRoutes(hono, { identity: t.service });
    return { ...t, hono };
  }

  it("serves the registration file at the well-known path as canonical JSON", async () => {
    const { hono, service } = await app();
    const res = await hono.request(WELL_KNOWN_REGISTRATION_PATH);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    const text = await res.text();
    expect(text).toBe(registrationText((await service.describe("agent")).registration));
    expect(RegistrationFileSchema.parse(JSON.parse(text)).name).toBe("Living Takes");
    expect(await (await hono.request("/identity/skeptic/registration.json")).text()).toBe(await service.registrationText("skeptic"));
  });

  it("lists identities, one identity, reputation records and feedback files; unknown ones are 404", async () => {
    const { hono, service, store } = await app();
    const list = (await (await hono.request("/identity")).json()) as { registries: { agentRegistry: string }; identities: { key: string; uaid: string }[] };
    expect(list.registries.agentRegistry).toBe(reg.agentRegistry);
    expect(list.identities.map((i) => i.key)).toEqual(["agent", "skeptic"]);
    const view = await service.describe("agent");
    await store.saveIdentity({ key: "agent", network: "testnet", agentId: "7", uaid: view.uaid, agentUri: view.agentUri, registration: view.registration, registrationHash: view.registrationHash, dryRun: false, updatedAt: new Date(TS).toISOString() });
    const rec = await service.recordOutcome({ takeId: TAKE, pnlUsd: 2, costUsd: 100 });
    expect(((await (await hono.request("/identity/agent")).json()) as { identity: { agentId: string } }).identity.agentId).toBe("7");
    expect(((await (await hono.request("/identity/agent/reputation")).json()) as { records: { id: string }[] }).records.map((r) => r.id)).toEqual([rec.id]);
    const file = await hono.request(`/identity/feedback/${rec.id}.json`);
    expect(keccakText(await file.text())).toBe(rec.feedback!.feedbackHash);
    expect((await hono.request("/identity/feedback/rep_0000000000000000.json")).status).toBe(404);
    expect((await hono.request("/identity/feedback/bad.json")).status).toBe(404);
    expect((await hono.request("/identity/ghost")).status).toBe(404);
    expect((await hono.request("/identity/BAD KEY")).status).toBe(404);
  });

  it("answers 404 when no operator is configured", async () => {
    const service = createIdentityService({ env: parseEnv({ NETWORK: "testnet" }), store: createMemoryIdentityStore(), hcs: createMockHcsPublisher() });
    const hono = new Hono();
    hono.onError((err, c) => errorResponse(c, err));
    registerIdentityRoutes(hono, { identity: service });
    const res = await hono.request(WELL_KNOWN_REGISTRATION_PATH);
    expect(res.status).toBe(404);
  });
});

describe("CLI", () => {
  it("parses commands, --take <id> and --take=<id>, boolean flags", () => {
    expect(parseArgs(["reputation", "--take", TAKE, "--dry"])).toEqual({ command: "reputation", flags: { take: TAKE, dry: true } });
    expect(parseArgs(["register", "--key=skeptic", "--dry"])).toEqual({ command: "register", flags: { key: "skeptic", dry: true } });
    expect(parseArgs(["nope"]).command).toBeUndefined();
    expect(USAGE_TEXT).toContain("identity register");
  });

  async function run(argv: string[], over: Parameters<typeof build>[0] = {}) {
    const t = build(over);
    const printed: unknown[] = [];
    const code = await runCommand(parseArgs(argv), { identity: t.service, print: (v) => printed.push(v) });
    return { ...t, code, printed };
  }

  it("show / uaid print the registries, UAID and canonical inputs", async () => {
    const shown = await run(["show"]);
    expect(shown.code).toBe(0);
    expect(shown.printed[0]).toMatchObject({ network: "testnet", registries: { chainId: 296 }, identities: [{ key: "agent", registered: false }, { key: "skeptic" }] });
    const u = await run(["uaid", "--key=skeptic"]);
    expect((u.printed[0] as { uaid: string; canonical: string }).uaid).toMatch(/^uaid:aid:/);
    expect(JSON.parse((u.printed[0] as { canonical: string }).canonical)).toMatchObject({ name: "Living Takes Skeptic", protocol: "erc-8004" });
  });

  it("register --dry prints the calldata and sends nothing even with LIVE_TX=1", async () => {
    const r = await run(["register", "--dry"], { env: { LIVE_TX: "1" } });
    expect(r.code).toBe(0);
    expect(r.printed[0]).toMatchObject({ action: "register", sent: false, dryRun: true });
    expect(r.sender.sent).toEqual([]);
  });

  it("publish / verify round trip, and verify fails when nothing was published", async () => {
    const t = build();
    const out: unknown[] = [];
    const ctx = { identity: t.service, print: (v: unknown) => out.push(v) };
    expect(await runCommand(parseArgs(["verify"]), ctx)).toBe(1);
    expect(await runCommand(parseArgs(["publish"]), ctx)).toBe(0);
    expect(await runCommand(parseArgs(["verify"]), ctx)).toBe(0);
    expect(out[out.length - 1]).toMatchObject({ ok: true, signer: OPERATOR });
  });

  it("reputation --take records the closed take; an unknown take exits 1", async () => {
    const outcomes = { pendingTakeIds: async () => [], outcomeOf: async (id: string) => (id === TAKE ? ({ takeId: TAKE, pnlUsd: 1, costUsd: 50 } as TakeOutcome) : undefined) };
    const ok = await run(["reputation", "--take", TAKE, "--dry"], { deps: { outcomes } });
    expect(ok.code).toBe(0);
    expect(ok.printed[0]).toMatchObject({ record: { takeId: TAKE, status: "unregistered" } });
    const missing = await run(["reputation", "--take", `0x${"01".repeat(32)}`, "--dry"], { deps: { outcomes } });
    expect(missing.code).toBe(1);
  });

  it("sync reads the agent id from the Registered event on the mirror node", async () => {
    const mirror = okMirror();
    const t = build({ deps: { mirror } });
    const view = await t.service.describe("agent");
    const topics = encodeEventTopics({ abi: identityRegistryAbi, eventName: "Registered", args: { agentId: 5n, owner: OPERATOR } });
    const other = encodeEventTopics({ abi: identityRegistryAbi, eventName: "Registered", args: { agentId: 6n, owner: REPORTER } });
    vi.mocked(mirror.getContractLogs).mockResolvedValue([
      { address: reg.identity, contract_id: "0.0.7919997", data: encodeAbiParameters([{ type: "string" }], [view.agentUri]), index: 0, topics: other as string[], timestamp: "1.1", transaction_hash: "0x1" },
      { address: reg.identity, contract_id: "0.0.7919997", data: encodeAbiParameters([{ type: "string" }], ["https://someone-else"]), index: 1, topics: topics as string[], timestamp: "1.2", transaction_hash: "0x2" },
      { address: reg.identity, contract_id: "0.0.7919997", data: encodeAbiParameters([{ type: "string" }], [view.agentUri]), index: 2, topics: topics as string[], timestamp: "1.3", transaction_hash: "0x3" },
    ]);
    const printed: unknown[] = [];
    expect(await runCommand(parseArgs(["sync"]), { identity: t.service, print: (v) => printed.push(v) })).toBe(0);
    expect(printed[0]).toEqual({ key: "agent", agentId: "5" });
    expect(pad(OPERATOR.toLowerCase() as Hex, { size: 32 })).toBe(topics[2]);
  });
});

// Live READ-ONLY checks of the official deployments (mirror node + JSON-RPC eth_call). Nothing is sent.
describe.skipIf(!process.env.LIVE_READ)("ERC-8004 registries on Hedera testnet (LIVE_READ)", () => {
  it("both registries exist on the mirror node, the Reputation Registry points at the Identity Registry, and the ABIs answer", async () => {
    const { createMirrorClient } = await import("../lib/mirror.js");
    const { createRpcClient } = await import("../lib/rpc.js");
    const env = parseEnv({ NETWORK: "testnet" });
    const mirror = createMirrorClient("https://testnet.mirrornode.hedera.com");
    for (const [address, id] of [
      [ERC8004_HEDERA_TESTNET.identity, ERC8004_HEDERA_TESTNET.identityContractId],
      [ERC8004_HEDERA_TESTNET.reputation, ERC8004_HEDERA_TESTNET.reputationContractId],
    ] as const) {
      const res = await fetch(`https://testnet.mirrornode.hedera.com/api/v1/contracts/${address}`);
      const json = (await res.json()) as { contract_id: string; deleted: boolean };
      expect(json).toMatchObject({ contract_id: id, deleted: false });
    }
    expect(mirror.baseUrl).toContain("testnet");
    const rpc = createRpcClient(env, "testnet");
    const r = registriesFor(env)!;
    expect(getAddress(await rpc.readContract({ address: r.reputation, abi: reputationRegistryAbi, functionName: "getIdentityRegistry" }))).toBe(r.identity);
    expect(await rpc.readContract({ address: r.identity, abi: identityRegistryAbi, functionName: "getVersion" })).toMatch(/^\d+\.\d+/);
    expect(await rpc.readContract({ address: r.reputation, abi: reputationRegistryAbi, functionName: "getVersion" })).toMatch(/^\d+\.\d+/);
  }, 60_000);
});
