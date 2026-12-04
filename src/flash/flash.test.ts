import { decodeFunctionData, getAddress, type Address } from "viem";
import { describe, expect, it, vi } from "vitest";
import { parseEnv } from "../config/env.js";
import type { SendResult, TxSender } from "../executor/types.js";
import type { MirrorClient } from "../lib/mirror.js";
import type { HederaPublicClient } from "../lib/rpc.js";
import type { HcsPublisher, PolicyEngine } from "../shared/ports.js";
import type { FlashPlan, PolicyStage } from "../shared/schemas.js";
import { flashExecutorAbi } from "./abis.js";
import type { FlashDeps } from "./deps.js";
import { executeFlash } from "./execute.js";
import { readBonzoMarket, readBonzoState } from "./bonzo.js";
import { WAD } from "./math.js";
import { FlashPlanError, planFlash } from "./plan.js";

const USDC = getAddress("0x0000000000000000000000000000000000001549");
const WHBAR = getAddress("0x0000000000000000000000000000000000003ad2");
const A_USDC = getAddress("0x00000000000000000000000000000000000000a1");
const A_WHBAR = getAddress("0x00000000000000000000000000000000000000a2");
const D_USDC = getAddress("0x00000000000000000000000000000000000000d1");
const D_WHBAR = getAddress("0x00000000000000000000000000000000000000d2");
const OPERATOR = getAddress("0x00000000000000000000000000000000000000b0");
const BORROWER = getAddress("0x00000000000000000000000000000000000000b1");
const EXECUTOR = getAddress("0x00000000000000000000000000000000000000e0");
const ORACLE = getAddress("0x00000000000000000000000000000000000000f0");

// Oracle base = USD with 8 decimals: USDC $1, WHBAR $0.05. 1 USDC (6 dp) = 20 WHBAR (8 dp), i.e. out = in * 2000.
const PRICE: Record<string, bigint> = { [USDC]: 100_000_000n, [WHBAR]: 5_000_000n };
const config = (lt: bigint, bonus: bigint, decimals: bigint) => 7_500n | (lt << 16n) | (bonus << 32n) | (decimals << 48n) | (1n << 56n) | (1n << 58n);
const RESERVES = {
  [USDC]: { configuration: config(8_500n, 10_500n, 6n), aTokenAddress: A_USDC, variableDebtTokenAddress: D_USDC },
  [WHBAR]: { configuration: config(8_000n, 10_500n, 8n), aTokenAddress: A_WHBAR, variableDebtTokenAddress: D_WHBAR },
};

interface Scenario {
  accounts: Record<string, [bigint, bigint, bigint, bigint, bigint, bigint]>;
  balances: Record<string, bigint>;
  premium?: bigint;
  paused?: boolean;
  noPrices?: boolean;
  /** Overrides the WHBAR -> USDC rate divisor (default 2000). */
  rateDown?: bigint;
}

function fakeRpc(s: Scenario): HederaPublicClient {
  const readContract = vi.fn(async (call: { address: string; functionName: string; args?: readonly unknown[] }) => {
    const args = call.args ?? [];
    switch (call.functionName) {
      case "getAllReservesTokens":
        return [
          { symbol: "USDC", tokenAddress: USDC },
          { symbol: "WHBAR", tokenAddress: WHBAR },
        ];
      case "FLASHLOAN_PREMIUM_TOTAL":
        return s.premium ?? 9n;
      case "paused":
        return s.paused ?? false;
      case "getReserveData": {
        const r = RESERVES[args[0] as keyof typeof RESERVES];
        return { ...r, id: 0, stableDebtTokenAddress: OPERATOR, interestRateStrategyAddress: OPERATOR };
      }
      case "getUserAccountData": {
        const data = s.accounts[args[0] as string];
        if (!data) throw new Error(`no account ${String(args[0])}`);
        return data;
      }
      case "getPriceOracle":
        if (s.noPrices) throw new Error("no oracle");
        return ORACLE;
      case "getAssetPrice":
        return PRICE[args[0] as string] ?? 0n;
      case "balanceOf":
        return s.balances[call.address] ?? 0n;
      case "getAmountsOut": {
        const [amountIn, path] = args as [bigint, Address[]];
        const out = path[0] === USDC ? amountIn * 2000n : amountIn / (s.rateDown ?? 2000n);
        return [amountIn, out];
      }
      case "getAmountsIn": {
        const [amountOut, path] = args as [bigint, Address[]];
        const rate = s.rateDown ?? 2000n;
        const needed = path[0] === USDC ? (amountOut + 1999n) / 2000n : amountOut * rate + 1n;
        return [needed, amountOut];
      }
      default:
        throw new Error(`unexpected read ${call.functionName}`);
    }
  });
  return { readContract } as unknown as HederaPublicClient;
}

