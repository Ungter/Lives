// Identity service (N5): ERC-8004 registration + reputation and the HCS-14 UAID, for the agent and the Skeptic's fading identity.
// Every send path (register, setAgentURI, giveFeedback) is: calldata restricted to the three allowed calls on the two registries
// -> PolicyEngine postCore (when LIVE_TX=1 a missing engine refuses the send) -> LIVE_TX=1 and no dryRun -> a TxSender. Anything else
// builds, hashes, stores and publishes the record only (dry run, the default).
import { decodeEventLog, getAbiItem, pad, toEventSelector, type Hex } from "viem";
import type { Env } from "../config/env.js";
import { agentTopicFor, operatorFor, skepticTopicFor } from "../config/env.js";
import { networkInfo } from "../config/networks.js";
import type { TxSender } from "../executor/types.js";
import { buildEnvelope } from "../hcs/envelope.js";
import { readTopicTimeline } from "../hcs/reader.js";
import { canonicalJson, hashJson } from "../lib/hash.js";
import { createLogger, type Logger } from "../lib/log.js";
import type { MirrorClient } from "../lib/mirror.js";
import { evmAddressFromPrivateKey, type HederaPublicClient } from "../lib/rpc.js";
import { systemClock } from "../lib/clock.js";
import type { Clock, HcsPublisher, PolicyEngine } from "../shared/ports.js";
import type { JsonObject, Network, TxRequest } from "../shared/schemas.js";
import { identityRegistryAbi, reputationRegistryAbi } from "./abis.js";
import { decodeIdentityCall, registerTx, setAgentUriTx } from "./calldata.js";
import type { OutcomeSource } from "./outcomes.js";
import { agentRef, registriesFor, type Erc8004Registries } from "./registries.js";
import {
  AGENT_PROFILE,
  DEFAULT_PROFILES,
  PRIMARY_IDENTITY_KEY,
  agentUriFor,
  buildRegistrationFile,
  registrationHash,
  type AgentIdentityProfile,
  type RegistrationFile,
} from "./registration.js";
import { buildReputationRecord, type ReputationRecord, type TakeOutcome } from "./reputation.js";
import { identityRecordHash, signIdentityRecord, toJsonObject, verifyIdentityRecord, type IdentityRecordBody, type SignedIdentityRecord, type VerifyResult } from "./signing.js";
import type { IdentityRow, IdentityStore } from "./store.js";
import { createUaid, type AgentDataInput } from "./uaid.js";

/** HCS-14 registry namespace where no ERC-8004 registry exists: the identity is anchored by its signed IDENTITY record on HCS. */
export const UAID_REGISTRY_HCS = "hcs";
/** HCS-14 protocol of the agent's own API (the registration file's "api" service version). */
export const UAID_PROTOCOL = "living-takes-v1";

export class IdentityError extends Error {
  constructor(
    readonly code: "unknown_identity" | "no_operator" | "no_registry" | "not_registered" | "send_refused" | "invalid",
    message: string,
  ) {
    super(message);
    this.name = "IdentityError";
  }
}

export interface IdentityServiceDeps {
  env: Env;
  network?: Network;
  store: IdentityStore;
  hcs: HcsPublisher;
  clock?: Clock;
  logger?: Logger;
  /** Closed-take outcomes (reputation). Without it only explicit `recordOutcome` calls work. */
  outcomes?: OutcomeSource;
  /** Gate for every live send. Absent: dry runs are fine, a live send is refused. */
  policy?: PolicyEngine;
  /** Sends register / setAgentURI as the operator (the agent owner). */
  sender?: TxSender;
  /** The account that reports feedback (must not own or operate the agent) and its sender. */
  reporter?: { address: string; sender?: TxSender };
  mirror?: MirrorClient;
  rpc?: HederaPublicClient;
  profiles?: readonly AgentIdentityProfile[];
  /** sha256 of the compiled policy parameters (embedded in the registration file and the signed record). */
  policyHash?: () => Promise<string | undefined> | string | undefined;
  /** keccak256 of the TakeVault runtime bytecode. */
  vaultTemplateCodehash?: () => Promise<string | undefined> | string | undefined;
  /** Test seam: operator credentials instead of env. */
  operator?: { accountId: string; privateKeyHex: string };
}

