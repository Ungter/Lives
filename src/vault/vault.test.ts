import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeFunctionData, encodeFunctionData, getAddress, parseAbi, toFunctionSelector, zeroAddress, type Address, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { parseEnv } from "../config/env.js";
import { createManualClock } from "../lib/clock.js";
import { KNOWN_ABI } from "../policy/abis.js";
import { createPolicyEngine } from "../policy/index.js";
import { FIXTURE_ROUTER, fakePrices, fixtureCatalog, testProfile, tokenAddress } from "../policy/fixtures.js";
import { createTakeVaultDecoder } from "../services/decoders.js";
import { hederaIdToEvmAddress } from "../lib/rpc.js";
import { v1RouterAbi, v2RouterAbi } from "../venues/saucerswap/abis.js";
import { STADER_MAINNET, staderAbi } from "../venues/stader/abi.js";
import type { TxRequest } from "../shared/schemas.js";
import {
  adapterExitAbi,
  bonzoAdapterAbi,
  saucerSwapV1AdapterAbi,
  saucerSwapV2AdapterAbi,
  staderAdapterAbi,
  takeVaultAbi,
} from "./abis.js";
import { VaultNotConfiguredError, createVaultClient, vaultAddressFor } from "./client.js";
import {
  NATIVE,
  decodeAdapterPrefix,
  encodeAcceptOwnership,
  encodeAdapterExit,
  encodeApproveBorrowDelegation,
  encodeApproveRuleTemplate,
  encodeAssociate,
  encodeBonzoBorrow,
  encodeBonzoDeposit,
  encodeBonzoRepay,
  encodeBonzoWithdraw,
  encodeExecute,
  encodeExit,
  encodeOpenTake,
  encodeRegisterRule,
  encodeRevokeOperator,
  encodeSetAdapter,
  encodeSetFeed,
  encodeSetLimits,
  encodeSetOperator,
  encodeSetPaused,
  encodeStaderClaim,
  encodeStaderStake,
  encodeStaderUnstake,
  encodeTransferOwnership,
  encodeV1Swap,
  encodeV2Swap,
  encodeWithdraw,
  packV1Path,
  pathEnds,
  vaultExitReason,
} from "./encode.js";
import { VaultRouteError, exitRoutesForLegs, parseVaultAdapters, translateToVault, vaultContracts, vaultRoutingFromEnv, type VaultRouting } from "./routing.js";

const TAKE = `0x${"ab".repeat(32)}` as Hex;
const addr = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const VAULT = addr(0xa1);
const V1 = addr(0xc1);
const V2 = addr(0xc2);
const STADER = addr(0xc3);
const BONZO = addr(0xc4);
const ATOKEN = addr(0xd1);
const catalog = fixtureCatalog("testnet");
const usdc = getAddress(tokenAddress(catalog, "USDC"));
const whbar = getAddress(tokenAddress(catalog, "WHBAR"));
const sauce = getAddress(tokenAddress(catalog, "SAUCE"));

const routing: VaultRouting = {
  address: VAULT,
  adapters: { saucerswap_v1: V1, saucerswap_v2: V2, stader: STADER, bonzo: BONZO },
  resolveAToken: async () => ATOKEN,
};