function fakeMirror(simOk = true): MirrorClient {
  return {
    baseUrl: "https://mirror.test",
    getAccount: vi.fn(async (id: string) => ({ account: id, evm_address: OPERATOR, balance: { balance: 1 } })),
    callContract: vi.fn(async () => (simOk ? { ok: true as const, result: "0x30d40", gasEstimate: 200_000n } : { ok: false as const, error: "CONTRACT_REVERT_EXECUTED", detail: "HealthFactorTooLow" })),
  } as unknown as MirrorClient;
}

function deps(s: Scenario, extra: Partial<FlashDeps> = {}, env: Record<string, string> = {}): FlashDeps {
  return {
    env: parseEnv({ HEDERA_TESTNET_OPERATOR_ID: "0.0.11706336", ...env }),
    mirror: fakeMirror(),
    rpc: fakeRpc(s),
    executorAddress: EXECUTOR,
    ...extra,
  };
}

const healthy: Scenario["accounts"] = { [OPERATOR]: [100n * 10n ** 8n, 0n, 0n, 8_000n, 7_500n, 2n ** 256n - 1n] };

describe("readBonzo*", () => {
  it("reads the reserve list, premium and pause flag", async () => {
    const market = await readBonzoMarket(deps({ accounts: healthy, balances: {} }));
    expect(market.premiumBps).toBe(9n);
    expect(market.paused).toBe(false);
    expect(market.reserves.map((r) => r.symbol)).toEqual(["USDC", "WHBAR"]);
    expect(market.reserves[0]).toMatchObject({ decimals: 6, liquidationThresholdBps: 8_500, liquidationBonusBps: 10_500, aToken: A_USDC });
  });

  it("maps the no-debt health factor to null and resolves Hedera IDs through the mirror alias", async () => {
    const d = deps({ accounts: healthy, balances: {} });
    const state = await readBonzoState(d, "0.0.11706336");
    expect(state).toMatchObject({ account: OPERATOR, healthFactor: null, liquidationThreshold: 0.8, ltv: 0.75, totalDebtBase: "0" });
  });
});

