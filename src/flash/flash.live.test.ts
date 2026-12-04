// Read-only against Bonzo testnet: gated by LIVE_READ=1. Sends nothing.
import { describe, expect, it } from "vitest";
import { parseEnv } from "../config/env.js";
import { createMirrorClient } from "../lib/mirror.js";
import { createRpcClient, hederaIdToEvmAddress } from "../lib/rpc.js";
import { bonzoAddresses, readBonzoMarket, readBonzoState, BONZO_TESTNET_IDS } from "./bonzo.js";
import type { FlashDeps } from "./deps.js";

const live = process.env.LIVE_READ === "1";

describe.skipIf(!live)("Bonzo testnet (read-only)", () => {
  const env = parseEnv({ HEDERA_TESTNET_OPERATOR_ID: "0.0.11706336", HEDERA_TESTNET_BORROWER_ID: "0.0.11706354" });
  const deps: FlashDeps = { env, mirror: createMirrorClient("https://testnet.mirrornode.hedera.com"), rpc: createRpcClient(env, "testnet") };

  it("the Hedera IDs and the EVM addresses in env.example name the same contracts", async () => {
    const addresses = bonzoAddresses(parseEnv({}));
    expect(addresses.pool).toBe(hederaIdToEvmAddress(BONZO_TESTNET_IDS.lendingPool));
    const fromEnv = bonzoAddresses(
      parseEnv({
        BONZO_LENDING_POOL_TESTNET: "0xf67DBe9bD1B331cA379c44b5562EAa1CE831EbC2",
        BONZO_ADDRESSES_PROVIDER_TESTNET: "0x873575d4AeeBe015AcF3BB17AAa9DD248cc76D68",
        BONZO_DATA_PROVIDER_TESTNET: "0x121A2AFFA5f595175E60E01EAeF0dec43Cc3b024",
      }),
    );
    for (const [id, evm] of [
      [BONZO_TESTNET_IDS.lendingPool, fromEnv.pool],
      [BONZO_TESTNET_IDS.addressesProvider, fromEnv.addressesProvider],
      [BONZO_TESTNET_IDS.dataProvider, fromEnv.dataProvider],
    ] as const) {
      const response = await fetch(`https://testnet.mirrornode.hedera.com/api/v1/contracts/${id}`);
      const body = (await response.json()) as { evm_address: string };
      expect(body.evm_address.toLowerCase()).toBe(evm.toLowerCase());
    }
  });

  it("reads reserves, the flash premium and the borrower's account data", async () => {
    const market = await readBonzoMarket(deps);
    console.log(
      "reserves",
      market.reserves.map((r) => `${r.symbol}@${r.address} ltv=${r.ltvBps} lt=${r.liquidationThresholdBps} bonus=${r.liquidationBonusBps} dec=${r.decimals}`),
      "premiumBps",
      market.premiumBps.toString(),
    );
    expect(market.premiumBps).toBe(9n);
    expect(market.reserves.length).toBeGreaterThan(0);
    const state = await readBonzoState(deps, "0.0.11706354");
    console.log("borrower", state);
    expect(state.account).toMatch(/^0x/);
  });
});