describe("ABI matches the contracts", () => {
  const artifact = (file: string, name: string): { abi: { type: string; name?: string; inputs?: { type: string }[] }[] } | undefined => {
    const path = join(process.cwd(), "contracts", "out", file, `${name}.json`);
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
  };
  const selectors = (abi: ReturnType<typeof parseAbi> | readonly unknown[]): string[] =>
    (abi as { type: string; name?: string; inputs?: { type: string; components?: unknown[] }[] }[])
      .filter((i) => i.type === "function")
      .map((i) => `${i.name}(${(i.inputs ?? []).map(canonical).join(",")})`);
  function canonical(i: { type: string; components?: unknown[] }): string {
    return i.type.startsWith("tuple") ? `(${((i.components ?? []) as { type: string; components?: unknown[] }[]).map(canonical).join(",")})${i.type.slice(5)}` : i.type;
  }

  it.each([
    ["TakeVault.sol", "TakeVault", takeVaultAbi],
    ["SaucerSwapV1Adapter.sol", "SaucerSwapV1Adapter", saucerSwapV1AdapterAbi],
    ["SaucerSwapV2Adapter.sol", "SaucerSwapV2Adapter", saucerSwapV2AdapterAbi],
    ["StaderAdapter.sol", "StaderAdapter", staderAdapterAbi],
    ["BonzoAdapter.sol", "BonzoAdapter", bonzoAdapterAbi],
  ] as const)("%s: every function we call exists with the same signature", (file, name, abi) => {
    const built = artifact(file, name);
    if (!built) return; // contracts/out is not built (npm run contracts:build)
    const onChain = new Set(selectors(built.abi));
    for (const sig of selectors(abi)) expect(onChain.has(sig), `${name} has no ${sig}`).toBe(true);
  });

  it("exit is the IVaultAdapter selector", () => {
    expect(toFunctionSelector("exit(address,uint256,address,uint256,bytes)")).toBe(encodeAdapterExit(usdc, 1n, whbar, 1n, "0x" + "00".repeat(40) as Hex).slice(0, 10));
    expect(adapterExitAbi[0]?.name).toBe("exit");
  });
});

describe("vault encoders", () => {
  const roundTrip = (data: Hex, name: string) => decodeFunctionData({ abi: takeVaultAbi, data }) as { functionName: string; args?: readonly unknown[] } & { name?: string; _?: never } & { functionName: string };

  it("owner calls round-trip", () => {
    const cases: [Hex, string, unknown[]][] = [
      [encodeSetOperator(VAULT), "setOperator", [VAULT]],
      [encodeRevokeOperator(), "revokeOperator", []],
      [encodeSetLimits(usdc, 5n, 10n), "setLimits", [usdc, 5n, 10n]],
      [encodeSetAdapter(V1, true), "setAdapter", [V1, true]],
      [encodeApproveRuleTemplate(TAKE, false), "approveRuleTemplate", [TAKE, false]],
      [encodeSetFeed(usdc, V2, 3600), "setFeed", [usdc, V2, 3600]],
      [encodeSetPaused(true), "setPaused", [true]],
      [encodeWithdraw(usdc, 7n), "withdraw", [usdc, 7n]],
      [encodeApproveBorrowDelegation(ATOKEN, BONZO, 9n), "approveBorrowDelegation", [ATOKEN, BONZO, 9n]],
      [encodeTransferOwnership(V1), "transferOwnership", [V1]],
      [encodeAcceptOwnership(), "acceptOwnership", []],
      [encodeAssociate(sauce), "associate", [sauce]],
      [encodeRegisterRule(TAKE, V2), "registerRule", [TAKE, V2]],
      [encodeExit(TAKE, 3), "exit", [TAKE, 3]],
    ];
    for (const [data, name, args] of cases) {
      const d = roundTrip(data, name);
      expect(d.functionName).toBe(name);
      expect([...(d.args ?? [])]).toEqual(args);
    }
  });

  it("openTake carries the committed routes", () => {
    const exits = [{ adapter: V1, path: packV1Path([whbar, usdc]), maxSlippageBps: 100 }];
    const d = decodeFunctionData({ abi: takeVaultAbi, data: encodeOpenTake(TAKE, exits) });
    expect(d.functionName).toBe("openTake");
    expect(d.args?.[0]).toBe(TAKE);
    expect(d.args?.[1]).toEqual(exits);
  });

  it("execute wraps adapter data", () => {
    const data = encodeV1Swap({ tokenIn: whbar, amountIn: 5n, tokenOut: usdc, minOut: 1n, path: packV1Path([whbar, usdc]), deadline: 9n });
    const d = decodeFunctionData({ abi: takeVaultAbi, data: encodeExecute(TAKE, V1, data) });
    expect(d.args).toEqual([TAKE, V1, data]);
  });

  it("exit reasons", () => {
    expect([vaultExitReason("manual"), vaultExitReason("agent"), vaultExitReason("owner"), vaultExitReason("rule")]).toEqual([0, 1, 2, 3]);
  });

  it("rejects a malformed address instead of encoding it", () => {
    expect(() => encodeSetOperator("0x1234")).toThrow();
  });
});

