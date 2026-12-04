import fc from "fast-check";
import { encodeAbiParameters, encodeEventTopics, getAddress, pad, toHex, type Address, type Hex } from "viem";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseEnv } from "../../config/env.js";
import { createTestDb } from "../../db/testing.js";
import { lendingPoolAbi } from "../../flash/abis.js";
import type { FlashDeps } from "../../flash/deps.js";
import { WAD } from "../../flash/math.js";
import { createManualClock } from "../../lib/clock.js";
import type { MirrorClient, MirrorContractLog } from "../../lib/mirror.js";
import type { HederaPublicClient } from "../../lib/rpc.js";
import type { PriceSource } from "../../shared/ports.js";
import type { PriceTick } from "../../shared/schemas.js";
import { BORROW_TOPIC, DEPOSIT_TOPIC, decodeBonzoLog, laterTimestamp } from "./decode.js";
import { startLiquidationMonitor, pairForReserve } from "./monitor.js";
import { evaluateLiquidation } from "./profit.js";

const USDC = getAddress("0x0000000000000000000000000000000000001549");
const WHBAR = getAddress("0x0000000000000000000000000000000000003ad2");
const BORROWER = getAddress("0x00000000000000000000000000000000000000b1");
const HEALTHY = getAddress("0x00000000000000000000000000000000000000b2");
const OPERATOR = getAddress("0x00000000000000000000000000000000000000b0");

function logFor(name: "Deposit" | "Borrow", args: { reserve: Address; user: Address; onBehalfOf: Address; amount: bigint }, timestamp = "1700000000.000000001"): MirrorContractLog {
  const topics =
    name === "Deposit"
      ? encodeEventTopics({ abi: lendingPoolAbi, eventName: "Deposit", args: { reserve: args.reserve, onBehalfOf: args.onBehalfOf, referral: 0 } })
      : encodeEventTopics({ abi: lendingPoolAbi, eventName: "Borrow", args: { reserve: args.reserve, onBehalfOf: args.onBehalfOf, referral: 0 } });
  const data =
    name === "Deposit"
      ? encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [args.user, args.amount])
      : encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [args.user, args.amount, 2n, 0n]);
  return { address: "0x0", contract_id: "0.0.4999355", data, index: 0, topics: topics.filter((t): t is Hex => typeof t === "string"), timestamp, transaction_hash: "0xabc" };
}

describe("decodeBonzoLog", () => {
  it("decodes Deposit and Borrow, watching onBehalfOf", () => {
    const deposit = decodeBonzoLog(logFor("Deposit", { reserve: WHBAR, user: OPERATOR, onBehalfOf: BORROWER, amount: 123n }));
    expect(deposit).toMatchObject({ kind: "deposit", reserve: WHBAR, caller: OPERATOR, borrower: BORROWER, amount: 123n });
    const borrow = decodeBonzoLog(logFor("Borrow", { reserve: USDC, user: BORROWER, onBehalfOf: BORROWER, amount: 7n }));
    expect(borrow).toMatchObject({ kind: "borrow", reserve: USDC, borrower: BORROWER, amount: 7n, timestamp: "1700000000.000000001" });
  });

  it("ignores other events and malformed logs without throwing", () => {
    const other: MirrorContractLog = { ...logFor("Deposit", { reserve: USDC, user: OPERATOR, onBehalfOf: BORROWER, amount: 1n }), topics: [pad(toHex(1), { size: 32 })] };
    expect(decodeBonzoLog(other)).toBeUndefined();
    expect(decodeBonzoLog({ ...logFor("Borrow", { reserve: USDC, user: OPERATOR, onBehalfOf: BORROWER, amount: 1n }), data: "0x12" })).toBeUndefined();
    expect(decodeBonzoLog({ ...logFor("Borrow", { reserve: USDC, user: OPERATOR, onBehalfOf: BORROWER, amount: 1n }), topics: ["nothex"] })).toBeUndefined();
  });

  it("uses the Aave v2 event selectors", () => {
    expect(DEPOSIT_TOPIC).toBe("0xde6857219544bb5b7746f48ed30be6386fefc61b2f864cacf559893bf50fd951");
    expect(BORROW_TOPIC).toBe("0xc6a898309e823ee50bac64e45ca8adba6690e99e7841c45d754e2a38e9019d9b");
  });

  it("round-trips any amount and address", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 2n ** 256n - 1n }), fc.uint8Array({ minLength: 20, maxLength: 20 }), (amount, bytes) => {
        const who = getAddress(toHex(bytes)) as Address;
        const event = decodeBonzoLog(logFor("Borrow", { reserve: USDC, user: who, onBehalfOf: who, amount }));
        expect(event?.amount).toBe(amount);
        expect(event?.borrower).toBe(who);
      }),
    );
  });

  it("compares mirror timestamps numerically", () => {
    expect(laterTimestamp(undefined, "5.1")).toBe("5.1");
    expect(laterTimestamp("5.000000009", "5.000000010")).toBe("5.000000010");
    expect(laterTimestamp("10.0", "9.999999999")).toBe("10.0");
  });
});

