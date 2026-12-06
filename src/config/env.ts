// Zod-validated environment loader. Never logs values. '0.0.' and '0x' placeholders (as in env.example) and blanks count as unset.
import { z } from "zod";
import { registerSecrets } from "../lib/log.js";
import { EvmAddressSchema, HederaIdSchema, type Network } from "../shared/schemas.js";

const PLACEHOLDERS = new Set(["", "0.0.", "0x"]);

/** Blank, whitespace, '0.0.' and '0x' become undefined so optional/default rules apply. */
function unsetIfPlaceholder(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  return PLACEHOLDERS.has(trimmed) ? undefined : trimmed;
}

const optional = <T extends z.ZodTypeAny>(schema: T) => z.preprocess(unsetIfPlaceholder, schema.optional());
const withDefault = <T extends z.ZodTypeAny>(schema: T, fallback: z.input<T>) =>
  z.preprocess(unsetIfPlaceholder, schema.default(fallback));

const flag = z.preprocess(
  (v) => {
    const u = unsetIfPlaceholder(v);
    return typeof u === "string" ? u.toLowerCase() : u;
  },
  z.enum(["1", "true", "yes", "on", "0", "false", "no", "off"]).default("0").transform((v) => ["1", "true", "yes", "on"].includes(v)),
);

/** Like `flag` but true when unset. */
const flagOn = z.preprocess(
  (v) => {
    const u = unsetIfPlaceholder(v);
    return typeof u === "string" ? u.toLowerCase() : u;
  },
  z.enum(["1", "true", "yes", "on", "0", "false", "no", "off"]).default("1").transform((v) => ["1", "true", "yes", "on"].includes(v)),
);

const hexKey = z
  .string()
  .regex(/^(0x)?[0-9a-fA-F]{64}$/, "expected a 64-character hex ECDSA private key");
const contractRef = z.union([EvmAddressSchema, HederaIdSchema]);
const url = z.string().url();
const effort = z.enum(["low", "medium", "high", "xhigh", "max"]);

