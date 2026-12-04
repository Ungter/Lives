import { Hbar, TokenAssociateTransaction, TopicMessageSubmitTransaction, TransferTransaction } from "@hiero-ledger/sdk";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb } from "../db/testing.js";
import { FIXTURE_ROUTER } from "../policy/fixtures.js";
import { accountingFromResult, addAmounts, amountsFromQuote, heldAmount } from "./accounting.js";
import { PlanGraphError, groupSteps, orderSteps } from "./dag.js";
import { createLedger, decideClaim, txIdAgeSec } from "./ledger.js";
import { oracleMinOut } from "./pricing.js";
import { buildEvmTransaction, buildNativeTransaction, changesFromRecord, resultFromRecord } from "./sender.js";
import { TAKE_ID, catalog, insertTake, swapStep } from "./testkit.js";
import { fakePrices } from "../policy/fixtures.js";
import { fastClock } from "./testkit.js";

describe("accountingFromResult", () => {
  it("nets the watched accounts and adds the payer fee back to HBAR", () => {
    const amounts = accountingFromResult(
      {
        balanceChanges: [
          { account: "0.0.10", asset: "HBAR", amount: "-100000000" },
          { account: "0.0.10", asset: "0.0.5449", amount: "-5000000" },
          { account: "0.0.10", asset: "0.0.1183558", amount: "90000000" },
          { account: "0.0.99", asset: "HBAR", amount: "100000000" },
        ],
        feeTinybar: "2500000",
      },
      ["0.0.10"],
      "0.0.10",
      (ref) => ({ "0.0.5449": "USDC", "0.0.1183558": "SAUCE" })[ref] ?? ref,
    );
    expect(amounts).toEqual({ "out:HBAR": "97500000", "out:USDC": "5000000", "in:SAUCE": "90000000" });
  });
  it("ignores accounts that are not watched and nets opposite movements", () => {
    expect(
      accountingFromResult(
        { balanceChanges: [{ account: "a", asset: "HBAR", amount: "5" }, { account: "a", asset: "HBAR", amount: "-5" }, { account: "b", asset: "HBAR", amount: "9" }] },
        ["a"],
        undefined,
      ),
    ).toEqual({});
  });
  it("accumulates and reads holdings", () => {
    const sum = addAmounts({ "in:SAUCE": "5", costUsdMicros: "7" }, { "in:SAUCE": "6", "out:USDC": "1" });
    expect(sum).toEqual({ "in:SAUCE": "11", costUsdMicros: "7", "out:USDC": "1" });
    expect(heldAmount(sum, "SAUCE")).toBe(11n);
    expect(heldAmount({ "out:USDC": "40" }, "USDC")).toBe(40n);
    expect(heldAmount(undefined, "X")).toBe(0n);
  });
  it("reads simulated amounts from a quote", () => {
    expect(amountsFromQuote({ assetIn: "USDC", assetOut: "SAUCE", amountIn: "10", minAmountOut: "9" })).toEqual({ "out:USDC": "10", "in:SAUCE": "9" });
    expect(amountsFromQuote(undefined)).toEqual({});
  });
});

describe("plan DAG", () => {
  const step = (id: string, dependsOn: string[] = [], kind: "native" | "evm" = "evm") => ({ ...swapStep({ id, dependsOn }), kind, venue: kind === "native" ? ("hedera_core" as const) : ("saucerswap_v1" as const) });
  it("orders by dependency, stable otherwise", () => {
    expect(orderSteps([step("c", ["a", "b"]), step("b"), step("a")]).map((s) => s.id)).toEqual(["b", "a", "c"]);
    expect(orderSteps([step("a"), step("b"), step("c")]).map((s) => s.id)).toEqual(["a", "b", "c"]);
  });
  it("rejects cycles, self dependencies, unknown deps and duplicates", () => {
    expect(() => orderSteps([step("a", ["b"]), step("b", ["a"])])).toThrow(PlanGraphError);
    expect(() => orderSteps([step("a", ["a"])])).toThrow(/itself/);
    expect(() => orderSteps([step("a", ["x"])])).toThrow(/unknown/);
    expect(() => orderSteps([step("a"), step("a")])).toThrow(/duplicate step id/);
  });
  it("groups consecutive independent native steps only", () => {
    const ordered = [step("n1", [], "native"), step("n2", [], "native"), step("n3", ["n1"], "native"), step("e1"), step("n4", [], "native")];
    expect(groupSteps(ordered, true).map((g) => g.map((s) => s.id))).toEqual([["n1", "n2"], ["n3"], ["e1"], ["n4"]]);
    expect(groupSteps(ordered, false).map((g) => g.length)).toEqual([1, 1, 1, 1, 1]);
  });
});