describe("evaluateLiquidation (profit filter)", () => {
  const input = { userDebt: 2_000_000_000n, liquidationBonusBps: 10_500, premiumBps: 9n, minProfit: 1_000_000n };

  it("executes when bonus - premium - impact clears minProfit", () => {
    const d = evaluateLiquidation({ ...input, impactBps: 100 });
    expect(d.debtToCover).toBe(1_000_000_000n);
    expect(d.estimate.profit).toBe(1_039_500_000n - 1_000_000_000n - 900_000n);
    expect(d.execute).toBe(true);
  });

  it("skips when price impact eats the bonus", () => {
    const d = evaluateLiquidation({ ...input, impactBps: 500 });
    expect(d.execute).toBe(false);
    expect(d.reason).toMatch(/below minProfit/);
  });

  it("skips dust and honours the flash cap", () => {
    expect(evaluateLiquidation({ ...input, userDebt: 1n }).execute).toBe(false);
    expect(evaluateLiquidation({ ...input, maxFlash: 10n }).debtToCover).toBe(10n);
  });

  it("executes exactly when the estimated profit >= minProfit (property)", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 2n ** 70n }),
        fc.integer({ min: 10_000, max: 11_500 }),
        fc.bigInt({ min: 0n, max: 100n }),
        fc.integer({ min: 0, max: 2_000 }),
        fc.bigInt({ min: 0n, max: 2n ** 40n }),
        (userDebt, bonus, premium, impact, minProfit) => {
          const d = evaluateLiquidation({ userDebt, liquidationBonusBps: bonus, premiumBps: premium, impactBps: impact, minProfit });
          expect(d.execute).toBe(d.debtToCover > 0n && d.estimate.profit >= minProfit);
        },
      ),
    );
  });
});

describe("pairForReserve", () => {
  it("prices WHBAR by HBAR/USD and others by symbol", () => {
    expect(pairForReserve({ symbol: "WHBAR" })).toBe("HBAR/USD");
    expect(pairForReserve({ symbol: "usdc" })).toBe("USDC/USD");
  });
});

// ---- monitor against a fake chain and the local Postgres ----

const config = (lt: bigint, bonus: bigint, decimals: bigint) => 7_500n | (lt << 16n) | (bonus << 32n) | (decimals << 48n) | (1n << 56n) | (1n << 58n);
const A: Record<string, Address> = { [USDC]: getAddress("0x00000000000000000000000000000000000000a1"), [WHBAR]: getAddress("0x00000000000000000000000000000000000000a2") };
const D: Record<string, Address> = { [USDC]: getAddress("0x00000000000000000000000000000000000000d1"), [WHBAR]: getAddress("0x00000000000000000000000000000000000000d2") };
const MAX = 2n ** 256n - 1n;

