import { describe, expect, it } from "vitest";
import { parseEnv } from "../config/env.js";
import { decodeCalldata } from "../policy/abis.js";
import { FIXTURE_OPERATOR, fixtureCatalog, tokenAddress } from "../policy/fixtures.js";
import { createBonzoAdapter } from "./bonzo.js";

const catalog = fixtureCatalog("testnet");
const POOL = "0.0.4999355";
const adapter = createBonzoAdapter({ env: parseEnv({ BONZO_LENDING_POOL_TESTNET: POOL }), catalog });
const usdc = tokenAddress(catalog, "USDC").toLowerCase();

describe("Bonzo adapter", () => {
  it("is testnet only and offers the four lending actions", () => {
    expect(adapter.id).toBe("bonzo");
    expect(adapter.networks).toEqual(["testnet"]);
    expect([...adapter.actions]).toEqual(["supply", "withdraw", "borrow", "repay"]);
    expect(adapter.executionKind).toBe("evm");
  });

  it.each([
    ["supply", "deposit", false],
    ["withdraw", "withdraw", true],
    ["borrow", "borrow", false],
    ["repay", "repay", true],
  ])("encodes %s as an Aave v2 %s call that the policy decoder understands", async (action, fn, reducing) => {
    const quote = await adapter.quote({ network: "testnet", action, assetIn: "USDC", amountIn: "5000000" });
    const tx = await adapter.buildTx({ network: "testnet", action, account: FIXTURE_OPERATOR, quote });
    expect(tx.target.toLowerCase()).toBe("0x00000000000000000000000000000000004c48bb"); // 0.0.4999355
    expect(tx.value).toBe("0");
    const decoded = decodeCalldata(tx.target, tx.calldata as `0x${string}`);
    expect(decoded?.functionName).toBe(fn);
    expect(decoded?.tokens).toEqual([usdc]);
    expect(decoded?.recipients).toEqual([FIXTURE_OPERATOR.toLowerCase()]);
    expect(decoded?.riskReducing).toBe(reducing);
    if (!reducing) expect(decoded?.amountsIn).toEqual([{ token: usdc, amount: 5_000_000n }]);
  });

  it("uses WHBAR for HBAR and rejects unknown assets, actions and a missing pool", async () => {
    const quote = await adapter.quote({ network: "testnet", action: "supply", assetIn: "HBAR", amountIn: "100" });
    const tx = await adapter.buildTx({ network: "testnet", action: "supply", account: FIXTURE_OPERATOR, quote });
    expect(decodeCalldata(tx.target, tx.calldata as `0x${string}`)?.tokens).toEqual([tokenAddress(catalog, "WHBAR").toLowerCase()]);
    await expect(adapter.quote({ network: "testnet", action: "supply", assetIn: "DOGE", amountIn: "1" })).rejects.toThrow(/no token/);
    await expect(adapter.quote({ network: "testnet", action: "swap", assetIn: "USDC", amountIn: "1" })).rejects.toThrow(/does not support/);
    const noPool = createBonzoAdapter({ env: parseEnv({}), catalog });
    const q = await noPool.quote({ network: "testnet", action: "supply", assetIn: "USDC", amountIn: "1" });
    await expect(noPool.buildTx({ network: "testnet", action: "supply", account: FIXTURE_OPERATOR, quote: q })).rejects.toThrow(/BONZO_LENDING_POOL_TESTNET/);
  });

  it("commits an exit route for a leg", async () => {
    expect(await adapter.exitRoute({ asset: "USDC", action: "supply", venue: "bonzo" }, "testnet")).toEqual({ venue: "bonzo", assets: ["USDC"], maxSlippageBps: 0 });
  });
});
