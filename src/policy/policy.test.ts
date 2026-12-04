import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { encodeFunctionData } from "viem";
import { createMockHcsPublisher } from "../hcs/mock.js";
import { createManualClock } from "../lib/clock.js";
import type { PolicyStage } from "../shared/schemas.js";
import { KNOWN_ABI, decodeCalldata } from "./abis.js";
import { compileProfileToPolicy, createPolicyEngine, type PolicyEvent } from "./index.js";
import {
  FIXTURE_OPERATOR,
  FIXTURE_ROUTER,
  FIXTURE_VAULT,
  fakePrices,
  fixtureCatalog,
  testProfile,
  tokenAddress,
} from "./fixtures.js";

const DAY = 24 * 3600 * 1000;
const catalog = fixtureCatalog("testnet");
const usdc = tokenAddress(catalog, "USDC");
const sauce = tokenAddress(catalog, "SAUCE");
const whbar = tokenAddress(catalog, "WHBAR");

function setup(profileOverrides: Record<string, unknown> = {}, extra: Partial<Parameters<typeof createPolicyEngine>[0]> = {}) {
  const clock = createManualClock(1_800_000_000_000);
  const prices = fakePrices(clock);
  const events: PolicyEvent[] = [];
  const engine = createPolicyEngine({
    network: "testnet",
    profile: testProfile(profileOverrides),
    prices,
    catalog,
    clock,
    allowedContracts: [FIXTURE_ROUTER],
    allowedRecipients: [FIXTURE_VAULT],
    notify: (e) => void events.push(e),
    ...extra,
  });
  return { clock, prices, engine, events };
}

const swapCtx = (over: Record<string, unknown> = {}) => ({
  network: "testnet" as const,
  phase: "execute" as const,
  toolName: "saucerswap_swap_tool",
  venue: "saucerswap_v1" as const,
  action: "swap",
  actor: "agent" as const,
  ...over,
});

function swapCalldata(amountIn: bigint, path: string[], to = FIXTURE_VAULT) {
  return encodeFunctionData({
    abi: KNOWN_ABI,
    functionName: "swapExactTokensForTokens",
    args: [amountIn, 1n, path as `0x${string}`[], to as `0x${string}`, 9_999_999_999n],
  });
}

