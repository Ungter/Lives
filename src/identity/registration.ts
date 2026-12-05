// ERC-8004 agent registration file (https://eips.ethereum.org/EIPS/eip-8004, "Agent URI and Agent Registration File").
// Required shape: { type, name, description, image?, services[{name, endpoint, version?}], x402Support, active, registrations[{agentId,
// agentRegistry}], supportedTrust? }. The agent's own file is served at the well-known path the spec names for endpoint-domain
// verification (`/.well-known/agent-registration.json`); the agentURI registered on-chain points at it, or embeds the file as a
// base64 data: URI when AGENT_PUBLIC_URL is not set. Extra keys are allowed by the spec; ours live under `livingTakes`.
import { z } from "zod";
import { canonicalJson, hashJson } from "../lib/hash.js";
import { networkInfo } from "../config/networks.js";
import type { Network } from "../shared/schemas.js";
import { agentRegistryId, type Erc8004Registries } from "./registries.js";

export const REGISTRATION_TYPE = "https://eips.ethereum.org/EIPS/eip-8004#registration-v1";
export const WELL_KNOWN_REGISTRATION_PATH = "/.well-known/agent-registration.json";
export const PRIMARY_IDENTITY_KEY = "agent";

const ServiceSchema = z.object({ name: z.string().min(1), endpoint: z.string().min(1), version: z.string().optional() }).passthrough();
const RegistrationEntrySchema = z.object({
  agentId: z.number().int().nonnegative(),
  agentRegistry: z.string().regex(/^eip155:\d+:0x[0-9a-fA-F]{40}$/, "expected {namespace}:{chainId}:{identityRegistry}"),
});