describe("planFlash", () => {
  const base: Scenario = { accounts: healthy, balances: {} };

  it("plans a leverage loop with minOut below the quote and a projected health factor", async () => {
    const d = deps(base);
    const plan = await planFlash(d, { strategy: "leverageLoop", assets: ["USDC", "WHBAR"], amount: "100000000", slippageBps: 100, targetHealthFactor: 1.2, maxLeverage: 3 });
    const decoded = decodeFunctionData({ abi: flashExecutorAbi, data: plan.tx.calldata as `0x${string}` });
    expect(decoded.functionName).toBe("leverageLoop");
    const p = (decoded.args as unknown as [Record<string, any>])[0]!;
    const quote = 100_000_000n * 2000n;
    expect(p.route.minOut).toBe((quote * 9_900n) / 10_000n);
    expect(p.route.minOut).toBeLessThanOrEqual(quote);
    expect(p.amount).toBe(100_000_000n);
    expect(p.maxLeverageBps).toBe(30_000n);
    expect(p.minHealthFactor).toBeGreaterThanOrEqual(12n * 10n ** 17n);
    expect(plan.tx.target).toBe(EXECUTOR);
    expect(plan.premium).toBe("90000");
    expect(plan.premiumBps).toBe(9);
    expect(plan.minOut).toBe(p.route.minOut.toString());
    expect(plan.hfBefore).toBeNull();
    // collateral 100 + 100 (swap) = 200 at 80%, debt 100 + 100.09 premium-inclusive
    expect(plan.hfAfterExpected).toBeGreaterThan(1.2);
    expect(plan.simulationOk).toBe(true);
    expect(d.mirror.callContract).toHaveBeenCalledWith(expect.objectContaining({ to: EXECUTOR, estimate: true, from: OPERATOR }));
  });

  it("refuses a leverage loop whose projected health factor is below the target", async () => {
    await expect(
      planFlash(deps(base), { strategy: "leverageLoop", assets: ["USDC", "WHBAR"], amount: "2000000000", slippageBps: 100, targetHealthFactor: 1.5 }),
    ).rejects.toThrow(/below the target/);
  });

  it("plans a collateral swap that withdraws enough old collateral to repay loan + premium", async () => {
    const s: Scenario = {
      accounts: { [OPERATOR]: [100n * 10n ** 8n, 20n * 10n ** 8n, 0n, 8_000n, 7_500n, 4n * WAD] },
      balances: { [A_WHBAR]: 10_000n * 10n ** 8n },
    };
    const plan = await planFlash(deps(s), { strategy: "collateralSwap", assets: ["WHBAR", "USDC"], amount: "50000000", slippageBps: 100 });
    const decoded = decodeFunctionData({ abi: flashExecutorAbi, data: plan.tx.calldata as `0x${string}` });
    expect(decoded.functionName).toBe("collateralSwap");
    const p = (decoded.args as unknown as [Record<string, any>])[0]!;
    const owed = 50_000_000n + 45_000n;
    expect(p.oldAmount).toBeGreaterThan(owed * 2000n); // WHBAR needed at 1 USDC = 2000 units, plus slippage
    expect(p.route.minOut).toBeGreaterThanOrEqual(owed);
    expect(plan.hfAfterExpected).not.toBeNull();
  });

  it("plans a deleverage that repays the debt and sizes the collateral to cover the flash repayment", async () => {
    const s: Scenario = {
      accounts: { [OPERATOR]: [100n * 10n ** 8n, 40n * 10n ** 8n, 0n, 8_000n, 7_500n, 2n * WAD] },
      balances: { [D_USDC]: 40_000_000n, [A_WHBAR]: 100_000_000_000n },
    };
    const plan = await planFlash(deps(s), { strategy: "deleverage", assets: ["USDC", "WHBAR"], amount: "20000000", slippageBps: 50, targetHealthFactor: 1.2 });
    const p = (decodeFunctionData({ abi: flashExecutorAbi, data: plan.tx.calldata as `0x${string}` }).args as unknown as [Record<string, any>])[0]!;
    expect(p.amount).toBe(20_000_000n);
    expect(p.route.minOut).toBeGreaterThanOrEqual(20_000_000n + 18_000n);
    expect(plan.hfAfterExpected).toBeGreaterThan(1.2);
  });

  it("rejects a deleverage with no debt", async () => {
    await expect(planFlash(deps(base), { strategy: "deleverage", assets: ["USDC", "WHBAR"], amount: "1000", slippageBps: 100 })).rejects.toThrow(/no variable USDC debt/);
  });

  describe("liquidation", () => {
    const underwater: Scenario = {
      accounts: { ...healthy, [BORROWER]: [100n * 10n ** 8n, 95n * 10n ** 8n, 0n, 8_000n, 7_500n, (9n * WAD) / 10n] },
      balances: { [D_USDC]: 1_000_000_000n },
    };
    const request = { strategy: "liquidation" as const, assets: ["USDC", "WHBAR"], amount: "900000000", slippageBps: 100, borrower: BORROWER };

    it("caps the cover at the close factor and computes the expected profit from the router quote", async () => {
      const plan = await planFlash(deps(underwater), { ...request, minProfit: "1000000" });
      const p = (decodeFunctionData({ abi: flashExecutorAbi, data: plan.tx.calldata as `0x${string}` }).args as unknown as [Record<string, any>])[0]!;
      expect(p.debtToCover).toBe(500_000_000n);
      expect(p.user).toBe(BORROWER);
      // seized = 10,500 WHBAR -> 525 USDC; owed = 500.45 USDC
      expect(plan.expectedProfit).toBe("24550000");
      expect(p.minProfit).toBe(1_000_000n);
      expect(p.route.minOut).toBe((525_000_000n * 9_900n) / 10_000n);
      expect(plan.premium).toBe("450000");
    });

    it("rejects a healthy borrower", async () => {
      const s: Scenario = { ...underwater, accounts: { ...underwater.accounts, [BORROWER]: [100n * 10n ** 8n, 10n * 10n ** 8n, 0n, 8_000n, 7_500n, 8n * WAD] } };
      await expect(planFlash(deps(s), request)).rejects.toThrow(/healthy/);
    });

    it("rejects an unprofitable liquidation (price impact eats the bonus)", async () => {
      // the pool pays 10% less than the oracle: 525 USDC becomes ~477 USDC
      await expect(planFlash(deps({ ...underwater, rateDown: 2200n }), { ...request, minProfit: "1" })).rejects.toBeInstanceOf(FlashPlanError);
    });

    it("needs a borrower and oracle prices", async () => {
      await expect(planFlash(deps(underwater), { ...request, borrower: undefined })).rejects.toThrow(/borrower/);
      await expect(planFlash(deps({ ...underwater, noPrices: true }), request)).rejects.toThrow(/oracle prices unavailable/);
    });
  });

  it("refuses without an executor, on a paused pool, on mainnet and with one asset", async () => {
    await expect(planFlash(deps(base, { executorAddress: undefined }), { strategy: "leverageLoop", assets: ["USDC", "WHBAR"], amount: "1", slippageBps: 100 })).rejects.toThrow(/executor/);
    await expect(planFlash(deps({ ...base, paused: true }), { strategy: "leverageLoop", assets: ["USDC", "WHBAR"], amount: "1", slippageBps: 100 })).rejects.toThrow(/paused/);
    await expect(planFlash(deps(base, {}, { NETWORK: "mainnet" }), { strategy: "leverageLoop", assets: ["USDC", "WHBAR"], amount: "1", slippageBps: 100 })).rejects.toThrow(/testnet/);
    await expect(planFlash(deps(base), { strategy: "leverageLoop", assets: ["USDC"], amount: "1", slippageBps: 100 })).rejects.toThrow(/two assets/);
    await expect(planFlash(deps(base), { strategy: "leverageLoop", assets: ["USDC", "NOPE"], amount: "1", slippageBps: 100 })).rejects.toThrow(/not found/);
  });

  it("maps HBAR to the WHBAR reserve and flags a failing simulation", async () => {
    const d = deps(base, { mirror: fakeMirror(false) });
    const plan = await planFlash(d, { strategy: "leverageLoop", assets: ["USDC", "HBAR"], amount: "100000000", slippageBps: 100 });
    expect(plan.simulationOk).toBe(false);
  });
});