describe("compileProfileToPolicy", () => {
  it("is deterministic and hashes the params", () => {
    const a = compileProfileToPolicy(testProfile(), "testnet");
    const b = compileProfileToPolicy(testProfile(), "testnet");
    expect(a).toEqual(b);
    expect(a.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(compileProfileToPolicy(testProfile({ maxLeverage: 2 }), "testnet").hash).not.toBe(a.hash);
  });
  it("gates venues by risk dial and network", () => {
    expect(compileProfileToPolicy(testProfile({ riskDial: 0 }), "mainnet").allowedVenues).toEqual(
      ["hedera_core", "saucerswap_v1", "saucerswap_v2", "sodax", "vault"].sort(),
    );
    expect(compileProfileToPolicy(testProfile({ riskDial: 3 }), "testnet").allowedVenues).toContain("bonzo");
    expect(compileProfileToPolicy(testProfile({ riskDial: 3 }), "mainnet").allowedVenues).not.toContain("bonzo");
    expect(compileProfileToPolicy(testProfile({ riskDial: 1 }), "mainnet").allowedVenues).toContain("stader");
  });
  it("normalises banned assets", () => {
    expect(compileProfileToPolicy(testProfile({ bannedAssets: ["sauce", "SAUCE", "pepe"] }), "testnet").bannedAssets).toEqual(["PEPE", "SAUCE"]);
  });
});

describe("preTool", () => {
  it("allows a tool in its phase", async () => {
    const { engine } = setup();
    expect((await engine.evaluate("preTool", swapCtx())).outcome).toBe("allow");
  });
  it("denies a tool outside its phase, an unknown tool and a wrong network", async () => {
    const { engine } = setup();
    expect((await engine.evaluate("preTool", swapCtx({ phase: "intake" }))).reasons[0]?.rule).toBe("wrong_phase");
    expect((await engine.evaluate("preTool", swapCtx({ toolName: "drain_wallet" }))).reasons[0]?.rule).toBe("unknown_tool");
    expect((await engine.evaluate("preTool", swapCtx({ network: "mainnet" }))).reasons[0]?.rule).toBe("network_binding");
  });
  it("denies mutating tools without a phase", async () => {
    const { engine } = setup();
    expect((await engine.evaluate("preTool", swapCtx({ phase: undefined }))).outcome).toBe("deny");
  });
  it("needs approval for every mutating call when the autonomy threshold is zero, but not for the owner or exits", async () => {
    const { engine } = setup({ autonomyThresholdUsd: 0 });
    expect((await engine.evaluate("preTool", swapCtx())).outcome).toBe("needs_approval");
    expect((await engine.evaluate("preTool", swapCtx({ actor: "owner" }))).outcome).toBe("allow");
    expect((await engine.evaluate("preTool", swapCtx({ action: "withdraw", toolName: "bonzo_withdraw_tool", venue: "bonzo", phase: "monitor" }))).outcome).toBe("allow");
  });
  it("denies a venue the risk dial does not allow", async () => {
    const { engine } = setup({ riskDial: 0 });
    const d = await engine.evaluate("preTool", swapCtx({ toolName: "bonzo_supply_tool", venue: "bonzo", action: "supply" }));
    expect(d.outcome).toBe("deny");
  });
});

describe("postNormalize", () => {
  it("allows a small swap and values it from params through the oracle", async () => {
    const { engine, prices } = setup();
    const d = await engine.evaluate("postNormalize", swapCtx({ params: { assetIn: "HBAR", amountIn: String(100n * 10n ** 8n), slippageBps: 50 } }));
    expect(d.outcome).toBe("allow");
    expect(prices.calls).toContain("HBAR/USD");
  });
  it("denies over the per-tx cap (priced from params, ignoring a lower declared value)", async () => {
    const { engine } = setup();
    // 2000 HBAR at $0.2 = $400 > $250, though the caller declares $1.
    const d = await engine.evaluate(
      "postNormalize",
      swapCtx({ usdValue: 1, params: { assetIn: "HBAR", amountIn: String(2000n * 10n ** 8n), slippageBps: 50 } }),
    );
    expect(d.outcome).toBe("deny");
    expect(d.reasons.map((r) => r.rule)).toContain("per_tx_cap");
  });
  it("denies slippage above the cap and clamps a missing one", async () => {
    const { engine } = setup();
    expect((await engine.evaluate("postNormalize", swapCtx({ usdValue: 10, slippageBps: 101 }))).reasons.map((r) => r.rule)).toContain("slippage_cap");
    const clamped = await engine.evaluate("postNormalize", swapCtx({ usdValue: 10 }));
    expect(clamped.outcome).toBe("allow");
    expect(clamped.adjustedParams).toEqual({ slippageBps: 100 });
  });
  it("denies leverage above the profile and price impact above the cap", async () => {
    const { engine } = setup({ maxLeverage: 2 });
    expect((await engine.evaluate("postNormalize", swapCtx({ usdValue: 10, slippageBps: 50, leverage: 3 }))).reasons.map((r) => r.rule)).toContain("leverage_cap");
    expect((await engine.evaluate("postNormalize", swapCtx({ usdValue: 10, slippageBps: 50, leverage: 2 }))).outcome).toBe("allow");
    expect(
      (await engine.evaluate("postNormalize", swapCtx({ usdValue: 10, slippageBps: 50, params: { priceImpactBps: 500 } }))).reasons.map((r) => r.rule),
    ).toContain("price_impact_cap");
  });
  it("denies banned assets and assets outside the catalog", async () => {
    const { engine } = setup({ bannedAssets: ["SAUCE"] });
    expect((await engine.evaluate("postNormalize", swapCtx({ usdValue: 1, slippageBps: 50, assets: ["HBAR", "SAUCE"] }))).reasons.map((r) => r.rule)).toContain("banned_asset");
    expect((await engine.evaluate("postNormalize", swapCtx({ usdValue: 1, slippageBps: 50, assets: ["0.0.1183558"] }))).reasons.map((r) => r.rule)).toContain("banned_asset");
    expect((await engine.evaluate("postNormalize", swapCtx({ usdValue: 1, slippageBps: 50, assets: ["DOGE"] }))).reasons.map((r) => r.rule)).toContain("asset_not_allowed");
  });
  it("blocks assets above the profile's risk dial", async () => {
    const { engine } = setup({ riskDial: 0 });
    const d = await engine.evaluate("postNormalize", swapCtx({ usdValue: 1, slippageBps: 50, assets: ["HBARX"] }));
    expect(d.reasons.map((r) => r.rule)).toContain("risk_dial");
  });
  it("refuses when the USD value cannot be determined", async () => {
    const { engine } = setup({}, { prices: undefined });
    const d = await engine.evaluate("postNormalize", swapCtx({ slippageBps: 50, params: { assetIn: "HBAR", amountIn: "100000000" } }));
    expect(d.reasons.map((r) => r.rule)).toContain("usd_unavailable");
  });
  it("treats a stale oracle price as unavailable", async () => {
    const { engine, clock } = setup();
    clock.advance(10_000);
    const stale = createPolicyEngine({
      network: "testnet",
      profile: testProfile(),
      catalog,
      clock,
      prices: { latest: async (pair) => ({ pair, price: 0.2, confidence: 0, publishTime: Math.floor(clock.now() / 1000) - 3600, source: "mock" }), subscribe: () => () => undefined },
    });
    const d = await stale.evaluate("postNormalize", swapCtx({ slippageBps: 50, params: { assetIn: "HBAR", amountIn: "100000000" } }));
    expect(d.reasons.map((r) => r.rule)).toContain("usd_unavailable");
    expect(engine).toBeDefined();
  });
  it("exempts exits from spend caps and slippage cap", async () => {
    const { engine } = setup();
    const d = await engine.evaluate("postNormalize", swapCtx({ usdValue: 9_999, slippageBps: 900, params: { exit: true, assetIn: "SAUCE", assetOut: "USDC" } }));
    expect(d.outcome).toBe("allow");
  });
  it("lets a banned asset be sold on exit but not bought", async () => {
    const { engine } = setup({ bannedAssets: ["SAUCE"] });
    const sell = await engine.evaluate("postNormalize", swapCtx({ params: { exit: true, assetIn: "SAUCE", assetOut: "USDC" } }));
    expect(sell.outcome).toBe("allow");
    const buy = await engine.evaluate("postNormalize", swapCtx({ usdValue: 1, slippageBps: 10, params: { exit: true, assetIn: "USDC", assetOut: "SAUCE" } }));
    expect(buy.outcome).toBe("deny");
  });
  it("needs approval for transfers to unverified recipients and denies non-allowlisted ones", async () => {
    const noList = setup({}, { allowedRecipients: undefined });
    expect((await noList.engine.evaluate("postNormalize", swapCtx({ toolName: "transfer_hbar_tool", action: undefined, venue: undefined, usdValue: 1, params: { recipients: ["0.0.99"] } }))).outcome).toBe("needs_approval");
    const listed = setup();
    expect((await listed.engine.evaluate("postNormalize", swapCtx({ toolName: "transfer_hbar_tool", action: undefined, venue: undefined, usdValue: 1, params: { recipients: ["0.0.99"] } }))).reasons.map((r) => r.rule)).toContain("recipient_not_allowed");
  });
  it("fails closed on an invalid context", async () => {
    const { engine } = setup();
    const d = await engine.evaluate("postNormalize", { network: "moon" } as never);
    expect(d.outcome).toBe("deny");
    expect(d.reasons[0]?.rule).toBe("invalid_context");
  });
  it("fails closed when the profile loader throws", async () => {
    const engine = createPolicyEngine({ network: "testnet", profile: async () => Promise.reject(new Error("db down")) });
    const d = await engine.evaluate("preTool", swapCtx());
    expect(d.outcome).toBe("deny");
    expect(d.reasons[0]?.rule).toBe("engine_error");
  });
  it("picks up profile changes between evaluations", async () => {
    let profile = testProfile();
    const engine = createPolicyEngine({ network: "testnet", profile: async () => profile });
    expect((await engine.evaluate("postNormalize", swapCtx({ usdValue: 200, slippageBps: 10 }))).outcome).toBe("allow");
    profile = testProfile({ caps: { perTxUsd: 100 } });
    expect((await engine.evaluate("postNormalize", swapCtx({ usdValue: 200, slippageBps: 10 }))).outcome).toBe("deny");
  });
});

describe("rolling daily spend and per-take cap", () => {
  it("counts a rolling 24 h window", async () => {
    const { engine, clock } = setup({ caps: { perDayUsd: 300, perTxUsd: 250, perTakeUsd: 10_000 } });
    await engine.recordSpend({ usd: 200, kind: "trade" });
    const over = await engine.evaluate("postNormalize", swapCtx({ usdValue: 150, slippageBps: 10 }));
    expect(over.reasons.map((r) => r.rule)).toContain("daily_cap");
    clock.advance(DAY + 1);
    expect((await engine.evaluate("postNormalize", swapCtx({ usdValue: 150, slippageBps: 10 }))).outcome).toBe("allow");
  });
  it("ignores data, gas and flash spend for the trade cap", async () => {
    const { engine } = setup({ caps: { perDayUsd: 100, perTxUsd: 250, perTakeUsd: 10_000 } });
    await engine.recordSpend({ usd: 90, kind: "data" });
    await engine.recordSpend({ usd: 90, kind: "flash" });
    expect((await engine.evaluate("postNormalize", swapCtx({ usdValue: 90, slippageBps: 10 }))).outcome).toBe("allow");
  });
  it("enforces the per-take cap per take", async () => {
    const { engine } = setup({ caps: { perTakeUsd: 100, perDayUsd: 10_000, perTxUsd: 250 } });
    await engine.recordSpend({ usd: 80, takeId: "0xaa", kind: "trade" });
    expect((await engine.evaluate("postNormalize", swapCtx({ takeId: "0xaa", usdValue: 30, slippageBps: 10 }))).reasons.map((r) => r.rule)).toContain("per_take_cap");
    expect((await engine.evaluate("postNormalize", swapCtx({ takeId: "0xbb", usdValue: 30, slippageBps: 10 }))).outcome).toBe("allow");
  });
  it("reports the remaining daily budget", async () => {
    const { engine } = setup({ caps: { perDayUsd: 500, perTxUsd: 250, perTakeUsd: 400 } });
    await engine.recordSpend({ usd: 120, kind: "trade" });
    expect(await engine.remainingDailyUsd()).toBe(380);
  });
});

describe("postCore: decoded transaction", () => {
  const tx = (calldata: string, value = "0", target = FIXTURE_ROUTER) => ({ target, calldata, value });

  it("decodes a V1 swap and prices it from the calldata", async () => {
    const decoded = decodeCalldata(FIXTURE_ROUTER, swapCalldata(5_000_000n, [usdc, sauce]));
    expect(decoded?.functionName).toBe("swapExactTokensForTokens");
    expect(decoded?.recipients).toEqual([FIXTURE_VAULT]);
    expect(decoded?.amountsIn).toEqual([{ token: usdc.toLowerCase(), amount: 5_000_000n }]);
    const { engine } = setup();
    // 5 USDC = $5, allowed even with no declared value.
    expect((await engine.evaluate("postCore", swapCtx({ tx: tx(swapCalldata(5_000_000n, [usdc, sauce])) }))).outcome).toBe("allow");
    // 300 USDC = $300 > per-tx cap although the tool declared $1.
    const big = await engine.evaluate("postCore", swapCtx({ usdValue: 1, tx: tx(swapCalldata(300_000_000n, [usdc, sauce])) }));
    expect(big.reasons.map((r) => r.rule)).toContain("per_tx_cap");
  });
  it("requires approval above the autonomy threshold only for the agent", async () => {
    const { engine } = setup();
    const data = swapCalldata(150_000_000n, [usdc, sauce]); // $150 > $100 threshold, < $250 cap
    expect((await engine.evaluate("postCore", swapCtx({ tx: tx(data) }))).outcome).toBe("needs_approval");
    expect((await engine.evaluate("postCore", swapCtx({ tx: tx(data), actor: "owner" }))).outcome).toBe("allow");
    expect((await engine.evaluate("postCore", swapCtx({ tx: tx(swapCalldata(50_000_000n, [usdc, sauce])) }))).outcome).toBe("allow");
  });
  it("denies a target or spender that is not allowlisted", async () => {
    const { engine } = setup();
    const other = "0x00000000000000000000000000000000000000c3";
    expect((await engine.evaluate("postCore", swapCtx({ tx: tx(swapCalldata(1_000_000n, [usdc, sauce]), "0", other) }))).reasons.map((r) => r.rule)).toContain("contract_not_allowed");
    const approve = encodeFunctionData({ abi: KNOWN_ABI, functionName: "approve", args: [other as `0x${string}`, 1_000_000n] });
    const d = await engine.evaluate("postCore", swapCtx({ tx: tx(approve, "0", usdc) }));
    expect(d.reasons.map((r) => r.rule)).toContain("contract_not_allowed");
    const good = encodeFunctionData({ abi: KNOWN_ABI, functionName: "approve", args: [FIXTURE_ROUTER as `0x${string}`, 1_000_000n] });
    expect((await engine.evaluate("postCore", swapCtx({ tx: tx(good, "0", usdc) }))).outcome).toBe("allow");
  });
  it("denies an infinite approval through the per-tx cap and a swap to a stranger", async () => {
    const { engine } = setup();
    const inf = encodeFunctionData({ abi: KNOWN_ABI, functionName: "approve", args: [FIXTURE_ROUTER as `0x${string}`, 2n ** 256n - 1n] });
    expect((await engine.evaluate("postCore", swapCtx({ tx: tx(inf, "0", usdc) }))).reasons.map((r) => r.rule)).toContain("per_tx_cap");
    const stranger = swapCalldata(1_000_000n, [usdc, sauce], "0x00000000000000000000000000000000000000d4");
    expect((await engine.evaluate("postCore", swapCtx({ tx: tx(stranger) }))).reasons.map((r) => r.rule)).toContain("recipient_not_allowed");
  });
  it("denies a token outside the catalog in the path and a banned token", async () => {
    const { engine } = setup({ bannedAssets: ["SAUCE"] });
    const meme = "0x00000000000000000000000000000000000f00d1";
    expect((await engine.evaluate("postCore", swapCtx({ tx: tx(swapCalldata(1_000_000n, [usdc, meme])) }))).reasons.map((r) => r.rule)).toContain("token_not_allowed");
    // The banned token is only visible in the decoded path: assets are re-derived from the catalog by address.
    const d = await engine.evaluate("postCore", swapCtx({ assets: ["SAUCE"], tx: tx(swapCalldata(1_000_000n, [usdc, sauce])) }));
    expect(d.reasons.map((r) => r.rule)).toContain("banned_asset");
  });
  it("asks for approval on an unknown selector and values native value", async () => {
    const { engine } = setup();
    const d = await engine.evaluate("postCore", swapCtx({ tx: tx("0xdeadbeef") }));
    expect(d.outcome).toBe("needs_approval");
    expect(d.reasons[0]?.rule).toBe("unknown_selector");
    // 2000 HBAR value (tinybars) = $400 over the cap.
    const wrap = encodeFunctionData({ abi: KNOWN_ABI, functionName: "deposit" });
    const rich = await engine.evaluate("postCore", swapCtx({ tx: tx(wrap, String(2000n * 10n ** 8n), whbar) }));
    expect(rich.reasons.map((r) => r.rule)).toContain("per_tx_cap");
  });
  it("lets risk-reducing calls through caps and approval but still checks recipients", async () => {
    const { engine } = setup();
    const withdraw = (to: string) =>
      encodeFunctionData({ abi: KNOWN_ABI, functionName: "withdraw", args: [usdc as `0x${string}`, 2n ** 255n, to as `0x${string}`] });
    expect((await engine.evaluate("postCore", swapCtx({ action: "withdraw", venue: "bonzo", tx: tx(withdraw(FIXTURE_VAULT)) }))).outcome).toBe("allow");
    const bad = await engine.evaluate("postCore", swapCtx({ action: "withdraw", venue: "bonzo", tx: tx(withdraw(FIXTURE_OPERATOR)) }));
    expect(bad.reasons.map((r) => r.rule)).toContain("recipient_not_allowed");
  });
  it("uses injected decoders for contracts outside the built-in ABIs", async () => {
    const decoder = (_t: string, data: string) =>
      data === "0xcafe0001"
        ? { functionName: "flash", selector: "0xcafe0001" as const, tokens: [usdc.toLowerCase()], amountsIn: [{ token: usdc.toLowerCase(), amount: 300_000_000n }], recipients: [FIXTURE_VAULT], contracts: [], usesNativeValue: false, riskReducing: false, isApproval: false }
        : undefined;
    const { engine } = setup({}, { decoders: [decoder] });
    // decoded as a $300 move: over the per-tx cap rather than "unknown selector"
    const d = await engine.evaluate("postCore", swapCtx({ tx: tx("0xcafe0001") }));
    expect(d.reasons.map((r) => r.rule)).toContain("per_tx_cap");
    expect(d.reasons.map((r) => r.rule)).not.toContain("unknown_selector");
    expect((await engine.evaluate("postCore", swapCtx({ tx: tx("0xcafe0002") }))).reasons[0]?.rule).toBe("unknown_selector");
  });
  it("decodes V2 exactInput paths and multicall wrappers", () => {
    const path = `0x${usdc.slice(2)}000bb8${sauce.slice(2)}` as `0x${string}`;
    const inner = encodeFunctionData({
      abi: KNOWN_ABI,
      functionName: "exactInput",
      args: [{ path, recipient: FIXTURE_VAULT as `0x${string}`, deadline: 1n, amountIn: 7n, amountOutMinimum: 3n }],
    });
    const multi = encodeFunctionData({ abi: KNOWN_ABI, functionName: "multicall", args: [[inner, encodeFunctionData({ abi: KNOWN_ABI, functionName: "refundETH" })]] });
    const d = decodeCalldata(FIXTURE_ROUTER, multi);
    expect(d?.tokens).toEqual([usdc.toLowerCase(), sauce.toLowerCase()]);
    expect(d?.amountsIn).toEqual([{ token: usdc.toLowerCase(), amount: 7n }]);
    expect(d?.minOut).toBe(3n);
    expect(d?.riskReducing).toBe(false);
    expect(decodeCalldata(FIXTURE_ROUTER, "0x12345678")).toBeUndefined();
  });
  it("swap-for-HBAR multicall: the router as intermediate recipient is dropped only when unwrapWHBAR pays out", () => {
    const path = `0x${usdc.slice(2)}000bb8${sauce.slice(2)}` as `0x${string}`;
    const toRouter = encodeFunctionData({
      abi: KNOWN_ABI,
      functionName: "exactInput",
      args: [{ path, recipient: FIXTURE_ROUTER as `0x${string}`, deadline: 1n, amountIn: 7n, amountOutMinimum: 3n }],
    });
    const unwrap = encodeFunctionData({ abi: KNOWN_ABI, functionName: "unwrapWHBAR", args: [3n, FIXTURE_VAULT as `0x${string}`] });
    const withUnwrap = decodeCalldata(FIXTURE_ROUTER, encodeFunctionData({ abi: KNOWN_ABI, functionName: "multicall", args: [[toRouter, unwrap]] }));
    expect(withUnwrap?.recipients).toEqual([FIXTURE_VAULT.toLowerCase()]);
    const withoutUnwrap = decodeCalldata(FIXTURE_ROUTER, encodeFunctionData({ abi: KNOWN_ABI, functionName: "multicall", args: [[toRouter]] }));
    expect(withoutUnwrap?.recipients).toEqual([FIXTURE_ROUTER.toLowerCase()]);
  });
});

describe("postTool", () => {
  const result = (over: Record<string, unknown> = {}) => ({ status: "SUCCESS", txId: "0.0.1@1.1", ...over });

  it("records spend once and publishes an audit envelope", async () => {
    const hcs = createMockHcsPublisher();
    const { engine } = setup({}, { hcs });
    await engine.evaluate("postTool", swapCtx({ usdValue: 40, takeId: "0xaa", assets: ["USDC"], result: result() }));
    expect(await engine.remainingDailyUsd()).toBe(460);
    expect(hcs.ofType("TOOL_AUDIT")).toHaveLength(1);
    expect(hcs.ofType("TOOL_AUDIT")[0]?.body).toMatchObject({ kind: "tool_audit", tool: "saucerswap_swap_tool", outcome: "success", usd: 40 });
  });
  it("does not record failed, dry-run or already-recorded executions", async () => {
    const hcs = createMockHcsPublisher();
    const { engine } = setup({}, { hcs });
    await engine.evaluate("postTool", swapCtx({ usdValue: 40, result: result({ status: "ERROR" }) }));
    await engine.evaluate("postTool", swapCtx({ usdValue: 40, result: result({ dryRun: true }) }));
    await engine.evaluate("postTool", swapCtx({ usdValue: 40, result: result({ spendRecorded: true }) }));
    expect(await engine.remainingDailyUsd()).toBe(500);
    // dry-run publishes nothing; the failed and the pre-recorded call are audited
    expect(hcs.ofType("TOOL_AUDIT")).toHaveLength(2);
  });
  it("does not count exits as spend", async () => {
    const { engine } = setup();
    await engine.evaluate("postTool", swapCtx({ usdValue: 40, action: "unstake", result: result() }));
    expect(await engine.remainingDailyUsd()).toBe(500);
  });
  it("survives an HCS failure and notifies", async () => {
    const { engine, events } = setup({}, { hcs: { createTakeTopic: async () => ({ topicId: "0.0.1", dryRun: true }), publish: async () => Promise.reject(new Error("hcs down")) } });
    const d = await engine.evaluate("postTool", swapCtx({ usdValue: 5, result: result() }));
    expect(d.outcome).toBe("allow");
    expect(events.some((e) => e.stage === "postTool")).toBe(true);
  });
  it("notifies on denials", async () => {
    const { engine, events } = setup();
    await engine.evaluate("postNormalize", swapCtx({ usdValue: 9_999, slippageBps: 10 }));
    expect(events).toHaveLength(1);
    expect(events[0]?.decision.outcome).toBe("deny");
  });
});

describe("spend-policy laws (fast-check)", () => {
  const stages: PolicyStage[] = ["postNormalize", "postCore"];

  it("never approves a spend that pushes the rolling daily total over the cap, and denies exactly those", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 50, max: 600 }),
        fc.array(fc.record({ usd: fc.integer({ min: 1, max: 400 }), gapMs: fc.integer({ min: 0, max: 20 * 3600 * 1000 }) }), { minLength: 1, maxLength: 25 }),
        async (perDay, steps) => {
          const { engine, clock } = setup({ caps: { perDayUsd: perDay, perTxUsd: 250, perTakeUsd: 1_000_000 } });
          const allowed: { usd: number; at: number }[] = [];
          for (const step of steps) {
            clock.advance(step.gapMs);
            const now = clock.now();
            const windowSum = allowed.filter((a) => a.at > now - DAY).reduce((s, a) => s + a.usd, 0);
            const d = await engine.evaluate("postNormalize", swapCtx({ usdValue: step.usd, slippageBps: 10 }));
            const mustDeny = step.usd > 250 || windowSum + step.usd > perDay;
            expect(d.outcome === "deny").toBe(mustDeny);
            if (d.outcome === "allow") {
              allowed.push({ usd: step.usd, at: now });
              await engine.recordSpend({ usd: step.usd, kind: "trade" });
              const total = allowed.filter((a) => a.at > now - DAY).reduce((s, a) => s + a.usd, 0);
              expect(total).toBeLessThanOrEqual(perDay);
            }
          }
        },
      ),
      { numRuns: 60 },
    );
  });

  it("respects the per-tx cap at every stage", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 1000 }), fc.integer({ min: 1, max: 1000 }), fc.constantFrom(...stages), async (cap, usd, stage) => {
        const { engine } = setup({ caps: { perTxUsd: cap, perDayUsd: 1_000_000, perTakeUsd: 1_000_000 }, autonomyThresholdUsd: 1_000_000 });
        const d = await engine.evaluate(stage, swapCtx({ usdValue: usd, slippageBps: 10 }));
        expect(d.outcome === "deny").toBe(usd > cap);
      }),
      { numRuns: 80 },
    );
  });

  it("always denies a banned asset, at every stage and for every actor", async () => {
    const symbols = ["HBAR", "USDC", "SAUCE", "WHBAR"];
    await fc.assert(
      fc.asyncProperty(
        fc.subarray(symbols, { minLength: 1 }),
        fc.constantFrom(...symbols),
        fc.integer({ min: 0, max: 100 }),
        fc.constantFrom("agent" as const, "owner" as const),
        fc.constantFrom<PolicyStage>("preTool", "postNormalize", "postCore"),
        async (banned, asset, usd, actor, stage) => {
          const { engine } = setup({ bannedAssets: banned });
          const d = await engine.evaluate(stage, swapCtx({ usdValue: usd, slippageBps: 10, actor, assets: [asset] }));
          if (banned.includes(asset)) {
            expect(d.outcome).toBe("deny");
            expect(d.reasons.map((r) => r.rule)).toContain("banned_asset");
          } else {
            expect(d.reasons.map((r) => r.rule)).not.toContain("banned_asset");
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("requires approval iff the amount exceeds the threshold (agent) and never for the owner", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 250 }), fc.integer({ min: 0, max: 250 }), async (threshold, usd) => {
        const { engine } = setup({ autonomyThresholdUsd: threshold, caps: { perTxUsd: 250, perDayUsd: 1_000_000, perTakeUsd: 1_000_000 } });
        const agent = await engine.evaluate("postCore", swapCtx({ usdValue: usd, slippageBps: 10 }));
        expect(agent.outcome).toBe(usd > threshold ? "needs_approval" : "allow");
        const owner = await engine.evaluate("postCore", swapCtx({ usdValue: usd, slippageBps: 10, actor: "owner" }));
        expect(owner.outcome).toBe("allow");
      }),
      { numRuns: 100 },
    );
  });
});
