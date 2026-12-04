import { describe, expect, it } from "vitest";
import { EnvError, envPresence, operatorFor, parseEnv, requireOperator } from "./env.js";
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