function chain(hf: Record<string, bigint>) {
  const balances: Record<string, bigint> = { [D[USDC]!]: 1_000_000_000n, [A[WHBAR]!]: 5_000_000_000_000n };
  const readContract = vi.fn(async (call: { address: string; functionName: string; args?: readonly unknown[] }) => {
    const args = call.args ?? [];
    switch (call.functionName) {
      case "getAllReservesTokens":
        return [
          { symbol: "USDC", tokenAddress: USDC },
          { symbol: "WHBAR", tokenAddress: WHBAR },
        ];
      case "FLASHLOAN_PREMIUM_TOTAL":
        return 9n;
      case "paused":
        return false;
      case "getReserveData": {
        const asset = args[0] as Address;
        return {
          configuration: asset === USDC ? config(8_500n, 10_500n, 6n) : config(8_000n, 10_500n, 8n),
          aTokenAddress: A[asset],
          variableDebtTokenAddress: D[asset],
          stableDebtTokenAddress: OPERATOR,
          interestRateStrategyAddress: OPERATOR,
          id: 0,
        };
      }
      case "getUserAccountData": {
        const user = args[0] as string;
        const h = hf[user];
        if (h === undefined) throw new Error("unknown user");
        return [100n * 10n ** 8n, h === MAX ? 0n : 95n * 10n ** 8n, 0n, 8_000n, 7_500n, h];
      }
      case "getPriceOracle":
        return OPERATOR;
      case "getAssetPrice":
        return args[0] === USDC ? 100_000_000n : 5_000_000n;
      case "balanceOf":
        return balances[call.address] ?? 0n;
      case "getAmountsOut": {
        const [amountIn, path] = args as [bigint, Address[]];
        return [amountIn, path[0] === USDC ? amountIn * 2000n : amountIn / 2000n];
      }
      case "getAmountsIn": {
        const [amountOut, path] = args as [bigint, Address[]];
        return [path[0] === USDC ? (amountOut + 1999n) / 2000n : amountOut * 2000n + 1n, amountOut];
      }
      default:
        throw new Error(`unexpected read ${call.functionName}`);
    }
  });
  return { readContract } as unknown as HederaPublicClient;
}

function mirrorWith(logs: { deposit: MirrorContractLog[]; borrow: MirrorContractLog[] }) {
  const getContractLogs = vi.fn(async (_id: string, o?: { topic0?: string; fromTimestamp?: string }) => {
    const all = o?.topic0 === DEPOSIT_TOPIC ? logs.deposit : logs.borrow;
    return all.filter((l) => !o?.fromTimestamp || laterTimestamp(o.fromTimestamp, l.timestamp) !== o.fromTimestamp);
  });
  return {
    baseUrl: "https://mirror.test",
    getAccount: vi.fn(async (id: string) => ({ account: id, evm_address: OPERATOR, balance: { balance: 1 } })),
    callContract: vi.fn(async () => ({ ok: true as const, result: "0x1", gasEstimate: 100_000n })),
    getContractLogs,
  } as unknown as MirrorClient & { getContractLogs: typeof getContractLogs };
}

function priceSource() {
  let listener: ((tick: PriceTick) => void) | undefined;
  const subscribe = vi.fn((_pairs: readonly string[], onTick: (tick: PriceTick) => void) => {
    listener = onTick;
    return () => undefined;
  });
  const source: PriceSource = { latest: vi.fn(), subscribe } as never;
  return { source, subscribe, emit: (tick: PriceTick) => listener?.(tick) };
}

const db = await createTestDb();
afterAll(() => db?.drop());