describe("decideClaim", () => {
  const row = (status: Parameters<typeof decideClaim>[0]["status"], txId?: string, dryRun = false) => ({ status, txId, dryRun });
  it("never lets a submitted or settled step run again", () => {
    expect(decideClaim(row("settled", "t"), false)).toBe("reuse");
    expect(decideClaim(row("submitted", "t"), false)).toBe("reconcile");
    expect(decideClaim(row("submitted", "t"), true)).toBe("reuse");
    expect(decideClaim(row("compensated", "t"), false)).toBe("reuse");
    expect(decideClaim(row("skipped"), false)).toBe("reuse");
  });
  it("re-runs only what provably never went out", () => {
    expect(decideClaim(row("failed"), false)).toBe("run");
    expect(decideClaim(row("failed", "t"), false)).toBe("reuse");
    expect(decideClaim(row("pending"), false)).toBe("run");
    expect(decideClaim(row("simulated", undefined, true), false)).toBe("run");
  });
  it("parses transaction ID age", () => {
    expect(txIdAgeSec("0.0.1@1000.5", 1_100_000)).toBe(100);
    expect(txIdAgeSec("garbage", 1)).toBeUndefined();
  });
});

describe("oracleMinOut", () => {
  const clock = fastClock();
  const deps = { prices: fakePrices(clock), catalog, nowMs: () => clock.now() };
  it("converts at the oracle price and subtracts the slippage", async () => {
    // 200 SAUCE ($0.05) = $10 = 10 USDC, minus 1%
    expect(await oracleMinOut(deps, "SAUCE", "USDC", 200_000_000n, 100)).toBe(9_900_000n);
    // 100 HBAR ($0.2) = $20 = 400 SAUCE, no slippage
    expect(await oracleMinOut(deps, "HBAR", "SAUCE", 10_000_000_000n, 0)).toBe(400_000_000n);
  });
  it("is undefined without prices, decimals or a fresh tick", async () => {
    expect(await oracleMinOut({ ...deps, prices: undefined }, "SAUCE", "USDC", 1n, 100)).toBeUndefined();
    expect(await oracleMinOut(deps, "DOGE", "USDC", 1n, 100)).toBeUndefined();
    clock.t += 3_600_000;
    expect(await oracleMinOut({ ...deps, prices: { latest: async (pair) => ({ pair, price: 1, confidence: 0, publishTime: 1, source: "mock" }), subscribe: () => () => undefined } }, "SAUCE", "USDC", 1n, 100)).toBeUndefined();
  });
});

