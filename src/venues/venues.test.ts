import { describe, expect, it } from "vitest";
import { parseEnv } from "../config/env.js";
import { venueAvailable } from "../config/networks.js";
import type { VenueAdapter } from "../shared/ports.js";
import { getVenueAdapters } from "./index.js";

const env = parseEnv({});

const bonzo: VenueAdapter = {
  id: "bonzo",
  networks: ["testnet"],
  actions: ["supply"],
  executionKind: "evm",
  quote: async () => {
    throw new Error("unused");
  },
  buildTx: async () => {
    throw new Error("unused");
  },
  exitRoute: async () => ({ venue: "bonzo", assets: ["USDC"], maxSlippageBps: 0 }),
};

describe("getVenueAdapters", () => {
  it("testnet: SaucerSwap V1 and V2 plus the additional bridges (Stader and SODAX are mainnet)", () => {
    expect(getVenueAdapters("testnet", { env }).map((a) => a.id)).toEqual(["saucerswap_v1", "saucerswap_v2", "layerzero", "ccip", "axelar"]);
  });

  it("mainnet: SaucerSwap, Stader, SODAX and the additional bridges", () => {
    expect(getVenueAdapters("mainnet", { env }).map((a) => a.id)).toEqual(["saucerswap_v1", "saucerswap_v2", "stader", "sodax", "layerzero", "ccip", "axelar"]);
  });

  it("only returns adapters whose venue is in the capability matrix and which declare the network", () => {
    for (const network of ["testnet", "mainnet"] as const) {
      for (const a of getVenueAdapters(network, { env, extraAdapters: [bonzo] })) {
        expect(venueAvailable(network, a.id)).toBe(true);
        expect(a.networks).toContain(network);
      }
    }
  });

  it("adds other lanes' adapters when the network allows them (bonzo: testnet only)", () => {
    expect(getVenueAdapters("testnet", { env, extraAdapters: [bonzo] }).map((a) => a.id)).toContain("bonzo");
    expect(getVenueAdapters("mainnet", { env, extraAdapters: [bonzo] }).map((a) => a.id)).not.toContain("bonzo");
  });

  it("does not let an extra adapter shadow one of ours", () => {
    const impostor: VenueAdapter = { ...bonzo, id: "saucerswap_v1", networks: ["testnet", "mainnet"] };
    const adapters = getVenueAdapters("testnet", { env, extraAdapters: [impostor] });
    expect(adapters.filter((a) => a.id === "saucerswap_v1")).toHaveLength(1);
    expect(adapters.find((a) => a.id === "saucerswap_v1")!.actions).toContain("swap");
  });

  it("every adapter declares its execution kind and an action list", () => {
    for (const a of getVenueAdapters("mainnet", { env })) {
      expect(["evm", "asyncIntent"]).toContain(a.executionKind);
      expect(a.actions.length).toBeGreaterThan(0);
      // Bridge adapters (N10) send bridge-out as an EVM tx and offer an intent API only for bridge-in (a tx on the source chain).
      if (!("protocol" in a)) expect(a.executionKind === "asyncIntent").toBe(a.intent !== undefined);
    }
  });
});