describe("adapter encoders", () => {
  it("every adapter call starts with (tokenIn, amountIn, tokenOut)", () => {
    const path = packV1Path([whbar, usdc]);
    const hbarx = getAddress(hederaIdToEvmAddress(STADER_MAINNET.hbarxTokenId));
    const calls: [Hex, Address, bigint, Address][] = [
      [encodeV1Swap({ tokenIn: whbar, amountIn: 5n, tokenOut: usdc, minOut: 1n, path, deadline: 1n }), whbar, 5n, usdc],
      [encodeV1Swap({ tokenIn: NATIVE, amountIn: 6n, tokenOut: usdc, minOut: 1n, path, deadline: 1n }), NATIVE, 6n, usdc],
      [encodeV2Swap({ tokenIn: whbar, amountIn: 7n, tokenOut: usdc, minOut: 1n, path, deadline: 1n }), whbar, 7n, usdc],
      [encodeStaderStake(hbarx, 8n, 1n), NATIVE, 8n, hbarx],
      [encodeStaderUnstake(hbarx, 9n), hbarx, 9n, hbarx],
      [encodeStaderClaim(3n), NATIVE, 0n, NATIVE],
      [encodeBonzoDeposit(usdc, 10n, ATOKEN), usdc, 10n, ATOKEN],
      [encodeBonzoWithdraw(ATOKEN, 11n, usdc, 11n), ATOKEN, 11n, usdc],
      [encodeBonzoRepay(usdc, 12n), usdc, 12n, usdc],
      [encodeBonzoBorrow(usdc, 13n), NATIVE, 0n, usdc],
    ];
    for (const [data, tokenIn, amountIn, tokenOut] of calls) {
      expect(decodeAdapterPrefix(data)).toMatchObject({ tokenIn, amountIn, tokenOut });
    }
  });

  it("decodeAdapterPrefix refuses short or dirty data", () => {
    expect(decodeAdapterPrefix("0x12345678")).toBeUndefined();
    const dirty = `0x12345678${"ff".repeat(32)}${"00".repeat(64)}` as Hex;
    expect(decodeAdapterPrefix(dirty)).toBeUndefined();
  });

  it("pathEnds reads the first and last token of V1 and V2 paths", () => {
    expect(pathEnds(packV1Path([whbar, sauce, usdc]))).toEqual({ tokenIn: whbar, tokenOut: usdc });
    const v2 = `0x${whbar.slice(2)}0005dc${usdc.slice(2)}` as Hex;
    expect(pathEnds(v2)).toEqual({ tokenIn: whbar, tokenOut: usdc });
    expect(() => pathEnds("0x1234")).toThrow(RangeError);
    expect(() => packV1Path([whbar])).toThrow(RangeError);
  });
});

