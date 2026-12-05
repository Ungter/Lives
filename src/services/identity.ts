// Identity service (N5) over the runtime: ERC-8004 registration + reputation for the agent and the Skeptic, HCS-14 UAID.
// Sends are dry-run unless LIVE_TX=1, and a live send needs the identity-scoped policy engine below to allow it. That engine is the
// same createPolicyEngine as the runtime's (same profile, caps, oracle) but its contract allowlist is exactly the two registries and
// its decoder knows exactly register / setAgentURI / giveFeedback, so nothing else can pass through it.
import { borrowerFor, operatorFor } from "../config/env.js";
import { createSdkSender, type TxSender } from "../executor/index.js";
import { createPgOutcomeSource, createIdentityService, createIdentityDecoder, createPgIdentityStore, registriesFor, vaultTemplateCodehash, type IdentityService, type IdentityStore } from "../identity/index.js";
import { evmAddressFromPrivateKey } from "../lib/rpc.js";
import { compileProfileToPolicy, createPolicyEngine } from "../policy/index.js";
import type { PolicyEngine } from "../shared/ports.js";
import type { Runtime } from "./runtime.js";

export interface BuildIdentityOptions {
  store?: IdentityStore;
  /** Operator-owned sender (register / setAgentURI). Default: SDK sender when LIVE_TX=1 and an operator is configured. */
  sender?: TxSender;
  /** Reporter-owned sender (giveFeedback). Default: SDK sender over the borrower account when LIVE_TX=1. */
  reporterSender?: TxSender;
}

/** Policy engine scoped to the ERC-8004 registries (undefined where there are none). */
export function buildIdentityPolicy(rt: Runtime): PolicyEngine | undefined {
  const registries = registriesFor(rt.env, rt.network);
  if (!registries) return undefined;
  return createPolicyEngine({
    network: rt.network,
    profile: () => rt.getProfile(),
    prices: rt.prices,
    catalog: rt.catalog,
    allowedContracts: [registries.identity, registries.reputation],
    decoders: [createIdentityDecoder(registries)],
    logger: rt.logger.child("identity-policy"),
  });
}

export function buildIdentity(rt: Runtime, options: BuildIdentityOptions = {}): IdentityService {
  const { env, network } = rt;
  const borrower = network === "testnet" ? borrowerFor(env) : undefined;
  const live = env.LIVE_TX;
  const sender = options.sender ?? (live && operatorFor(env, network) ? createSdkSender(env, network, rt.mirror) : undefined);
  // The registry refuses feedback from the agent's owner, so reports come from the second account (the borrower on testnet).
  const reporterSender =
    options.reporterSender ??
    (live && borrower ? createSdkSender({ ...env, HEDERA_TESTNET_OPERATOR_ID: borrower.accountId, HEDERA_TESTNET_OPERATOR_KEY: borrower.privateKeyHex }, network, rt.mirror) : undefined);
  const policy = buildIdentityPolicy(rt);
  return createIdentityService({
    env,
    network,
    store: options.store ?? createPgIdentityStore(rt.db),
    hcs: rt.hcs,
    logger: rt.logger.child("identity"),
    outcomes: createPgOutcomeSource(rt.db),
    ...(policy ? { policy } : {}),
    ...(sender ? { sender } : {}),
    ...(borrower ? { reporter: { address: evmAddressFromPrivateKey(borrower.privateKeyHex), ...(reporterSender ? { sender: reporterSender } : {}) } } : {}),
    mirror: rt.mirror,
    rpc: rt.rpc,
    policyHash: async () => compileProfileToPolicy(await rt.getProfile(), network).hash,
    vaultTemplateCodehash: () => vaultTemplateCodehash(),
  });
}
