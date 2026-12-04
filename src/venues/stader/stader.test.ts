import { decodeFunctionData, type Address } from "viem";
import { describe, expect, it } from "vitest";
import { parseEnv } from "../../config/env.js";
import { createManualClock } from "../../lib/clock.js";
import { hederaIdToEvmAddress } from "../../lib/rpc.js";
import type { MirrorClient } from "../../lib/mirror.js";
import { VenueUnavailableError } from "../common.js";
import { createFakeChain } from "../testing.js";
import { STADER_MAINNET, createStaderAdapter, hbarForHbarx, hbarxForHbar, staderAbi } from "./index.js";

const env = parseEnv({});
const ACCOUNT = "0x00000000000000000000000000000000b0b0b0b0";
// Live values read on 2026-12-04: treasury 37,820,469.82336032 HBAR, HBARX supply 261,071,812.40548111 -> 1.4487 HBAR per HBARX.
const TREASURY = 37_820_469_823_360_320n;
const SUPPLY = 26_107_181_240_548_111n;

function fakeMirror(): MirrorClient {
  return {
    baseUrl: "https://mirror.test",
    getAccount: async (id: string) => {
      if (id !== STADER_MAINNET.treasuryAccountId) throw new Error(`unexpected account ${id}`);
      return { account: id, balance: { balance: Number(TREASURY) } };
    },
    getToken: async (id: string) => {
      if (id !== STADER_MAINNET.hbarxTokenId) throw new Error(`unexpected token ${id}`);
      return { token_id: id, name: "HBARX", symbol: "HBARX", decimals: 8, type: "FUNGIBLE_COMMON", total_supply: SUPPLY.toString() };
    },
  } as unknown as MirrorClient;
}

function adapter(stakePaused = false) {
  const chain = createFakeChain({ network: "mainnet", env, stakePaused });
  return createStaderAdapter({ env, mirror: fakeMirror(), evmRead: chain.read, clock: createManualClock(1_800_000_000_000) });
}