describe.skipIf(!db)("liquidation monitor", () => {
  beforeEach(async () => {
    await db!.pool.query("DELETE FROM watcher_state");
    await db!.pool.query("DELETE FROM bonzo_positions");
    await db!.pool.query("DELETE FROM flash_runs");
  });

  const logs = {
    deposit: [logFor("Deposit", { reserve: WHBAR, user: BORROWER, onBehalfOf: BORROWER, amount: 1n }, "100.000000001"), logFor("Deposit", { reserve: WHBAR, user: HEALTHY, onBehalfOf: HEALTHY, amount: 1n }, "101.000000001")],
    borrow: [logFor("Borrow", { reserve: USDC, user: BORROWER, onBehalfOf: BORROWER, amount: 1n }, "102.000000001")],
  };

  function setup(hf: Record<string, bigint>, extra: Partial<Parameters<typeof startLiquidationMonitor>[0]> = {}) {
    const mirror = mirrorWith(logs);
    const prices = priceSource();
    const clock = createManualClock(0);
    const flash: FlashDeps = {
      env: parseEnv({ HEDERA_TESTNET_OPERATOR_ID: "0.0.11706336" }),
      mirror,
      rpc: chain(hf),
      executorAddress: getAddress("0x00000000000000000000000000000000000000e0"),
      operatorAddress: OPERATOR,
    };
    const monitor = startLiquidationMonitor({ flash, db: db!.pool, mirror, prices: prices.source, minProfit: "1000000", clock, pollIntervalMs: 1_000, ...extra });
    return { monitor, mirror, prices, clock, flash };
  }

  it("discovers borrowers from logs, persists positions and a cursor, and only liquidates the underwater one", async () => {
    await db!.pool.query("DELETE FROM bonzo_positions");
    await db!.pool.query("DELETE FROM watcher_state");
    await db!.pool.query("DELETE FROM flash_runs");
    const { monitor, mirror } = setup({ [OPERATOR]: MAX, [BORROWER]: (9n * WAD) / 10n, [HEALTHY]: 3n * WAD });
    // The start-up cycle is queued first; this explicit cycle runs after it and hits the cooldown.
    const outcomes = await monitor.cycle();
    await monitor.stop();
    expect(mirror.getContractLogs).toHaveBeenCalled();
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.status).toBe("cooldown");
    const positions = await db!.pool.query("SELECT borrower, health_factor::float AS hf, debt::text AS debt FROM bonzo_positions ORDER BY borrower");
    expect(positions.rows.map((r) => r.borrower)).toEqual([BORROWER, HEALTHY]);
    expect(positions.rows[0].hf).toBeCloseTo(0.9, 9);
    expect(positions.rows[1].hf).toBeCloseTo(3, 9);
    const cursor = await db!.pool.query("SELECT value FROM watcher_state");
    expect(cursor.rows[0].value).toEqual({ deposit: "101.000000001", borrow: "102.000000001" });
    const runs = await db!.pool.query("SELECT strategy, status FROM flash_runs");
    expect(runs.rows).toEqual([{ strategy: "liquidation", status: "dry_run" }]);
  });

  it("re-reads health factors on a price update for the affected reserve only and stays dry-run", async () => {
    await db!.pool.query("DELETE FROM flash_runs");
    const hf: Record<string, bigint> = { [OPERATOR]: MAX, [BORROWER]: 2n * WAD, [HEALTHY]: 3n * WAD };
    const { monitor, flash } = setup(hf, { cooldownMs: 0 });
    await monitor.discover();
    await monitor.refresh();
    const rpc = flash.rpc.readContract as unknown as ReturnType<typeof vi.fn>;
    rpc.mockClear();
    hf[BORROWER] = (8n * WAD) / 10n; // the price moved: now underwater
    const none = await monitor.onPrice({ pair: "ETH/USD", price: 1, confidence: 0, publishTime: 1, source: "mock" });
    expect(none).toEqual([]);
    expect(rpc).not.toHaveBeenCalledWith(expect.objectContaining({ functionName: "getUserAccountData" }));
    const outcomes = await monitor.onPrice({ pair: "HBAR/USD", price: 0.04, confidence: 0, publishTime: 2, source: "mock" });
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ status: "attempted", run: { status: "dry_run", strategy: "liquidation" } });
    await monitor.stop();
  });

  it("subscribes to the reserve price pairs and stops cleanly", async () => {
    const { monitor, prices, clock } = setup({ [OPERATOR]: MAX, [BORROWER]: 2n * WAD, [HEALTHY]: 3n * WAD });
    await vi.waitFor(() => expect(prices.subscribe).toHaveBeenCalled());
    expect([...(prices.subscribe.mock.calls[0]![0] as string[])].sort()).toEqual(["HBAR/USD", "USDC/USD"]);
    clock.advance(1_000);
    await monitor.stop();
    await monitor.stop(); // idempotent
  });

  it("skips borrowers whose estimated profit is below minProfit", async () => {
    const { monitor } = setup({ [OPERATOR]: MAX, [BORROWER]: (9n * WAD) / 10n, [HEALTHY]: 3n * WAD }, { minProfit: "999999999999" });
    await monitor.discover();
    const snaps = await monitor.refresh();
    const under = snaps.find((s) => s.borrower === BORROWER)!;
    const outcome = await monitor.handle(under);
    expect(outcome).toMatchObject({ status: "skipped" });
    await monitor.stop();
  });
});