export interface IdentityView {
  key: string;
  name: string;
  network: Network;
  chainId: number;
  registries?: Erc8004Registries;
  uaid: string;
  agentUri: string;
  registration: RegistrationFile;
  registrationHash: string;
  operatorAccount: string;
  operatorAddress: string;
  agentId?: string;
  /** `<chainId>:<identityRegistry>:<agentId>` when registered. */
  ref?: string;
  registered: boolean;
  registerTx?: string;
  hcs?: { topicId: string; seq: number; dryRun: boolean };
  signedRecord?: SignedIdentityRecord;
}

export interface SendOutcome {
  /** Function name that was (or would be) called. */
  action: string;
  tx: TxRequest;
  dryRun: boolean;
  sent: boolean;
  txId?: string;
  /** Why nothing was sent although it could have been (policy verdict, missing sender...). */
  reason?: string;
  policy?: { outcome: "allow" | "deny" | "needs_approval"; reasons: string[] };
}

export interface RegisterResult extends SendOutcome {
  key: string;
  agentUri: string;
  registrationHash: string;
  agentId?: string;
}

export interface PublishResult {
  key: string;
  record: SignedIdentityRecord;
  hash: string;
  topicId: string;
  seq: number;
  dryRun: boolean;
  /** False when an identical record was already published (nothing new was sent). */
  published: boolean;
}

export interface SweepSummary {
  recorded: number;
  retried: number;
  failed: number;
}

export type IdentityService = ReturnType<typeof createIdentityService>;

const GAS_MARGIN_PERCENT = 130n;
const FALLBACK_GAS = 600_000;
const MAX_GAS = 3_000_000;
const REGISTERED_TOPIC = toEventSelector(getAbiItem({ abi: identityRegistryAbi, name: "Registered" }));