export const EnvSchema = z.object({
  NETWORK: withDefault(z.enum(["testnet", "mainnet"]), "testnet"),
  /** Asset a take is funded in: the vault (or operator) spends it for every entry. Default HBAR on both networks; a SODAX bridge-in needs USDC. */
  FUNDING_ASSET: withDefault(z.enum(["HBAR", "USDC"]), "HBAR"),
  /** Sending any transaction requires LIVE_TX=1; everything else is dry-run. */
  LIVE_TX: flag,
  /** Gates live read-only tests (mirror node, RPC, Hermes, SaucerSwap REST). */
  LIVE_READ: flag,
  /** Read directly by lib/log.ts as well. */
  LOG_LEVEL: withDefault(z.enum(["debug", "info", "warn", "error", "silent"]), "info"),

  HEDERA_TESTNET_OPERATOR_ID: optional(HederaIdSchema),
  HEDERA_TESTNET_OPERATOR_KEY: optional(hexKey),
  HEDERA_TESTNET_BORROWER_ID: optional(HederaIdSchema),
  HEDERA_TESTNET_BORROWER_KEY: optional(hexKey),
  HEDERA_MAINNET_OPERATOR_ID: optional(HederaIdSchema),
  HEDERA_MAINNET_OPERATOR_KEY: optional(hexKey),

  ANTHROPIC_API_KEY: optional(z.string().min(1)),
  AGENT_MODEL: withDefault(z.string().min(1), "claude-sonnet-5-5"),
  AGENT_EFFORT: withDefault(effort, "medium"),
  SMALL_MODEL: withDefault(z.string().min(1), "claude-haiku-5-5"),
  SMALL_EFFORT: withDefault(effort, "high"),
  SODAX_API_KEY: optional(z.string().min(1)),
  PYTH_API_KEY: optional(z.string().min(1)),
  /** Agent web search (src/agent/tools/search.ts): Brave, else Tavily, else Anthropic's server-side web search with ANTHROPIC_API_KEY. */
  BRAVE_SEARCH_API_KEY: optional(z.string().min(1)),
  TAVILY_API_KEY: optional(z.string().min(1)),

  EMBEDDINGS_PROVIDER: withDefault(z.enum(["openrouter"]), "openrouter"),
  OPENROUTER_API_KEY: optional(z.string().min(1)),
  EMBEDDINGS_MODEL: withDefault(z.string().min(1), "google/gemini-embedding-2"),
  EMBEDDINGS_DIMENSIONS: withDefault(z.coerce.number().int().positive().max(2000), 1536),

  SAUCERSWAP_API_KEY: optional(z.string().min(1)),

  HEDERA_TESTNET_RPC_URL: withDefault(url, "https://testnet.hashio.io/api"),
  HEDERA_MAINNET_RPC_URL: withDefault(url, "https://mainnet.hashio.io/api"),
  HEDERA_TESTNET_MIRROR_URL: withDefault(url, "https://testnet.mirrornode.hedera.com"),
  HEDERA_MAINNET_MIRROR_URL: withDefault(url, "https://mainnet-public.mirrornode.hedera.com"),
  PYTH_HERMES_URL: withDefault(url, "https://hermes.pyth.network"),

  DATABASE_URL: withDefault(z.string().min(1), "postgres://postgres:dev@localhost:5432/postgres"),

  /** Testnet agent topic (npm run setup:hcs). */
  HCS_AGENT_TOPIC_ID: optional(HederaIdSchema),
  /** Mainnet agent topic (NETWORK=mainnet LIVE_TX=1 npm run setup:hcs); never falls back to the testnet topic. */
  HCS_AGENT_TOPIC_ID_MAINNET: optional(HederaIdSchema),

  SAUCERSWAP_V1_ROUTER_TESTNET: optional(HederaIdSchema),
  SAUCERSWAP_V2_SWAP_ROUTER_TESTNET: optional(HederaIdSchema),
  SAUCERSWAP_V2_QUOTER_TESTNET: optional(HederaIdSchema),
  WHBAR_TOKEN_TESTNET: optional(HederaIdSchema),
  SAUCE_TOKEN_TESTNET: optional(HederaIdSchema),
  USDC_TOKEN_TESTNET: optional(HederaIdSchema),
  // Bonzo contracts may be given as 0x EVM addresses (env.example) or Hedera contract IDs (handoff.md); lib/rpc.ts converts.
  BONZO_LENDING_POOL_TESTNET: optional(contractRef),
  BONZO_ADDRESSES_PROVIDER_TESTNET: optional(contractRef),
  BONZO_DATA_PROVIDER_TESTNET: optional(contractRef),
  USDC_TOKEN_MAINNET: optional(HederaIdSchema),

  // Deployed FlashExecutor (M11), set after `forge script DeployFlashExecutor`. Planning and executing flash strategies needs it.
  FLASH_EXECUTOR_TESTNET: optional(contractRef),

  // Services (src/services)
  API_PORT: withDefault(z.coerce.number().int().min(0).max(65_535), 8787),
  /** Comma-separated CORS origins of the web app. */
  WEB_ORIGIN: optional(z.string().min(1)),
  /** Owner key for a public API: when set, every request but GET/HEAD/OPTIONS needs `Authorization: Bearer <key>` (reads stay public). */
  API_ACCESS_TOKEN: optional(z.string().min(16)),
  WATCHER_INTERVAL_MS: withDefault(z.coerce.number().int().min(1_000), 15_000),
  /** Start the Bonzo liquidation monitor (testnet) next to the kill-condition watcher. */
  LIQUIDATION_MONITOR: flag,
  /** Minimum profit (base units of the debt asset) for a liquidation to be worth a flash run. */
  LIQUIDATION_MIN_PROFIT: withDefault(z.string().regex(/^\d+$/), "1"),

    // Should/Nice-to-have (S1-S7, N1-N12): all optional.
    TAKE_VAULT_TESTNET: optional(contractRef),
    TAKE_VAULT_MAINNET: optional(contractRef),
    /** `venue=address,...` vault adapter contracts (src/vault/routing.ts parses it). */
    TAKE_VAULT_ADAPTERS_TESTNET: optional(z.string().min(1)),
    TAKE_VAULT_ADAPTERS_MAINNET: optional(z.string().min(1)),
    RULE_POKE_INTERVAL_SEC: withDefault(z.coerce.number().int().min(1), 3600),
    /** Seconds between runs of the rule schedule keeper (S4): missed HSS schedules re-armed, vault vs database reconciled. */
    RULE_SCHEDULE_CHECK_SEC: withDefault(z.coerce.number().int().min(1), 120),
    /** A module's booked HSS second counts as missed once this many seconds have passed without a re-arm (S4). */
    RULE_SCHEDULE_GRACE_SEC: withDefault(z.coerce.number().int().min(0), 180),
    /** Cap (HBAR) on the reserve sent to a new rule module for its scheduled self-checks: up-front gas hold + checks over the take's horizon. */
    RULE_RESERVE_MAX_HBAR: withDefault(z.coerce.number().positive(), 25),
    /** Deployed RuleModuleFactory (S2): its clones are the vault's approved rule modules. */
    RULE_FACTORY_TESTNET: optional(contractRef),
    RULE_FACTORY_MAINNET: optional(contractRef),
    /** Deployed DeleverageRuleModuleFactory (S7): a take with a Bonzo leg at risk dial 3 gets a module whose health-factor rule runs the vault's flash deleverage. */
    DELEVERAGE_RULE_FACTORY_TESTNET: optional(contractRef),
    DELEVERAGE_RULE_FACTORY_MAINNET: optional(contractRef),
    /** S7: the health factor a deleverage restores (the executor reverts below it). */
    DELEVERAGE_TARGET_HF: withDefault(z.coerce.number().min(1.05).max(5), 1.5),
    /** S7: slippage the deleverage's sale may take against the Chainlink price (bps). SaucerSwap pools are shallow, hence the default. */
    DELEVERAGE_SLIPPAGE_BPS: withDefault(z.coerce.number().int().min(10).max(1000), 300),
    FACTORY_AUDIT: flag,
    FACTORY_MAX_FIX_ITERATIONS: withDefault(z.coerce.number().int().min(0).max(20), 3),
    CONSOLIDATION_HOUR_UTC: withDefault(z.coerce.number().int().min(0).max(23), 3),
    /** S6: minimum minutes between two conviction-driven trims of one take. */
    AGENT_TRIM_COOLDOWN_MIN: withDefault(z.coerce.number().min(0), 60),
    /** S6: conviction must recover this far above tauTrim before the next trim is allowed (hysteresis band). */
    AGENT_TRIM_REARM_BAND: withDefault(z.coerce.number().min(0).max(0.5), 0.05),
    /** S6: repeated trims never shrink a position below this percent of its size; only an exit decision closes it. */
    AGENT_MIN_POSITION_PCT: withDefault(z.coerce.number().min(0).max(100), 25),
    /** S6: minutes a parked decision waits for the owner before it expires. */
    AGENT_PENDING_TTL_MIN: withDefault(z.coerce.number().min(1), 1440),
    SKEPTIC_ENABLED: flagOn,
    SKEPTIC_FADE: flag,
    SKEPTIC_HCS_TOPIC_ID: optional(HederaIdSchema),
    SKEPTIC_HCS_TOPIC_ID_MAINNET: optional(HederaIdSchema),
    /** N6: ERC-8004 agent id the Skeptic's paper fades are attributed to (registered by the identity module, lane X). */
    SKEPTIC_IDENTITY: optional(z.string().min(1)),
    X_BEARER_TOKEN: optional(z.string().min(1)),
    X_BOT_USER_ID: optional(z.string().min(1)),
    X_CLIENT_ID: optional(z.string().min(1)),
    X_CLIENT_SECRET: optional(z.string().min(1)),
    X_USER_ACCESS_TOKEN: optional(z.string().min(1)),
    X_USER_REFRESH_TOKEN: optional(z.string().min(1)),
    X_POSTING_ENABLED: flag,
    XBOT_POLL_MS: withDefault(z.coerce.number().int().min(1_000), 60_000),
    /** OAuth 2.0 redirect URI registered for the X app (handle binding: POST /bind/x/start). */
    X_REDIRECT_URI: optional(url),
    X402_FACILITATOR_URL: optional(url),
    /** Comma-separated paid news endpoints. */
    X402_NEWS_ENDPOINTS: optional(z.string().min(1)),
    X402_MAX_PER_REQUEST_USD: withDefault(z.coerce.number().nonnegative(), 0.05),
    X402_TAKE_BUDGET_USD: withDefault(z.coerce.number().nonnegative(), 1),
    X402_DAILY_CAP_USD: withDefault(z.coerce.number().nonnegative(), 5),
    X402_SELL_ENABLED: flag,
    X402_SELL_PRICE_USD: withDefault(z.coerce.number().nonnegative(), 0.01),
    /** Asset the evidence feed is priced in (the price itself is X402_SELL_PRICE_USD). */
    X402_SELL_ASSET: withDefault(z.enum(["USDC", "HBAR"]), "USDC"),
    ERC8004_IDENTITY_REGISTRY_TESTNET: optional(contractRef),
    ERC8004_REPUTATION_REGISTRY_TESTNET: optional(contractRef),
    AGENT_PUBLIC_URL: optional(url),
    APPROVAL_EXPIRY_SEC: withDefault(z.coerce.number().int().min(1), 86_400),
    STOCKS_ENABLED: flag,
    /** A stock leg that fails after earlier steps settled: "reroute" swaps the settled funds back to USDC, "cash" keeps them as cash (take goes partial). */
    STOCK_FAILURE_MODE: withDefault(z.enum(["reroute", "cash"]), "reroute"),
    /** Owner EVM address; when set, the stock jurisdiction attestation must be an EIP-191 signature by it. */
    STOCKS_OWNER_ADDRESS: optional(EvmAddressSchema),
    POLYMARKET_ENABLED: flag,
    POLYMARKET_SESSION_KEY: optional(z.string().min(1)),
    POLYMARKET_DEPOSIT_WALLET: optional(EvmAddressSchema),
    POLY_FLOAT_FLOOR_USD: withDefault(z.coerce.number().nonnegative(), 10),
    POLY_FLOAT_CEILING_USD: withDefault(z.coerce.number().nonnegative(), 25),
    POLY_MIN_EDGE: withDefault(z.coerce.number().min(0).max(1), 0.05),
    /** Kelly fraction; hard-capped at quarter Kelly. */
    POLY_KELLY_K: withDefault(z.coerce.number().positive().max(0.25), 0.25),
    POLY_TAKE_BUDGET_USD: withDefault(z.coerce.number().nonnegative(), 10),
    POLY_DAILY_BUDGET_USD: withDefault(z.coerce.number().nonnegative(), 20),
    /** Bridges (N10): JSON `{"ethereum":["0x.."],"*":["0x.."]}` of destination-chain addresses we own; `*` applies to every EVM chain. Default: the operator's EVM address everywhere. */
    BRIDGE_DEST_ADDRESSES: optional(z.string().min(2)),
    /** Largest USD value one bridge transaction may move (LayerZero / CCIP / Axelar). */
    BRIDGE_MAX_PER_TX_USD: withDefault(z.coerce.number().nonnegative(), 100),
    /** Polymarket (N12) endpoints. */
    POLYMARKET_GAMMA_URL: withDefault(url, "https://gamma-api.polymarket.com"),
    POLYMARKET_CLOB_URL: withDefault(url, "https://clob.polymarket.com"),
    POLYMARKET_BRIDGE_URL: withDefault(url, "https://bridge.polymarket.com"),
    POLYMARKET_WS_URL: withDefault(z.string().regex(/^wss?:\/\//), "wss://ws-subscriptions-clob.polymarket.com/ws/user"),
    POLYMARKET_GEOBLOCK_URL: withDefault(url, "https://polymarket.com/api/geoblock"),
    /** Polygon JSON-RPC used for the own-address hop and redemptions (live only). */
    POLYGON_RPC_URL: withDefault(url, "https://polygon-rpc.com"),
    /** Market filters: minimum liquidity (USD), widest spread, soonest and latest resolution (days). */
    POLY_MIN_LIQUIDITY_USD: withDefault(z.coerce.number().nonnegative(), 5_000),
    POLY_MAX_SPREAD: withDefault(z.coerce.number().min(0).max(1), 0.05),
    POLY_MIN_DAYS: withDefault(z.coerce.number().nonnegative(), 0.5),
    POLY_MAX_DAYS: withDefault(z.coerce.number().positive(), 90),
    /** Fee assumption for edge: fee per share = rate * p * (1 - p). */
    POLY_FEE_RATE: withDefault(z.coerce.number().min(0).max(0.25), 0.02),
    /** SODAX recipient [verify]: "direct" delivers USDC straight to the Polymarket deposit address, "via_own" to our own Polygon address first (then one transfer). */
    POLY_SODAX_ROUTE: withDefault(z.enum(["direct", "via_own"]), "via_own"),
    /** Own Polygon address for the via_own route and sweeps; default the operator's EVM alias. */
    POLY_POLYGON_ADDRESS: optional(EvmAddressSchema),
    /** UTC hour of the daily float sweep. */
    POLY_SWEEP_HOUR_UTC: withDefault(z.coerce.number().int().min(0).max(23), 3),
    /** Smallest refill or sweep (USD), the bridge minimum. */
    POLY_MIN_TRANSFER_USD: withDefault(z.coerce.number().positive(), 5),
});

export type Env = z.infer<typeof EnvSchema>;

export class EnvError extends Error {
  /** Names of the offending variables only; values are never included. */
  readonly variables: string[];
  constructor(variables: string[], details: string[]) {
    super(`Invalid environment: ${details.join("; ")}`);
    this.name = "EnvError";
    this.variables = variables;
  }
}

/** Parses a plain env map. Issue messages carry variable names and rule text, never values. */
export function parseEnv(source: Record<string, string | undefined> = process.env): Env {
  const result = EnvSchema.safeParse(source);
  if (result.success) return result.data;
  const names = new Set<string>();
  const details = result.error.issues.map((issue) => {
    const name = String(issue.path[0] ?? "?");
    names.add(name);
    return `${name}: ${issue.message}`;
  });
  throw new EnvError([...names], details);
}

let cached: Env | undefined;
let dotenvTried = false;

/** Loads .env once (if present), validates process.env and caches the result. */
export function loadEnv(): Env {
  if (cached) return cached;
  if (!dotenvTried) {
    dotenvTried = true;
    try {
      process.loadEnvFile();
    } catch {
      // no .env file: rely on the process environment
    }
  }
  cached = parseEnv(process.env);
  registerSecrets([
    cached.HEDERA_TESTNET_OPERATOR_KEY,
    cached.HEDERA_TESTNET_BORROWER_KEY,
    cached.HEDERA_MAINNET_OPERATOR_KEY,
    cached.ANTHROPIC_API_KEY,
    cached.API_ACCESS_TOKEN,
    cached.OPENROUTER_API_KEY,
    cached.SODAX_API_KEY,
    cached.PYTH_API_KEY,
    cached.BRAVE_SEARCH_API_KEY,
    cached.TAVILY_API_KEY,
    cached.SAUCERSWAP_API_KEY,
      cached.X_BEARER_TOKEN,
    cached.X_CLIENT_SECRET,
    cached.X_USER_ACCESS_TOKEN,
    cached.X_USER_REFRESH_TOKEN,
    cached.POLYMARKET_SESSION_KEY,
  ]);
  return cached;
}

/** Test helper: forget the cached env (and allow .env to be re-read). */
export function resetEnvCache(): void {
  cached = undefined;
  dotenvTried = false;
}

export interface OperatorCredentials {
  accountId: string;
  /** 64-hex ECDSA key without the 0x prefix. Never log. */
  privateKeyHex: string;
}

function stripHexPrefix(key: string): string {
  return key.replace(/^0x/i, "");
}

/** Operator account for a network, or undefined when the ID or key is unset. */
export function operatorFor(env: Env, network: Network): OperatorCredentials | undefined {
  const accountId = network === "mainnet" ? env.HEDERA_MAINNET_OPERATOR_ID : env.HEDERA_TESTNET_OPERATOR_ID;
  const key = network === "mainnet" ? env.HEDERA_MAINNET_OPERATOR_KEY : env.HEDERA_TESTNET_OPERATOR_KEY;
  if (!accountId || !key) return undefined;
  return { accountId, privateKeyHex: stripHexPrefix(key) };
}

export function requireOperator(env: Env, network: Network): OperatorCredentials {
  const operator = operatorFor(env, network);
  if (!operator) {
    const n = network.toUpperCase();
    throw new EnvError([`HEDERA_${n}_OPERATOR_ID`, `HEDERA_${n}_OPERATOR_KEY`], [
      `HEDERA_${n}_OPERATOR_ID and HEDERA_${n}_OPERATOR_KEY are required for ${network}`,
    ]);
  }
  return operator;
}

/** Agent HCS topic for a network: HCS_AGENT_TOPIC_ID (testnet) or HCS_AGENT_TOPIC_ID_MAINNET. A topic exists on one network only. */
export function agentTopicFor(env: Env, network: Network): string | undefined {
  return network === "mainnet" ? env.HCS_AGENT_TOPIC_ID_MAINNET : env.HCS_AGENT_TOPIC_ID;
}

/** Skeptic HCS topic for a network (SKEPTIC_HCS_TOPIC_ID / SKEPTIC_HCS_TOPIC_ID_MAINNET). */
export function skepticTopicFor(env: Env, network: Network): string | undefined {
  return network === "mainnet" ? env.SKEPTIC_HCS_TOPIC_ID_MAINNET : env.SKEPTIC_HCS_TOPIC_ID;
}

/** Testnet borrower (the M11 liquidation target). */
export function borrowerFor(env: Env): OperatorCredentials | undefined {
  if (!env.HEDERA_TESTNET_BORROWER_ID || !env.HEDERA_TESTNET_BORROWER_KEY) return undefined;
  return { accountId: env.HEDERA_TESTNET_BORROWER_ID, privateKeyHex: stripHexPrefix(env.HEDERA_TESTNET_BORROWER_KEY) };
}

/** Which variables are set, as booleans. Safe to log. */
export function envPresence(env: Env): Record<string, boolean> {
  return Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v !== undefined && v !== false && v !== ""]));
}

/** True when transactions may actually be sent (LIVE_TX=1). */
export function liveTxEnabled(env: Env): boolean {
  return env.LIVE_TX;
}