describe("routing config", () => {
  it("parses venue=address lists with Hedera IDs", () => {
    expect(parseVaultAdapters("saucerswap_v1=0.0.19264, stader=0x0000000000000000000000000000000000004b40")).toEqual({
      saucerswap_v1: getAddress(hederaIdToEvmAddress("0.0.19264")),
      stader: getAddress("0x0000000000000000000000000000000000004b40"),
    });
    expect(parseVaultAdapters(undefined)).toEqual({});
    expect(() => parseVaultAdapters("nonsense")).toThrow(VaultRouteError);
    expect(() => parseVaultAdapters("elsewhere=0.0.5")).toThrow();
  });

  it("no TAKE_VAULT_<NETWORK> means no routing", () => {
    expect(vaultRoutingFromEnv(parseEnv({}), "testnet")).toBeUndefined();
    expect(vaultAddressFor(parseEnv({}), "testnet")).toBeUndefined();
  });

  it("builds routing from the env", () => {
    const env = parseEnv({ TAKE_VAULT_TESTNET: "0.0.7000", TAKE_VAULT_ADAPTERS_TESTNET: `saucerswap_v1=${V1}` });
    const r = vaultRoutingFromEnv(env, "testnet");
    expect(r?.address).toBe(getAddress(hederaIdToEvmAddress("0.0.7000")));
    expect(r?.accountId).toBe("0.0.7000");
    expect(r?.adapters).toEqual({ saucerswap_v1: V1 });
    expect(vaultContracts(r!)).toEqual([r!.address, V1]);
    expect(vaultRoutingFromEnv(env, "mainnet")).toBeUndefined();
  });
});

const tx = (target: Address, calldata: Hex, value = "0"): TxRequest => ({ target, calldata, value });
const executed = (t: TxRequest) => {
  expect(t.target).toBe(VAULT);
  expect(t.value).toBe("0");
  const d = decodeFunctionData({ abi: takeVaultAbi, data: t.calldata as Hex });
  expect(d.functionName).toBe("execute");
  const [takeId, adapter, data] = d.args as [Hex, Address, Hex];
  expect(takeId).toBe(TAKE);
  return { adapter, data, prefix: decodeAdapterPrefix(data)! };
};