describe("Stader HBARX adapter", () => {
  it("is mainnet only and unavailable on testnet", async () => {
    const a = adapter();
    expect(a.networks).toEqual(["mainnet"]);
    expect(a.executionKind).toBe("evm");
    await expect(a.quote({ network: "testnet", action: "stake", assetIn: "HBAR", amountIn: "100000000" })).rejects.toBeInstanceOf(VenueUnavailableError);
    await expect(a.buildTx({ network: "testnet", action: "stake", account: ACCOUNT, params: { amount: "1" } })).rejects.toBeInstanceOf(VenueUnavailableError);
    await expect(a.exitRoute({ asset: "HBARX", action: "stake", venue: "stader" }, "testnet")).rejects.toBeInstanceOf(VenueUnavailableError);
  });

  it("quotes stake at the treasury/supply rate (floor) with slippage", async () => {
    const a = adapter();
    const amount = 1_000n * 10n ** 8n;
    const q = await a.quote({ network: "mainnet", action: "stake", assetIn: "HBAR", amountIn: amount.toString(), slippageBps: 50 });
    expect(q).toMatchObject({ venue: "stader", action: "stake", assetOut: "HBARX", route: ["HBAR", "HBARX"], priceImpactBps: 0 });
    const expected = (amount * SUPPLY) / TREASURY;
    expect(BigInt(q.amountOut)).toBe(expected);
    expect(BigInt(q.amountOut)).toBeLessThan(amount); // 1 HBAR buys < 1 HBARX because HBARX accrued rewards
    expect(BigInt(q.minAmountOut)).toBe((expected * 9950n) / 10_000n);
  });

  it("quotes unstake with the unbonding period and an allowance requirement", async () => {
    const a = adapter();
    const q = await a.quote({ network: "mainnet", action: "unstake", assetIn: "HBARX", amountIn: (100n * 10n ** 8n).toString() });
    expect(q.assetOut).toBe("HBAR");
    expect(BigInt(q.amountOut)).toBe((100n * 10n ** 8n * TREASURY) / SUPPLY);
    expect(q.details).toMatchObject({ unbondingSeconds: 86_400, requiresHbarxAllowance: true });
  });

  it("stake and unstake are inverse up to rounding (never favours the user)", () => {
    const rate = { treasuryTinybar: TREASURY, hbarxSupply: SUPPLY };
    for (const amount of [1n, 7n, 123_456_789n, 10n ** 12n]) {
      expect(hbarForHbarx(hbarxForHbar(amount, rate), rate)).toBeLessThanOrEqual(amount);
    }
    expect(() => hbarxForHbar(1n, { treasuryTinybar: 0n, hbarxSupply: 1n })).toThrow();
  });

  it("rejects the wrong input asset and unsupported actions", async () => {
    const a = adapter();
    await expect(a.quote({ network: "mainnet", action: "stake", assetIn: "HBARX", amountIn: "1" })).rejects.toMatchObject({ code: "bad_request" });
    await expect(a.quote({ network: "mainnet", action: "unstake", assetIn: "HBAR", amountIn: "1" })).rejects.toMatchObject({ code: "bad_request" });
    await expect(a.quote({ network: "mainnet", action: "swap", assetIn: "HBAR", amountIn: "1" })).rejects.toMatchObject({ code: "unsupported_action" });
  });

  it("stake() calldata: payable, value = amount in tinybars, target = staking contract 0.0.1027588", async () => {
    const a = adapter();
    const q = await a.quote({ network: "mainnet", action: "stake", assetIn: "HBAR", amountIn: "250000000" });
    const tx = await a.buildTx({ network: "mainnet", action: "stake", account: ACCOUNT, quote: q });
    expect(tx.target.toLowerCase()).toBe(hederaIdToEvmAddress("0.0.1027588").toLowerCase());
    expect(tx.value).toBe("250000000");
    expect(decodeFunctionData({ abi: staderAbi, data: tx.calldata as Address }).functionName).toBe("stake");
  });

  it("unStake(uint256) and withdraw(uint256) calldata", async () => {
    const a = adapter();
    const unstake = await a.buildTx({ network: "mainnet", action: "unstake", account: ACCOUNT, params: { amount: "12345" } });
    const d = decodeFunctionData({ abi: staderAbi, data: unstake.calldata as Address });
    expect(d.functionName).toBe("unStake");
    expect(d.args).toEqual([12345n]);
    expect(unstake.value).toBe("0");
    const claim = await a.buildTx({ network: "mainnet", action: "claim", account: ACCOUNT, params: { index: 3 } });
    expect(claim.target.toLowerCase()).toBe(hederaIdToEvmAddress("0.0.1027587").toLowerCase());
    expect(decodeFunctionData({ abi: staderAbi, data: claim.calldata as Address })).toMatchObject({ functionName: "withdraw", args: [3n] });
    await expect(a.buildTx({ network: "mainnet", action: "stake", account: ACCOUNT })).rejects.toMatchObject({ code: "bad_request" });
    await expect(a.buildTx({ network: "mainnet", action: "claim", account: ACCOUNT })).rejects.toMatchObject({ code: "bad_request" });
    await expect(a.buildTx({ network: "mainnet", action: "swap", account: ACCOUNT })).rejects.toMatchObject({ code: "unsupported_action" });
  });

  it("reads the exchange rate and the paused flag", async () => {
    const a = adapter();
    expect(await a.exchangeRate()).toBeCloseTo(1.4487, 3);
    expect(await a.isStakePaused()).toBe(false);
    expect(await adapter(true).isStakePaused()).toBe(true);
  });

  it("exit route is the HBARX unwind through the staking contract", async () => {
    const r = await adapter().exitRoute({ asset: "HBARX", action: "stake", venue: "stader" }, "mainnet");
    expect(r).toMatchObject({ venue: "stader", assets: ["HBARX", "HBAR"] });
    expect(r.adapter?.toLowerCase()).toBe(hederaIdToEvmAddress("0.0.1027588").toLowerCase());
  });
});
