import { describe, expect, it } from "vitest";
import { agentTopicFor, EnvError, envPresence, operatorFor, parseEnv, requireOperator, skepticTopicFor } from "./env.js";
import { NETWORKS, resolveNetwork, venueAvailable, venuesOn } from "./networks.js";

const KEY = `0x${"ab".repeat(32)}`;

describe("parseEnv", () => {
  it("applies defaults for an empty environment", () => {
    const env = parseEnv({});
    expect(env.NETWORK).toBe("testnet");
    expect(env.LIVE_TX).toBe(false);
    expect(env.LIVE_READ).toBe(false);
    expect(env.AGENT_MODEL).toBe("claude-sonnet-5-5");
    expect(env.SMALL_EFFORT).toBe("high");
    expect(env.EMBEDDINGS_DIMENSIONS).toBe(1536);
    expect(env.HEDERA_TESTNET_OPERATOR_ID).toBeUndefined();
  });

  it("treats 0.0., 0x and blanks as unset", () => {
    const env = parseEnv({
      HEDERA_TESTNET_OPERATOR_ID: "0.0.",
      HEDERA_TESTNET_OPERATOR_KEY: "0x",
      HEDERA_MAINNET_OPERATOR_ID: "  ",
      HCS_AGENT_TOPIC_ID: "",
      NETWORK: "",
    });
    expect(env.HEDERA_TESTNET_OPERATOR_ID).toBeUndefined();
    expect(env.HEDERA_TESTNET_OPERATOR_KEY).toBeUndefined();
    expect(env.HEDERA_MAINNET_OPERATOR_ID).toBeUndefined();
    expect(env.HCS_AGENT_TOPIC_ID).toBeUndefined();
    expect(env.NETWORK).toBe("testnet");
  });

  it("keeps HCS topics per network: mainnet never falls back to the testnet topic", () => {
    const testnetOnly = parseEnv({ HCS_AGENT_TOPIC_ID: "0.0.11722570", SKEPTIC_HCS_TOPIC_ID: "0.0.7" });
    expect(agentTopicFor(testnetOnly, "testnet")).toBe("0.0.11722570");
    expect(agentTopicFor(testnetOnly, "mainnet")).toBeUndefined();
    expect(skepticTopicFor(testnetOnly, "mainnet")).toBeUndefined();
    const both = parseEnv({ HCS_AGENT_TOPIC_ID: "0.0.11722570", HCS_AGENT_TOPIC_ID_MAINNET: "0.0.9001", SKEPTIC_HCS_TOPIC_ID_MAINNET: "0.0.9002" });
    expect(agentTopicFor(both, "mainnet")).toBe("0.0.9001");
    expect(skepticTopicFor(both, "mainnet")).toBe("0.0.9002");
    expect(agentTopicFor(both, "testnet")).toBe("0.0.11722570");
    expect(parseEnv({ HCS_AGENT_TOPIC_ID_MAINNET: "0.0." }).HCS_AGENT_TOPIC_ID_MAINNET).toBeUndefined();
  });

  it("parses flags", () => {
    expect(parseEnv({ LIVE_TX: "1" }).LIVE_TX).toBe(true);
    expect(parseEnv({ LIVE_READ: "true" }).LIVE_READ).toBe(true);
    expect(parseEnv({ LIVE_TX: "0" }).LIVE_TX).toBe(false);
    expect(() => parseEnv({ LIVE_TX: "maybe" })).toThrow(EnvError);
  });

  it("accepts EVM addresses and Hedera IDs for Bonzo contracts", () => {
    const env = parseEnv({
      BONZO_LENDING_POOL_TESTNET: "0xf67DBe9bD1B331cA379c44b5562EAa1CE831EbC2",
      BONZO_DATA_PROVIDER_TESTNET: "0.0.4999382",
    });
    expect(env.BONZO_LENDING_POOL_TESTNET).toMatch(/^0x/);
    expect(env.BONZO_DATA_PROVIDER_TESTNET).toBe("0.0.4999382");
  });

  it("reports offending variable names, never their values", () => {
    const secret = "not-a-valid-key-SECRET-VALUE";
    try {
      parseEnv({ HEDERA_TESTNET_OPERATOR_KEY: secret });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(EnvError);
      const e = err as EnvError;
      expect(e.variables).toEqual(["HEDERA_TESTNET_OPERATOR_KEY"]);
      expect(e.message).not.toContain(secret);
    }
  });

  it("returns operator credentials without the 0x prefix", () => {
    const env = parseEnv({ HEDERA_TESTNET_OPERATOR_ID: "0.0.11706336", HEDERA_TESTNET_OPERATOR_KEY: KEY });
    expect(operatorFor(env, "testnet")).toEqual({ accountId: "0.0.11706336", privateKeyHex: "ab".repeat(32) });
    expect(operatorFor(env, "mainnet")).toBeUndefined();
    expect(() => requireOperator(env, "mainnet")).toThrow(EnvError);
  });

  it("envPresence exposes booleans only", () => {
    const presence = envPresence(parseEnv({ ANTHROPIC_API_KEY: "sk-secret" }));
    expect(presence.ANTHROPIC_API_KEY).toBe(true);
    expect(JSON.stringify(presence)).not.toContain("sk-secret");
  });
});