describe("translateToVault", () => {
  const input = (venue: Parameters<typeof translateToVault>[0]["venue"], t: TxRequest, quote?: Parameters<typeof translateToVault>[0]["quote"]) => ({
    routing,
    venue,
    takeId: TAKE,
    tx: t,
    quote,
  });

  it("V1 token swap", async () => {
    const data = encodeFunctionData({ abi: v1RouterAbi, functionName: "swapExactTokensForTokens", args: [5n, 4n, [whbar, usdc], VAULT, 99n] });
    const out = executed(await translateToVault(input("saucerswap_v1", tx(FIXTURE_ROUTER as Address, data))));
    expect(out.adapter).toBe(V1);
    expect(out.prefix).toMatchObject({ tokenIn: whbar, amountIn: 5n, tokenOut: usdc });
    const inner = decodeFunctionData({ abi: saucerSwapV1AdapterAbi, data: out.data });
    expect(inner.args).toEqual([whbar, 5n, usdc, 4n, packV1Path([whbar, usdc]), 99n]);
  });

  it("V1 native in and native out", async () => {
    const eth = encodeFunctionData({ abi: v1RouterAbi, functionName: "swapExactETHForTokens", args: [3n, [whbar, usdc], VAULT, 50n] });
    const native = executed(await translateToVault(input("saucerswap_v1", tx(FIXTURE_ROUTER as Address, eth, "700"))));
    expect(native.prefix).toMatchObject({ tokenIn: NATIVE, amountIn: 700n, tokenOut: usdc });
    const toEth = encodeFunctionData({ abi: v1RouterAbi, functionName: "swapExactTokensForETH", args: [8n, 3n, [usdc, whbar], VAULT, 50n] });
    const back = executed(await translateToVault(input("saucerswap_v1", tx(FIXTURE_ROUTER as Address, toEth))));
    expect(back.prefix).toMatchObject({ tokenIn: usdc, amountIn: 8n, tokenOut: NATIVE });
  });

  it("V1 fee-on-transfer swaps are refused", async () => {
    const data = encodeFunctionData({ abi: v1RouterAbi, functionName: "swapExactTokensForTokensSupportingFeeOnTransferTokens", args: [5n, 4n, [whbar, usdc], VAULT, 99n] });
    await expect(translateToVault(input("saucerswap_v1", tx(FIXTURE_ROUTER as Address, data)))).rejects.toThrow(VaultRouteError);
  });

  it("V2 exactInput; multicall (native legs) is refused", async () => {
    const path = `0x${whbar.slice(2)}0005dc${usdc.slice(2)}`.toLowerCase() as Hex;
    const data = encodeFunctionData({ abi: v2RouterAbi, functionName: "exactInput", args: [{ path, recipient: VAULT, deadline: 77n, amountIn: 20n, amountOutMinimum: 15n }] });
    const out = executed(await translateToVault(input("saucerswap_v2", tx(addr(0xee), data))));
    expect(out.adapter).toBe(V2);
    expect(decodeFunctionData({ abi: saucerSwapV2AdapterAbi, data: out.data }).args).toEqual([whbar, 20n, usdc, 15n, path, 77n]);
    const multi = encodeFunctionData({ abi: v2RouterAbi, functionName: "multicall", args: [[data]] });
    await expect(translateToVault(input("saucerswap_v2", tx(addr(0xee), multi)))).rejects.toThrow(/no vault adapter call/);
  });

  it("Stader stake needs the quote's minAmountOut; unstake and claim map directly", async () => {
    const hbarx = getAddress(hederaIdToEvmAddress(STADER_MAINNET.hbarxTokenId));
    const stake = encodeFunctionData({ abi: staderAbi, functionName: "stake" });
    await expect(translateToVault(input("stader", tx(STADER, stake, "1000")))).rejects.toThrow(/quote/);
    const quote = { venue: "stader" as const, action: "stake", assetIn: "HBAR", assetOut: "HBARX", amountIn: "1000", amountOut: "900", minAmountOut: "880", priceImpactBps: 0, route: ["HBAR", "HBARX"] };
    const out = executed(await translateToVault(input("stader", tx(STADER, stake, "1000"), quote)));
    expect(decodeFunctionData({ abi: staderAdapterAbi, data: out.data }).args).toEqual([NATIVE, 1000n, hbarx, 880n]);
    const un = executed(await translateToVault(input("stader", tx(STADER, encodeFunctionData({ abi: staderAbi, functionName: "unStake", args: [5n] })))));
    expect(un.prefix).toMatchObject({ tokenIn: hbarx, amountIn: 5n, tokenOut: hbarx });
    const claim = executed(await translateToVault(input("stader", tx(STADER, encodeFunctionData({ abi: staderAbi, functionName: "withdraw", args: [2n] })))));
    expect(decodeFunctionData({ abi: staderAdapterAbi, data: claim.data }).args).toEqual([NATIVE, 0n, NATIVE, 2n]);
  });

  it("Bonzo deposit, withdraw, borrow and repay", async () => {
    const pool = (functionName: string, args: unknown[]) => tx(addr(0xb0), encodeFunctionData({ abi: KNOWN_ABI, functionName, args } as never));
    const dep = executed(await translateToVault(input("bonzo", pool("deposit", [usdc, 100n, VAULT, 0]))));
    expect(dep.prefix).toMatchObject({ tokenIn: usdc, amountIn: 100n, tokenOut: ATOKEN });
    const wd = executed(await translateToVault(input("bonzo", pool("withdraw", [usdc, 40n, VAULT]))));
    expect(decodeFunctionData({ abi: bonzoAdapterAbi, data: wd.data }).args).toEqual([ATOKEN, 40n, usdc, 40n]);
    const bo = executed(await translateToVault(input("bonzo", pool("borrow", [usdc, 30n, 2n, 0, VAULT]))));
    expect(bo.prefix).toMatchObject({ tokenIn: NATIVE, amountIn: 0n, tokenOut: usdc });
    const rp = executed(await translateToVault(input("bonzo", pool("repay", [usdc, 30n, 2n, VAULT]))));
    expect(rp.prefix).toMatchObject({ tokenIn: usdc, amountIn: 30n, tokenOut: usdc });
    await expect(translateToVault(input("bonzo", pool("withdraw", [usdc, 2n ** 256n - 1n, VAULT])))).rejects.toThrow(/explicit amount/);
    await expect(
      translateToVault({ ...input("bonzo", pool("deposit", [usdc, 1n, VAULT, 0])), routing: { address: VAULT, adapters: { bonzo: BONZO } } }),
    ).rejects.toThrow(/aToken resolver/);
  });

  it("a venue without a vault adapter is refused", async () => {
    await expect(translateToVault({ ...input("sodax", tx(addr(1), "0x")), routing: { address: VAULT, adapters: {} } })).rejects.toThrow(/no vault adapter/);
    await expect(translateToVault(input("hliquity", tx(addr(1), "0x")))).rejects.toThrow(/no vault adapter/);
  });
});