describe("sender builders (nothing is sent)", () => {
  it("builds a ContractExecuteTransaction with gas, payable tinybars and the calldata", () => {
    const tx = buildEvmTransaction({ target: FIXTURE_ROUTER, calldata: "0xdeadbeef00", value: "150000000" }, 200_000);
    expect(tx.contractId?.toString()).toBe("0.0.19264");
    expect(Number(tx.gas)).toBe(200_000);
    expect(tx.payableAmount?.toTinybars().toString()).toBe("150000000");
    expect(Buffer.from(tx.functionParameters!).toString("hex")).toBe("deadbeef00");
  });
  it("uses the EVM-address contract ID for non-long-zero targets and no payable amount for zero value", () => {
    const tx = buildEvmTransaction({ target: "0xf67dB3C25eEB22cea7d3Bf7F9bCa3Fb2B7a6EbC2", calldata: "0x00", value: "0" }, 1);
    expect(tx.contractId?.evmAddress).toBeTruthy();
    expect(tx.payableAmount).toBeNull();
  });
  it("builds native transactions", () => {
    expect(buildNativeTransaction({ kind: "associate", accountId: "0.0.10", tokenIds: ["0.0.5449"] }, "0.0.10")).toBeInstanceOf(TokenAssociateTransaction);
    expect(buildNativeTransaction({ kind: "submitMessage", topicId: "0.0.77", message: "hi" }, "0.0.10")).toBeInstanceOf(TopicMessageSubmitTransaction);
    const hbar = buildNativeTransaction({ kind: "transferHbar", to: "0.0.11", tinybars: "500" }, "0.0.10") as unknown as { hbarTransfers: Map<{ toString(): string }, Hbar> };
    expect([...hbar.hbarTransfers.values()].map((h) => h.toTinybars().toString()).sort()).toEqual(["-500", "500"]);
    const tok = buildNativeTransaction({ kind: "transferToken", to: "0.0.11", tokenId: "0.0.5449", amount: "7" }, "0.0.10");
    expect(tok).toBeInstanceOf(TransferTransaction);
  });
  it("turns a record into balance changes", () => {
    const record = {
      transactionId: { toString: () => "0.0.10@1.2" },
      transactionFee: Hbar.fromTinybars(300),
      transfers: [{ accountId: { toString: () => "0.0.10" }, amount: Hbar.fromTinybars(-300) }],
      tokenTransfersList: [{ tokenId: { toString: () => "0.0.5449" }, accountId: { toString: () => "0.0.10" }, amount: { toString: () => "-5" } }],
    };
    expect(changesFromRecord(record)).toEqual([
      { account: "0.0.10", asset: "HBAR", amount: "-300" },
      { account: "0.0.10", asset: "0.0.5449", amount: "-5" },
    ]);
    expect(resultFromRecord(record, "SUCCESS")).toMatchObject({ txId: "0.0.10@1.2", success: true, feeTinybar: "300" });
    expect(resultFromRecord(record, "CONTRACT_REVERT_EXECUTED").success).toBe(false);
  });
});

const db = await createTestDb();
afterAll(() => db?.drop());

describe.skipIf(!db)("ledger concurrency", () => {
  beforeEach(async () => {
    await db!.pool.query("TRUNCATE takes CASCADE");
    await insertTake(db!.pool);
  });
  const input = { takeId: TAKE_ID, stepId: "s1", key: `${TAKE_ID}:s1`, kind: "evm" as const, dryRun: false };

  it("of many concurrent claimers exactly one wins pending -> submitted", async () => {
    const ledger = createLedger(db!.pool);
    const claims = await Promise.all(Array.from({ length: 8 }, () => ledger.claim(input)));
    expect(claims.every((c) => c.action === "run")).toBe(true);
    const wins = await Promise.all(Array.from({ length: 8 }, (_, i) => ledger.markSubmitted(input.key, `0.0.1@${i}.0`)));
    expect(wins.filter(Boolean)).toHaveLength(1);
    const after = await ledger.claim(input);
    expect(after.action).toBe("reconcile");
    expect((await db!.pool.query("SELECT count(*)::int AS n FROM executions")).rows[0].n).toBe(1);
  });

  it("refuses a key that belongs to another take", async () => {
    const ledger = createLedger(db!.pool);
    await ledger.claim(input);
    const other = `0x${"cd".repeat(32)}`;
    await insertTake(db!.pool, other);
    await expect(ledger.claim({ ...input, takeId: other })).rejects.toThrow(/belongs to take/);
  });

  it("never marks a dry-run row as submitted", async () => {
    const ledger = createLedger(db!.pool);
    await ledger.claim({ ...input, dryRun: true });
    expect(await ledger.markSubmitted(input.key, "0.0.1@1.0")).toBeUndefined();
  });
});