export function createIdentityService(deps: IdentityServiceDeps) {
  const { env, store, hcs } = deps;
  const network = deps.network ?? env.NETWORK;
  const clock = deps.clock ?? systemClock;
  const logger = deps.logger ?? createLogger("identity");
  const profiles = deps.profiles ?? DEFAULT_PROFILES;
  const registries = registriesFor(env, network);
  const chainId = networkInfo(network).chainId;
  const publicUrl = env.AGENT_PUBLIC_URL;
  const now = (): Date => new Date(clock.now());

  const operatorCreds = (): { accountId: string; privateKeyHex: string } | undefined => deps.operator ?? operatorFor(env, network);
  const needOperator = (): { accountId: string; privateKeyHex: string; address: string } => {
    const creds = operatorCreds();
    if (!creds) throw new IdentityError("no_operator", `no operator key for ${network}: set HEDERA_${network.toUpperCase()}_OPERATOR_ID and HEDERA_${network.toUpperCase()}_OPERATOR_KEY`);
    return { ...creds, address: evmAddressFromPrivateKey(creds.privateKeyHex) };
  };

  const profileOf = (key: string): AgentIdentityProfile => {
    const profile = profiles.find((p) => p.key === key);
    if (!profile) throw new IdentityError("unknown_identity", `unknown identity "${key}" (known: ${profiles.map((p) => p.key).join(", ")})`);
    return profile;
  };

  const topicFor = (key: string): string | undefined => (key === "skeptic" ? (skepticTopicFor(env, network) ?? agentTopicFor(env, network)) : agentTopicFor(env, network));

  const maybe = async <T>(f: (() => Promise<T | undefined> | T | undefined) | undefined): Promise<T | undefined> => {
    try {
      return f ? await f() : undefined;
    } catch (err) {
      logger.warn("identity input unavailable", { err: err instanceof Error ? err.message : String(err) });
      return undefined;
    }
  };

  /** Agent id from the store, or a numeric SKEPTIC_IDENTITY for the Skeptic. */
  const knownAgentId = (key: string, row: IdentityRow | undefined): string | undefined => {
    if (row?.agentId) return row.agentId;
    if (key === "skeptic" && env.SKEPTIC_IDENTITY && /^\d+$/.test(env.SKEPTIC_IDENTITY)) return env.SKEPTIC_IDENTITY;
    return undefined;
  };

  /**
   * UAID of an identity (HCS-14 uaid:aid; uid = identity key). Where the ERC-8004 registries exist (testnet) it is the AID of
   * {erc-8004, name, version, erc-8004, eip155 CAIP-10 of the operator, skills}. Hedera mainnet has no ERC-8004 deployment (checked
   * 2026-12-06), so there the identity rests on the UAID alone: {hcs, name, version, living-takes-v1, hedera CAIP-10 of the operator
   * account, skills}, anchored by the operator-signed IDENTITY record on the agent topic (publishIdentity) instead of a registry entry.
   */
  function uaidInput(profile: AgentIdentityProfile): AgentDataInput {
    const operator = needOperator();
    if (registries) return { registry: "erc-8004", name: profile.name, version: profile.version, protocol: "erc-8004", nativeId: `eip155:${chainId}:${operator.address}`, skills: profile.skills };
    return { registry: UAID_REGISTRY_HCS, name: profile.name, version: profile.version, protocol: UAID_PROTOCOL, nativeId: `hedera:${network}:${operator.accountId}`, skills: profile.skills };
  }
  const uaidFor = (profile: AgentIdentityProfile): string => createUaid(uaidInput(profile), { uid: profile.key });

  async function describe(key: string): Promise<IdentityView> {
    const profile = profileOf(key);
    const operator = needOperator();
    const row = await store.getIdentity(key, network);
    const agentId = knownAgentId(key, row);
    const uaid = uaidFor(profile);
    const topic = topicFor(key);
    const [policyHash, vaultTemplateCodehash] = await Promise.all([maybe(deps.policyHash), maybe(deps.vaultTemplateCodehash)]);
    const registration = buildRegistrationFile({
      profile,
      network,
      uaid,
      ...(registries ? { registries } : {}),
      ...(agentId !== undefined ? { agentId } : {}),
      ...(publicUrl ? { publicUrl } : {}),
      ...(topic ? { hcsTopicId: topic } : {}),
      operatorAccount: operator.accountId,
      operatorAddress: operator.address,
      ...(policyHash ? { policyHash } : {}),
      ...(vaultTemplateCodehash ? { vaultTemplateCodehash } : {}),
      x402Support: env.X402_SELL_ENABLED,
    });
    return {
      key,
      name: profile.name,
      network,
      chainId,
      ...(registries ? { registries } : {}),
      uaid,
      agentUri: agentUriFor(profile, registration, publicUrl),
      registration,
      registrationHash: registrationHash(registration),
      operatorAccount: operator.accountId,
      operatorAddress: operator.address,
      ...(agentId !== undefined ? { agentId } : {}),
      ...(agentId !== undefined && registries ? { ref: agentRef(registries.chainId, registries.identity, agentId) } : {}),
      registered: agentId !== undefined,
      ...(row?.registerTx ? { registerTx: row.registerTx } : {}),
      ...(row?.hcs ? { hcs: row.hcs } : {}),
      ...(row?.signedRecord ? { signedRecord: row.signedRecord } : {}),
    };
  }

  async function persist(view: IdentityView, patch: Partial<IdentityRow> = {}): Promise<void> {
    const row = await store.getIdentity(view.key, network);
    await store.saveIdentity({
      key: view.key,
      network,
      ...(view.agentId ? { agentId: view.agentId } : {}),
      ...(view.registries ? { agentRegistry: view.registries.agentRegistry } : {}),
      uaid: view.uaid,
      agentUri: view.agentUri,
      registration: view.registration,
      registrationHash: view.registrationHash,
      ownerAddress: view.operatorAddress,
      ...(row?.registeredUri ? { registeredUri: row.registeredUri } : {}),
      ...(row?.registerTx ? { registerTx: row.registerTx } : {}),
      dryRun: row?.dryRun ?? true,
      ...(row?.signedRecord ? { signedRecord: row.signedRecord } : {}),
      ...(row?.hcs ? { hcs: row.hcs } : {}),
      ...patch,
      updatedAt: now().toISOString(),
    });
  }

  // --- the one send path ------------------------------------------------------------------------------------------------------

  async function gatedSend(tx: TxRequest, who: "operator" | "reporter", options: { dryRun?: boolean; takeId?: string } = {}): Promise<SendOutcome> {
    const reg = registries;
    const call = reg ? decodeIdentityCall(reg, tx.target, tx.calldata as Hex) : undefined;
    const base = { action: call?.functionName ?? "unknown", tx };
    if (!reg || !call) return { ...base, dryRun: true, sent: false, reason: "calldata is not a permitted ERC-8004 call (register, setAgentURI, giveFeedback on the configured registries)" };

    let policy: SendOutcome["policy"];
    let policyError: string | undefined;
    if (deps.policy) {
      try {
        const decision = await deps.policy.evaluate("postCore", {
          network,
          phase: "execute",
          toolName: "erc8004_identity_tool",
          action: call.functionName,
          tx,
          ...(options.takeId ? { takeId: options.takeId } : {}),
          usdValue: 0,
          actor: "agent",
        });
        policy = { outcome: decision.outcome, reasons: decision.reasons.filter((r) => r.severity !== "info").map((r) => `${r.rule}: ${r.message}`) };
      } catch (err) {
        policyError = err instanceof Error ? err.message : String(err);
      }
    }
    const live = env.LIVE_TX && options.dryRun !== true;
    if (!live) {
      const why = env.LIVE_TX ? "dry run requested" : "LIVE_TX is not 1";
      return { ...base, dryRun: true, sent: false, ...(policy ? { policy } : {}), reason: policyError ? `${why}; policy check unavailable: ${policyError}` : why };
    }
    if (policyError) return { ...base, dryRun: true, sent: false, reason: `policy check failed: ${policyError}` };
    if (!deps.policy) return { ...base, dryRun: true, sent: false, reason: "no policy engine configured: refusing a live send" };
    if (policy?.outcome !== "allow") return { ...base, dryRun: true, sent: false, ...(policy ? { policy } : {}), reason: `policy ${policy?.outcome}${policy?.reasons.length ? `: ${policy.reasons.join("; ")}` : ""}` };
    const sender = who === "operator" ? deps.sender : deps.reporter?.sender;
    if (!sender) return { ...base, dryRun: true, sent: false, policy, reason: `LIVE_TX=1 but no ${who} sender is configured` };

    let gas = FALLBACK_GAS;
    if (deps.mirror) {
      const from = who === "operator" ? needOperator().address : deps.reporter?.address;
      const sim = await deps.mirror.callContract({ ...(from ? { from } : {}), to: tx.target, data: tx.calldata, estimate: true, gas: MAX_GAS });
      if (!sim.ok) return { ...base, dryRun: true, sent: false, policy, reason: `simulation failed: ${sim.error}${sim.detail ? ` (${sim.detail})` : ""}` };
      if (sim.gasEstimate) gas = Number((sim.gasEstimate * GAS_MARGIN_PERCENT) / 100n);
    }
    const transactionId = sender.newTransactionId();
    try {
      const result = await sender.sendEvm(tx, { gas: Math.min(Math.max(gas, 100_000), MAX_GAS), transactionId });
      if (!result.success) return { ...base, dryRun: false, sent: false, txId: result.txId, policy, reason: `transaction ${result.status}` };
      return { ...base, dryRun: false, sent: true, txId: result.txId, policy };
    } catch (err) {
      // Unknown outcome: report the pre-allocated id so it can be reconciled from the mirror node; never retried here.
      logger.error("identity send outcome unknown", { transactionId, err: err instanceof Error ? err.message : String(err) });
      return { ...base, dryRun: false, sent: false, txId: transactionId, policy, reason: `send failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  // --- registration ----------------------------------------------------------------------------------------------------------

  /** Reads the Registered events of the Identity Registry and adopts the agent id minted for this identity's agentURI. */
  async function syncAgentId(key: string): Promise<string | undefined> {
    if (!registries || !deps.mirror) return undefined;
    const view = await describe(key);
    const owner = pad(view.operatorAddress.toLowerCase() as Hex, { size: 32 });
    const logs = await deps.mirror.getContractLogs(registries.identity, { topic0: REGISTERED_TOPIC, limit: 100 });
    let found: string | undefined;
    for (const log of logs) {
      if ((log.topics[2] ?? "").toLowerCase() !== owner) continue;
      try {
        const ev = decodeEventLog({ abi: identityRegistryAbi, eventName: "Registered", data: log.data as Hex, topics: log.topics as [Hex, ...Hex[]] });
        // The agentURI tells the agent's registration from the Skeptic's (same owner, different file).
        if (ev.args.agentURI === view.agentUri) found = ev.args.agentId.toString();
      } catch {
        // not a Registered event of this ABI
      }
    }
    if (found && found !== view.agentId) {
      await persist({ ...view, agentId: found }, { agentId: found, dryRun: false, registeredUri: view.agentUri });
    }
    return found ?? view.agentId;
  }

  async function register(key: string, options: { dryRun?: boolean } = {}): Promise<RegisterResult> {
    if (!registries) throw new IdentityError("no_registry", `no ERC-8004 registries on ${network} (capability off or not verified)`);
    const view = await describe(key);
    const prior = await store.getIdentity(key, network);
    await persist(view);
    const common = { key, agentUri: view.agentUri, registrationHash: view.registrationHash };
    if (view.agentId !== undefined && prior?.registeredUri === view.agentUri) {
      const tx = setAgentUriTx(registries, BigInt(view.agentId), view.agentUri);
      return { ...common, agentId: view.agentId, action: "none", tx, dryRun: true, sent: false, reason: "already registered with this agentURI" };
    }
    const tx = view.agentId !== undefined ? setAgentUriTx(registries, BigInt(view.agentId), view.agentUri) : registerTx(registries, view.agentUri);
    const out = await gatedSend(tx, "operator", options);
    let agentId = view.agentId;
    if (out.sent && out.txId) {
      await persist(view, { registerTx: out.txId, dryRun: false, registeredUri: view.agentUri });
      if (agentId === undefined) agentId = await syncAgentId(key).catch(() => undefined);
    }
    return { ...common, ...(agentId !== undefined ? { agentId } : {}), ...out };
  }

  // --- signed IDENTITY record ---------------------------------------------------------------------------------------------

  const stable = (r: SignedIdentityRecord): string => hashJson({ ...r, issuedAt: undefined, signature: undefined });

  async function publishIdentity(key: string, options: { force?: boolean; dryRun?: boolean } = {}): Promise<PublishResult> {
    const view = await describe(key);
    const operator = needOperator();
    const profile = profileOf(key);
    const topic = topicFor(key);
    const [policyHash, vaultTemplateCodehash] = await Promise.all([maybe(deps.policyHash), maybe(deps.vaultTemplateCodehash)]);
    const body: IdentityRecordBody = {
      kind: "agent_identity",
      version: 1,
      key,
      name: profile.name,
      purpose: profile.description,
      network,
      chainId,
      operatorAccount: operator.accountId,
      operatorAddress: operator.address,
      uaid: view.uaid,
      ...(registries ? { agentRegistry: registries.agentRegistry } : {}),
      ...(view.agentId !== undefined ? { agentId: view.agentId } : {}),
      agentUri: view.agentUri,
      registrationHash: view.registrationHash,
      ...(policyHash ? { policyHash } : {}),
      ...(vaultTemplateCodehash ? { vaultTemplateCodehash } : {}),
      ...(topic ? { hcsTopicId: topic } : {}),
      issuedAt: now().toISOString(),
    };
    const record = await signIdentityRecord(operator.privateKeyHex, body);
    const previous = view.signedRecord;
    if (previous && view.hcs && !options.force && stable(previous) === stable(record)) {
      return { key, record: previous, hash: identityRecordHash(previous), topicId: view.hcs.topicId, seq: view.hcs.seq, dryRun: view.hcs.dryRun, published: false };
    }
    // --dry signs and returns the record without publishing or storing it.
    if (options.dryRun) return { key, record, hash: identityRecordHash(record), topicId: topic ?? "", seq: 0, dryRun: true, published: false };
    const envelope = buildEnvelope({
      type: "IDENTITY",
      hashes: { identity: identityRecordHash(record), registration: view.registrationHash as `sha256:${string}` },
      body: toJsonObject(record),
      ts: now(),
    });
    const sent = await hcs.publish(envelope, topic ? { topicId: topic } : undefined);
    await persist(view, { signedRecord: record, hcs: { topicId: sent.topicId, seq: sent.seq, dryRun: sent.dryRun } });
    return { key, record, hash: identityRecordHash(record), topicId: sent.topicId, seq: sent.seq, dryRun: sent.dryRun, published: true };
  }

  /**
   * Verifies an IDENTITY envelope or a bare signed record: signature recovers to the claimed operator and, when given, to
   * `expectedSigner`; for an envelope the hashes.identity commitment must match the body.
   */
  async function verify(input: unknown, options: { expectedSigner?: string } = {}): Promise<VerifyResult> {
    let record: unknown = input;
    if (input && typeof input === "object" && (input as { type?: unknown }).type === "IDENTITY" && "body" in input) {
      const env_ = input as { body: unknown; hashes?: Record<string, string> };
      record = env_.body;
      if (env_.hashes?.identity !== undefined && env_.hashes.identity !== hashJson(env_.body)) return { ok: false, reason: "hashes.identity does not match the body" };
    }
    return verifyIdentityRecord(record, options);
  }

  /**
   * Reads the first signed IDENTITY record on a topic from the mirror node and verifies it against the operator's on-chain EVM alias.
   * `npm run setup:hcs` opens every topic with an unsigned IDENTITY announcement, so an IDENTITY message without a signature is skipped
   * (it is still the one checked, and fails, when the topic holds no signed record).
   */
  async function verifyTopic(topicId: string): Promise<VerifyResult & { seq?: number }> {
    if (!deps.mirror) throw new IdentityError("invalid", "a mirror client is required to read the topic");
    const timeline = await readTopicTimeline(deps.mirror, topicId, { limit: 50 });
    const identities = timeline.filter((e) => e.envelope?.type === "IDENTITY");
    const entry = identities.find((e) => typeof (e.envelope?.body as { signature?: unknown } | undefined)?.signature === "object") ?? identities[0];
    if (!entry?.envelope) return { ok: false, reason: `no IDENTITY message in the first ${timeline.length} messages of ${topicId}` };
    const body = entry.envelope.body as { operatorAccount?: string };
    let expectedSigner: string | undefined;
    if (body.operatorAccount) {
      const account = await deps.mirror.getAccount(body.operatorAccount).catch(() => undefined);
      expectedSigner = account?.evm_address ?? undefined;
    }
    const result = await verify(entry.envelope, expectedSigner ? { expectedSigner } : {});
    return { ...result, seq: entry.seq };
  }

  // --- reputation ----------------------------------------------------------------------------------------------------------

  function reporterAddress(): string | undefined {
    return deps.reporter?.address;
  }

  async function publishReputation(record: ReputationRecord): Promise<ReputationRecord> {
    const body = JSON.parse(
      canonicalJson({
        identity: record.identityKey,
        outcome: record.outcome,
        status: record.status,
        ...(record.agentId !== undefined ? { agentId: record.agentId } : {}),
        ...(record.agentRegistry ? { agentRegistry: record.agentRegistry } : {}),
        ...(record.pnlUsd !== undefined ? { pnlUsd: record.pnlUsd } : {}),
        ...(record.returnPct !== undefined ? { returnPct: record.returnPct } : {}),
        ...(record.killReason ? { killReason: record.killReason } : {}),
        ...(record.exitSource ? { exitSource: record.exitSource } : {}),
        ...(record.reporter ? { reporter: record.reporter } : {}),
        ...(record.feedback ? { feedback: record.feedback } : {}),
        onchain: { sent: record.status === "sent", ...(record.txId ? { txId: record.txId } : {}), dryRun: record.dryRun },
      }),
    ) as JsonObject;
    const envelope = buildEnvelope({
      type: "REPUTATION",
      takeId: record.takeId,
      hashes: {
        record: record.hash as `sha256:${string}`,
        ...(record.file ? { feedback: hashJson(record.file) } : {}),
        ...(record.thesisHash ? { thesis: record.thesisHash as `sha256:${string}` } : {}),
      },
      body,
      ts: now(),
    });
    try {
      const sent = await hcs.publish(envelope);
      return { ...record, hcs: { topicId: sent.topicId, seq: sent.seq, dryRun: sent.dryRun } };
    } catch (err) {
      // The take may have no topic of its own (dry runs, tests): fall back to the identity's topic, never block the record.
      const topic = topicFor(record.identityKey);
      if (topic) {
        try {
          const sent = await hcs.publish(envelope, { topicId: topic });
          return { ...record, hcs: { topicId: sent.topicId, seq: sent.seq, dryRun: sent.dryRun } };
        } catch (err2) {
          logger.warn("REPUTATION not published", { takeId: record.takeId, err: err2 instanceof Error ? err2.message : String(err2) });
          return record;
        }
      }
      logger.warn("REPUTATION not published", { takeId: record.takeId, err: err instanceof Error ? err.message : String(err) });
      return record;
    }
  }

  async function settle(record: ReputationRecord, options: { dryRun?: boolean }): Promise<ReputationRecord> {
    if (record.status !== "dry_run" || !record.tx) return record;
    const out = await gatedSend(record.tx, "reporter", { ...options, takeId: record.takeId });
    if (out.sent) return { ...record, status: "sent", dryRun: false, ...(out.txId ? { txId: out.txId } : {}) };
    if (!out.dryRun) return { ...record, status: "failed", dryRun: false, ...(out.txId ? { txId: out.txId } : {}), ...(out.reason ? { error: out.reason } : {}) };
    if (env.LIVE_TX && options.dryRun !== true && out.reason) return { ...record, error: out.reason };
    return record;
  }

  /** Builds, stores, (live) sends and publishes the reputation record of a closed take. Idempotent per (identity, take). */
  async function recordOutcome(outcome: TakeOutcome, options: { dryRun?: boolean } = {}): Promise<ReputationRecord> {
    const key = outcome.identityKey ?? PRIMARY_IDENTITY_KEY;
    profileOf(key);
    const row = await store.getIdentity(key, network);
    const agentId = knownAgentId(key, row);
    const owner = operatorCreds() ? needOperator().address : undefined;
    const built = buildReputationRecord(outcome, {
      ...(registries ? { registries } : {}),
      ...(agentId !== undefined ? { agentId } : {}),
      ...(reporterAddress() ? { reporter: reporterAddress()! } : {}),
      ...(owner ? { owner } : {}),
      ...(publicUrl ? { publicUrl } : {}),
      now: now(),
    });
    const saved = await store.saveReputation(built);
    let record = saved.record;
    const retryable = !saved.created && (record.status === "unregistered" || record.status === "no_registry") && built.status === "dry_run";
    if (!saved.created && !retryable) return record;
    if (retryable) record = built;
    record = await settle(record, options);
    record = await publishReputation(record);
    await store.updateReputation(record);
    return record;
  }

  async function recordForTake(takeId: string, options: { identityKey?: string; dryRun?: boolean } = {}): Promise<ReputationRecord | undefined> {
    if (!deps.outcomes) throw new IdentityError("invalid", "no outcome source configured");
    const outcome = await deps.outcomes.outcomeOf(takeId);
    if (!outcome) return undefined;
    return recordOutcome({ ...outcome, ...(options.identityKey ? { identityKey: options.identityKey } : {}) }, options);
  }

  /** Records every closed take that has no record yet, and retries records that waited for the agent to be registered. */
  async function sweep(options: { limit?: number; dryRun?: boolean } = {}): Promise<SweepSummary> {
    const out: SweepSummary = { recorded: 0, retried: 0, failed: 0 };
    if (!deps.outcomes) return out;
    const limit = options.limit ?? 25;
    for (const takeId of await deps.outcomes.pendingTakeIds(PRIMARY_IDENTITY_KEY, limit)) {
      try {
        if (await recordForTake(takeId, options)) out.recorded += 1;
      } catch (err) {
        out.failed += 1;
        logger.warn("reputation record failed", { takeId, err: err instanceof Error ? err.message : String(err) });
      }
    }
    for (const waiting of await store.listReputation({ limit })) {
      if (waiting.status !== "unregistered" && waiting.status !== "no_registry") continue;
      try {
        const next = await recordForTake(waiting.takeId, { identityKey: waiting.identityKey, ...options });
        if (next && next.status !== waiting.status) out.retried += 1;
      } catch (err) {
        out.failed += 1;
        logger.warn("reputation retry failed", { takeId: waiting.takeId, err: err instanceof Error ? err.message : String(err) });
      }
    }
    return out;
  }

  /** Read-only: registry state for an identity (owner, tokenURI, feedback summary). Needs an RPC client; LIVE_READ in tests. */
  async function chainStatus(key: string): Promise<{ registered: boolean; owner?: string; tokenUri?: string; feedbackCount?: number; summary?: { value: string; decimals: number } }> {
    const view = await describe(key);
    if (!registries || !deps.rpc || view.agentId === undefined) return { registered: false };
    const id = BigInt(view.agentId);
    const [owner, tokenUri] = await Promise.all([
      deps.rpc.readContract({ address: registries.identity, abi: identityRegistryAbi, functionName: "ownerOf", args: [id] }),
      deps.rpc.readContract({ address: registries.identity, abi: identityRegistryAbi, functionName: "tokenURI", args: [id] }),
    ]);
    const clients = await deps.rpc.readContract({ address: registries.reputation, abi: reputationRegistryAbi, functionName: "getClients", args: [id] });
    if (clients.length === 0) return { registered: true, owner, tokenUri, feedbackCount: 0 };
    const [count, value, decimals] = await deps.rpc.readContract({ address: registries.reputation, abi: reputationRegistryAbi, functionName: "getSummary", args: [id, clients, "", ""] });
    return { registered: true, owner, tokenUri, feedbackCount: Number(count), summary: { value: value.toString(), decimals } };
  }

  /** The Skeptic's attribution string for paper fades (SkepticIdentity resolver): the registry reference once registered, else SKEPTIC_IDENTITY. */
  async function skepticIdentity(): Promise<string | undefined> {
    try {
      const row = await store.getIdentity("skeptic", network);
      const agentId = knownAgentId("skeptic", row);
      if (agentId !== undefined && registries) return agentRef(registries.chainId, registries.identity, agentId);
    } catch {
      // fall through to the configured value
    }
    return env.SKEPTIC_IDENTITY;
  }

  return {
    network,
    registries: () => registries,
    profiles: () => profiles,
    describe,
    /** The six HCS-14 canonical inputs of an identity (the operator account is part of nativeId). */
    uaidInput: (key: string): AgentDataInput => uaidInput(profileOf(key)),
    list: async (): Promise<IdentityView[]> => Promise.all(profiles.map((p) => describe(p.key))),
    registrationText: async (key: string): Promise<string> => canonicalJson((await describe(key)).registration),
    register,
    syncAgentId,
    publishIdentity,
    verify,
    verifyTopic,
    recordOutcome,
    recordForTake,
    sweep,
    reputation: (options?: { identityKey?: string; takeId?: string; limit?: number }) => store.listReputation(options),
    feedbackFile: async (id: string): Promise<string | undefined> => {
      const record = await store.getReputation(id);
      return record?.file ? canonicalJson(record.file) : undefined;
    },
    chainStatus,
    skepticIdentity,
    defaultProfile: AGENT_PROFILE,
  };
}