describe("exitRoutesForLegs", () => {
  const leg = (venue: "saucerswap_v1" | "stader" | "sodax", path?: Hex) => ({ exitRoute: { venue, assets: ["X", "USDC"], maxSlippageBps: 80, ...(path ? { path } : {}) } });
  it("commits routes with a path and a vault adapter, once each", () => {
    const path = packV1Path([whbar, usdc]);
    const routes = exitRoutesForLegs(routing, [leg("saucerswap_v1", path), leg("saucerswap_v1", path), leg("stader", path), leg("sodax", path), leg("saucerswap_v1")]);
    expect(routes).toEqual([{ adapter: V1, path, maxSlippageBps: 80 }]);
  });
  it("refuses more routes than the vault accepts", () => {
    const legs = Array.from({ length: 9 }, (_, i) => leg("saucerswap_v1", packV1Path([addr(100 + i), usdc])));
    expect(() => exitRoutesForLegs(routing, legs)).toThrow(/exceed/);
  });
});

describe("client reads", () => {
  const fake = (answers: Record<string, unknown>) =>
    ({ readContract: async ({ functionName }: { functionName: string }) => answers[functionName] }) as never;
  const env = parseEnv({ TAKE_VAULT_TESTNET: VAULT });

  it("needs a configured vault", () => {
    expect(() => createVaultClient({ env: parseEnv({}), network: "testnet", rpc: fake({}) })).toThrow(VaultNotConfiguredError);
  });

  it("maps the contract's views", async () => {
    const client = createVaultClient({
      env,
      network: "testnet",
      rpc: fake({
        owner: addr(1),
        pendingOwner: zeroAddress,
        operator: addr(2),
        paused: true,
        limitsOf: [5n, 9n],
        spentToday: 3n,
        adapterAllowed: true,
        ruleTemplateApproved: false,
        feedOf: [addr(7), 3600, 8, 6],
        takeInfo: [1, zeroAddress, 1_800_000_000n, 6_000n * 10n ** 18n, true, 1, 1n],
        routeOf: [V1, packV1Path([whbar, usdc]), 100],
        held: 12n,
        navValue: [5n, false],
        previewMinOut: 99n,
      }),
    });
    expect(client.address).toBe(VAULT);
    expect(await client.owner()).toBe(addr(1));
    expect(await client.pendingOwner()).toBeUndefined();
    expect(await client.operator()).toBe(addr(2));
    expect(await client.paused()).toBe(true);
    expect(await client.limits(usdc)).toEqual({ perTx: 5n, perDay: 9n });
    expect(await client.spentToday(usdc)).toBe(3n);
    expect(await client.adapterAllowed(V1)).toBe(true);
    expect(await client.ruleTemplateApproved(TAKE)).toBe(false);
    expect(await client.feed(usdc)).toEqual({ source: addr(7), maxStaleness: 3600, feedDecimals: 8, tokenDecimals: 6 });
    expect(await client.take(TAKE)).toEqual({ state: "open", openedAt: 1_800_000_000, entryValue: 6_000n * 10n ** 18n, entryComplete: true, doneMask: 1, routes: 1 });
    expect(await client.routes(TAKE)).toEqual([{ adapter: V1, path: packV1Path([whbar, usdc]), maxSlippageBps: 100 }]);
    expect(await client.held(TAKE, usdc)).toBe(12n);
    expect(await client.nav()).toEqual({ value: 5n, complete: false });
    expect(await client.previewMinOut(whbar, usdc, 1n, 100)).toBe(99n);
  });

  it("reports an unset feed and a revoked operator as undefined", async () => {
    const client = createVaultClient({ env, network: "testnet", rpc: fake({ feedOf: [zeroAddress, 0, 0, 0], operator: zeroAddress }) });
    expect(await client.feed(usdc)).toBeUndefined();
    expect(await client.operator()).toBeUndefined();
  });
});