describe("executeFlash", () => {
  const base: Scenario = { accounts: healthy, balances: {} };
  const request = { strategy: "leverageLoop" as const, assets: ["USDC", "WHBAR"], amount: "100000000", slippageBps: 100 };
  const plan = (): Promise<FlashPlan> => planFlash(deps(base), request);
  const allow: PolicyEngine = {
    evaluate: vi.fn(async (stage: PolicyStage) => ({ stage, outcome: "allow" as const, reasons: [] })),
    recordSpend: vi.fn(async () => undefined),
  };
  const sender = (success = true): TxSender & { sendEvm: ReturnType<typeof vi.fn> } => {
    const result: SendResult = { txId: "0.0.11706336@1.1", success, status: success ? "SUCCESS" : "CONTRACT_REVERT_EXECUTED", balanceChanges: [] };
    return {
      accountId: "0.0.11706336",
      newTransactionId: () => "0.0.11706336@1.1",
      sendEvm: vi.fn(async () => result),
      sendNative: vi.fn(),
      lookup: vi.fn(),
    } as never;
  };
  const hcs = (): HcsPublisher & { publish: ReturnType<typeof vi.fn> } =>
    ({ createTakeTopic: vi.fn(), publish: vi.fn(async () => ({ topicId: "0.0.1", seq: 1, dryRun: true })) }) as never;

  it("is a dry run without LIVE_TX: never sends, still logs FLASH_EXECUTED", async () => {
    const s = sender();
    const h = hcs();
    const run = await executeFlash(deps(base, { sender: s, hcs: h, policy: allow }), await plan());
    expect(run.status).toBe("dry_run");
    expect(s.sendEvm).not.toHaveBeenCalled();
    const envelope = h.publish.mock.calls[0]![0];
    expect(envelope.type).toBe("FLASH_EXECUTED");
    expect(envelope.body).toMatchObject({ strategy: "leverageLoop", amounts: ["100000000"], premiumBps: 9, dryRun: true });
  });

  it("stays a dry run with LIVE_TX=1 when dryRun is requested", async () => {
    const s = sender();
    const run = await executeFlash(deps(base, { sender: s }, { LIVE_TX: "1" }), await plan(), { dryRun: true });
    expect(run.status).toBe("dry_run");
    expect(s.sendEvm).not.toHaveBeenCalled();
  });

  it("sends with LIVE_TX=1, records spend and reports the resulting health factor", async () => {
    const s = sender();
    const h = hcs();
    const p = await plan();
    const d = deps({ ...base, accounts: { [OPERATOR]: [200n * 10n ** 8n, 100n * 10n ** 8n, 0n, 8_000n, 7_500n, (16n * WAD) / 10n] } }, { sender: s, hcs: h, policy: allow }, { LIVE_TX: "1" });
    const run = await executeFlash(d, p);
    expect(run.status).toBe("settled");
    expect(run.txId).toBe("0.0.11706336@1.1");
    expect(run.hfAfter).toBeCloseTo(1.6, 6);
    expect(s.sendEvm).toHaveBeenCalledWith(p.tx, expect.objectContaining({ gas: 250_000, transactionId: "0.0.11706336@1.1" }));
    expect(allow.recordSpend).toHaveBeenCalledWith(expect.objectContaining({ kind: "flash", txId: "0.0.11706336@1.1" }));
    expect(h.publish.mock.calls[0]![0].body).toMatchObject({ dryRun: false, hfAfter: expect.closeTo(1.6, 6) });
  });

  it("reports a reverted transaction as failed", async () => {
    const run = await executeFlash(deps(base, { sender: sender(false) }, { LIVE_TX: "1" }), await plan());
    expect(run.status).toBe("failed");
    expect(run.error).toMatch(/CONTRACT_REVERT_EXECUTED/);
  });

  it("does not send when the policy denies", async () => {
    const s = sender();
    const deny: PolicyEngine = {
      evaluate: vi.fn(async (stage: PolicyStage) => ({ stage, outcome: "deny" as const, reasons: [{ rule: "flash.risk", message: "risk dial too low", severity: "block" as const }] })),
      recordSpend: vi.fn(),
    };
    const run = await executeFlash(deps(base, { sender: s, policy: deny }, { LIVE_TX: "1" }), await plan());
    expect(run.status).toBe("failed");
    expect(run.error).toMatch(/policy deny.*risk dial too low/);
    expect(s.sendEvm).not.toHaveBeenCalled();
  });

  it("does not send when the fresh simulation reverts", async () => {
    const s = sender();
    const p = await plan();
    const run = await executeFlash(deps(base, { sender: s, mirror: fakeMirror(false) }, { LIVE_TX: "1" }), p);
    expect(run.status).toBe("failed");
    expect(run.error).toMatch(/simulation failed/);
    expect(s.sendEvm).not.toHaveBeenCalled();
  });

  it("refuses to go live without a sender", async () => {
    const run = await executeFlash(deps(base, {}, { LIVE_TX: "1" }), await plan());
    expect(run.status).toBe("failed");
    expect(run.error).toMatch(/no transaction sender/);
  });
});