describe("networks", () => {
  it("has the section 11 chain IDs", () => {
    expect(NETWORKS.testnet.chainId).toBe(296);
    expect(NETWORKS.mainnet.chainId).toBe(295);
  });

  it("encodes the capability matrix", () => {
    expect(venueAvailable("testnet", "bonzo")).toBe(true);
    expect(venueAvailable("mainnet", "bonzo")).toBe(false);
    expect(venueAvailable("testnet", "sodax")).toBe(false);
    expect(venueAvailable("mainnet", "sodax")).toBe(true);
    expect(venueAvailable("testnet", "stader")).toBe(false);
    expect(venueAvailable("mainnet", "stader")).toBe(true);
    expect(NETWORKS.testnet.capabilities.oracles.pythOnchain).toBe(false);
    expect(NETWORKS.mainnet.capabilities.oracles.supra).toBe(false);
    expect(venuesOn("testnet")).toContain("saucerswap_v2");
    expect(venuesOn("testnet")).not.toContain("polymarket");
  });

  it("resolves endpoints from env without trailing slashes", () => {
    const env = parseEnv({ HEDERA_TESTNET_MIRROR_URL: "https://example.test/" });
    const resolved = resolveNetwork(env, "testnet");
    expect(resolved.mirrorUrl).toBe("https://example.test");
    expect(resolved.rpcUrl).toBe("https://testnet.hashio.io/api");
  });
});

describe("Should/Nice-to-have variables", () => {
  it("parses a blank env with the documented defaults", () => {
    const env = parseEnv({});
    expect(env.TAKE_VAULT_TESTNET).toBeUndefined();
    expect(env.RULE_POKE_INTERVAL_SEC).toBe(3600);
    expect(env.FACTORY_AUDIT).toBe(false);
    expect(env.FACTORY_MAX_FIX_ITERATIONS).toBe(3);
    expect(env.CONSOLIDATION_HOUR_UTC).toBe(3);
    expect(env.SKEPTIC_ENABLED).toBe(true);
    expect(env.SKEPTIC_FADE).toBe(false);
    expect(env.X_POSTING_ENABLED).toBe(false);
    expect(env.XBOT_POLL_MS).toBe(60_000);
    expect(env.X402_MAX_PER_REQUEST_USD).toBe(0.05);
    expect(env.X402_TAKE_BUDGET_USD).toBe(1);
    expect(env.X402_DAILY_CAP_USD).toBe(5);
    expect(env.X402_SELL_ENABLED).toBe(false);
    expect(env.X402_SELL_PRICE_USD).toBe(0.01);
    expect(env.APPROVAL_EXPIRY_SEC).toBe(86_400);
    expect(env.STOCKS_ENABLED).toBe(false);
    expect(env.FUNDING_ASSET).toBe("HBAR");
    expect(parseEnv({ FUNDING_ASSET: "USDC" }).FUNDING_ASSET).toBe("USDC");
    expect(env.POLYMARKET_ENABLED).toBe(false);
    expect(env.POLY_FLOAT_FLOOR_USD).toBe(10);
    expect(env.POLY_FLOAT_CEILING_USD).toBe(25);
    expect(env.POLY_MIN_EDGE).toBe(0.05);
    expect(env.POLY_KELLY_K).toBe(0.25);
    expect(env.POLY_TAKE_BUDGET_USD).toBe(10);
    expect(env.POLY_DAILY_BUDGET_USD).toBe(20);
  });

  it("treats blank, 0.0. and 0x placeholders as unset", () => {
    const env = parseEnv({
      TAKE_VAULT_TESTNET: "0x",
      SKEPTIC_HCS_TOPIC_ID: "0.0.",
      POLYMARKET_DEPOSIT_WALLET: "0x",
      X_BEARER_TOKEN: "",
      SKEPTIC_ENABLED: "",
      POLY_KELLY_K: "",
    });
    expect(env.TAKE_VAULT_TESTNET).toBeUndefined();
    expect(env.SKEPTIC_HCS_TOPIC_ID).toBeUndefined();
    expect(env.POLYMARKET_DEPOSIT_WALLET).toBeUndefined();
    expect(env.X_BEARER_TOKEN).toBeUndefined();
    expect(env.SKEPTIC_ENABLED).toBe(true);
    expect(env.POLY_KELLY_K).toBe(0.25);
  });

  it("accepts overrides, rejects Kelly above 0.25, reports secrets as booleans", () => {
    const env = parseEnv({ SKEPTIC_ENABLED: "0", TAKE_VAULT_TESTNET: "0.0.1234", POLY_KELLY_K: "0.1", X_CLIENT_SECRET: "x-secret", POLYMARKET_SESSION_KEY: "pm-secret" });
    expect(env.SKEPTIC_ENABLED).toBe(false);
    expect(env.TAKE_VAULT_TESTNET).toBe("0.0.1234");
    expect(env.POLY_KELLY_K).toBe(0.1);
    expect(() => parseEnv({ POLY_KELLY_K: "0.5" })).toThrow(EnvError);
    const presence = envPresence(env);
    expect(presence.X_CLIENT_SECRET).toBe(true);
    expect(presence.X_BEARER_TOKEN).toBeFalsy();
    expect(JSON.stringify(presence)).not.toContain("pm-secret");
  });
});