describe("policy decoder", () => {
  const WH = "0.0.15058"; // fixture WHBAR
  const decoder = createTakeVaultDecoder(VAULT, whbar);
  const swap = (tokenIn: Address, amountIn: bigint, tokenOut: Address) =>
    encodeExecute(TAKE, V1, encodeV1Swap({ tokenIn, amountIn, tokenOut, minOut: 5n, path: packV1Path([tokenIn === NATIVE ? whbar : tokenIn, tokenOut]), deadline: 9n }));

  it("decodes an execute swap: spend, tokens, minOut, the adapter as a contract, no recipient", () => {
    const call = decoder(VAULT, swap(usdc, 5_000_000n, sauce));
    expect(call?.functionName).toBe("execute");
    expect(call?.contracts).toEqual([V1.toLowerCase()]);
    expect(call?.amountsIn).toEqual([{ token: usdc.toLowerCase(), amount: 5_000_000n }]);
    expect(call?.tokens).toEqual(expect.arrayContaining([usdc.toLowerCase(), sauce.toLowerCase()]));
    expect(call?.minOut).toBe(5n);
    expect(call?.recipients).toEqual([]);
    expect(call?.riskReducing).toBe(false);
    expect(WH).toBeTruthy();
  });

  it("prices native HBAR spent from the vault as WHBAR", () => {
    const call = decoder(VAULT, swap(NATIVE, 700n, usdc));
    expect(call?.amountsIn).toEqual([{ token: whbar.toLowerCase(), amount: 700n }]);
    const noNative = createTakeVaultDecoder(VAULT)(VAULT, swap(NATIVE, 700n, usdc));
    expect(noNative).toBeUndefined();
  });

  it("marks repay, withdraw, unstake and claim as risk reducing, and names the asset instead of the aToken", () => {
    const withdraw = decoder(VAULT, encodeExecute(TAKE, BONZO, encodeBonzoWithdraw(ATOKEN, 10n, usdc, 10n)));
    expect(withdraw?.riskReducing).toBe(true);
    expect(withdraw?.tokens).toEqual([usdc.toLowerCase()]);
    expect(withdraw?.amountsIn).toEqual([]);
    const deposit = decoder(VAULT, encodeExecute(TAKE, BONZO, encodeBonzoDeposit(usdc, 10n, ATOKEN)));
    expect(deposit?.riskReducing).toBe(false);
    expect(deposit?.tokens).toEqual([usdc.toLowerCase()]);
    expect(deposit?.amountsIn).toEqual([{ token: usdc.toLowerCase(), amount: 10n }]);
    const repay = decoder(VAULT, encodeExecute(TAKE, BONZO, encodeBonzoRepay(usdc, 4n)));
    expect(repay?.riskReducing).toBe(true);
  });

  it("decodes openTake (adapters and route tokens), exit and registerRule; admin calls stay undecoded", () => {
    const open = decoder(VAULT, encodeOpenTake(TAKE, [{ adapter: V1, path: packV1Path([whbar, usdc]), maxSlippageBps: 100 }]));
    expect(open?.contracts).toEqual([V1.toLowerCase()]);
    expect(open?.tokens).toEqual([whbar.toLowerCase(), usdc.toLowerCase()]);
    expect(open?.amountsIn).toEqual([]);
    expect(decoder(VAULT, encodeExit(TAKE, 1))?.riskReducing).toBe(true);
    // a rule module is authorized by the owner's code-hash approval on the vault, not by the contract allowlist (clones are new addresses)
    expect(decoder(VAULT, encodeRegisterRule(TAKE, V2))).toMatchObject({ functionName: "registerRule", contracts: [], riskReducing: false });
    for (const admin of [encodeWithdraw(usdc, 1n), encodeSetLimits(usdc, 1n, 2n), encodeSetAdapter(V1, true), encodeSetOperator(V1), encodeSetPaused(true)]) {
      expect(decoder(VAULT, admin)).toBeUndefined();
    }
  });

  it("ignores other targets and unknown adapter calls", () => {
    expect(decoder(addr(0x99), encodeExit(TAKE, 1))).toBeUndefined();
    expect(decoder(VAULT, encodeExecute(TAKE, V1, "0x12345678" + "00".repeat(96) as Hex))).toBeUndefined();
  });

  describe("through the policy engine", () => {
    const clock = createManualClock(1_800_000_000_000);
    const engineFor = (extra: Record<string, unknown> = {}, adapters: string[] = [V1]) =>
      createPolicyEngine({
        network: "testnet",
        profile: testProfile(extra),
        prices: fakePrices(clock),
        catalog,
        clock,
        allowedContracts: [VAULT, ...adapters],
        decoders: [decoder],
      });
    const ctx = (calldata: Hex, over: Record<string, unknown> = {}) => ({
      network: "testnet" as const,
      phase: "execute" as const,
      venue: "saucerswap_v1" as const,
      action: "swap",
      actor: "agent" as const,
      tx: { target: VAULT, calldata, value: "0" },
      ...over,
    });

    it("prices the spend: under the cap passes, over the cap is denied, the cap cannot be dodged by wrapping", async () => {
      const engine = engineFor();
      expect((await engine.evaluate("postCore", ctx(swap(usdc, 5_000_000n, sauce)))).outcome).toBe("allow");
      const big = await engine.evaluate("postCore", ctx(swap(usdc, 300_000_000n, sauce), { usdValue: 1 }));
      expect(big.reasons.map((r) => r.rule)).toContain("per_tx_cap");
    });

    it("denies an adapter that is not on the contract allowlist", async () => {
      const engine = engineFor({}, []);
      const d = await engine.evaluate("postCore", ctx(swap(usdc, 5_000_000n, sauce)));
      expect(d.reasons.map((r) => r.rule)).toContain("contract_not_allowed");
    });

    it("denies a token outside the catalog", async () => {
      const meme = addr(0xf00d);
      const d = await engineFor().evaluate("postCore", ctx(swap(usdc, 5_000_000n, meme)));
      expect(d.reasons.map((r) => r.rule)).toContain("token_not_allowed");
    });

    it("lets exit through as risk reducing, and asks approval for an owner-only call", async () => {
      const engine = engineFor();
      expect((await engine.evaluate("postCore", ctx(encodeExit(TAKE, 1), { venue: "vault", action: "exit", phase: "monitor", params: { exit: true } }))).outcome).toBe("allow");
      const d = await engine.evaluate("postCore", ctx(encodeWithdraw(usdc, 1n), { venue: "vault", action: "withdraw" }));
      expect(d.outcome).toBe("needs_approval");
    });
  });
});

// A reminder that the V1 router ABI used by the translation still carries the variants the vault adapter does not serve.
describe("venue ABI sanity", () => {
  it("v1RouterAbi still has the supported variants", () => {
    const names = (v1RouterAbi as readonly { name?: string }[]).map((i) => i.name);
    expect(names).toEqual(expect.arrayContaining(["swapExactTokensForTokens", "swapExactETHForTokens", "swapExactTokensForETH"]));
  });
});