export const RegistrationFileSchema = z
  .object({
    type: z.literal(REGISTRATION_TYPE),
    name: z.string().min(1),
    description: z.string().min(1),
    image: z.string().min(1).optional(),
    services: z.array(ServiceSchema).min(1),
    x402Support: z.boolean(),
    active: z.boolean(),
    registrations: z.array(RegistrationEntrySchema),
    supportedTrust: z.array(z.string().min(1)).optional(),
    livingTakes: z
      .object({
        key: z.string().min(1),
        version: z.string().min(1),
        network: z.enum(["testnet", "mainnet"]),
        chainId: z.number().int(),
        uaid: z.string().startsWith("uaid:aid:"),
        operatorAccount: z.string().optional(),
        operatorAddress: z.string().optional(),
        hcsTopicId: z.string().optional(),
        policyHash: z.string().optional(),
        vaultTemplateCodehash: z.string().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();
export type RegistrationFile = z.infer<typeof RegistrationFileSchema>;

/** One identity this deployment can register (the trading agent, the Skeptic's fading identity, ...). */
export interface AgentIdentityProfile {
  key: string;
  name: string;
  description: string;
  version: string;
  /** HCS-14 skill enums (0-39 core, 100+ OASF): 9 Market Intelligence, 10 Transaction Analytics, 33 Blockchain Integration. */
  skills: number[];
}

export const AGENT_PROFILE: AgentIdentityProfile = {
  key: PRIMARY_IDENTITY_KEY,
  name: "Living Takes",
  description:
    "Autonomous Hedera DeFi agent: turns a natural-language take into a risk-capped basket (SaucerSwap, Bonzo, Stader), watches its kill conditions " +
    "and exits when they trigger. Every decision is hash-committed on its HCS topic; outcomes are posted to the ERC-8004 Reputation Registry.",
  version: "1.0.0",
  skills: [9, 10, 33],
};

export const SKEPTIC_PROFILE: AgentIdentityProfile = {
  key: "skeptic",
  name: "Living Takes Skeptic",
  description:
    "Devil's-advocate reviewer of Living Takes proposals. With fading enabled it opens PAPER positions against takes it rates high severity; " +
    "it never sends a transaction. Its track record is the outcome of those paper fades.",
  version: "1.0.0",
  skills: [9, 10],
};

export const DEFAULT_PROFILES: readonly AgentIdentityProfile[] = [AGENT_PROFILE, SKEPTIC_PROFILE];

export interface RegistrationContext {
  profile: AgentIdentityProfile;
  network: Network;
  uaid: string;
  /** Registry the file is bound to; without it `registrations` is empty. */
  registries?: Erc8004Registries;
  /** Known after the register transaction (read from the Registered event). */
  agentId?: string | number | bigint;
  /** AGENT_PUBLIC_URL (no trailing slash needed). */
  publicUrl?: string;
  hcsTopicId?: string;
  operatorAccount?: string;
  operatorAddress?: string;
  policyHash?: string;
  /** keccak256 of the TakeVault runtime bytecode (the template every vault clone shares). */
  vaultTemplateCodehash?: string;
  x402Support?: boolean;
}

const trimSlash = (url: string): string => url.replace(/\/+$/, "");

export function buildRegistrationFile(ctx: RegistrationContext): RegistrationFile {
  const { profile } = ctx;
  const base = ctx.publicUrl ? trimSlash(ctx.publicUrl) : undefined;
  const hashscan = networkInfo(ctx.network).hashscanBase;
  const services: Record<string, unknown>[] = [];
  if (base && profile.key === PRIMARY_IDENTITY_KEY) {
    services.push({ name: "web", endpoint: `${base}/` });
    services.push({ name: "api", endpoint: `${base}/`, version: "living-takes-v1" });
  } else if (base) {
    services.push({ name: "api", endpoint: `${base}/identity/${profile.key}`, version: "living-takes-v1" });
  }
  if (ctx.hcsTopicId) services.push({ name: "HCS", endpoint: `${hashscan}/topic/${ctx.hcsTopicId}`, topicId: ctx.hcsTopicId });
  services.push({ name: "DID", endpoint: ctx.uaid, version: "HCS-14" });

  const agentId = ctx.agentId === undefined ? undefined : Number(ctx.agentId);
  const registrations = ctx.registries && agentId !== undefined ? [{ agentId, agentRegistry: agentRegistryId(ctx.registries.chainId, ctx.registries.identity) }] : [];
  return RegistrationFileSchema.parse({
    type: REGISTRATION_TYPE,
    name: profile.name,
    description: profile.description,
    services,
    x402Support: ctx.x402Support ?? false,
    active: true,
    registrations,
    supportedTrust: ["reputation"],
    livingTakes: {
      key: profile.key,
      version: profile.version,
      network: ctx.network,
      chainId: ctx.registries?.chainId ?? networkInfo(ctx.network).chainId,
      uaid: ctx.uaid,
      ...(ctx.operatorAccount ? { operatorAccount: ctx.operatorAccount } : {}),
      ...(ctx.operatorAddress ? { operatorAddress: ctx.operatorAddress } : {}),
      ...(ctx.hcsTopicId ? { hcsTopicId: ctx.hcsTopicId } : {}),
      ...(ctx.policyHash ? { policyHash: ctx.policyHash } : {}),
      ...(ctx.vaultTemplateCodehash ? { vaultTemplateCodehash: ctx.vaultTemplateCodehash } : {}),
    },
  });
}

/** The text served and hashed: canonical JSON, so the sha256 / keccak a verifier computes is reproducible. */
export const registrationText = (file: RegistrationFile): string => canonicalJson(file);
export const registrationHash = (file: RegistrationFile): `sha256:${string}` => hashJson(file);

/** `data:application/json;base64,...`: the fully on-chain agentURI form the spec allows. */
export function registrationDataUri(file: RegistrationFile): string {
  return `data:application/json;base64,${Buffer.from(registrationText(file), "utf8").toString("base64")}`;
}

/** Where the agentURI points: the well-known path for the primary identity, /identity/<key>/registration.json for others; data: URI without a public URL. */
export function agentUriFor(profile: Pick<AgentIdentityProfile, "key">, file: RegistrationFile, publicUrl?: string): string {
  if (!publicUrl) return registrationDataUri(file);
  const base = trimSlash(publicUrl);
  return profile.key === PRIMARY_IDENTITY_KEY ? `${base}${WELL_KNOWN_REGISTRATION_PATH}` : `${base}/identity/${profile.key}/registration.json`;
}

/** Reads the registration file back from an agentURI of the data: form (https/ipfs URIs are fetched by the caller). */
export function parseRegistrationDataUri(uri: string): RegistrationFile | undefined {
  const m = /^data:application\/json;base64,(.+)$/.exec(uri);
  if (!m) return undefined;
  try {
    return RegistrationFileSchema.parse(JSON.parse(Buffer.from(m[1]!, "base64").toString("utf8")));
  } catch {
    return undefined;
  }
}
