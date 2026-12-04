// executeFlash: policy gate -> re-simulation -> send (only with LIVE_TX=1) -> flash_runs row -> FLASH_EXECUTED envelope.
import { randomUUID } from "node:crypto";
import { buildEnvelope } from "../hcs/envelope.js";
import { evmAddressToHederaId } from "../lib/rpc.js";
import { TakeIdSchema, type FlashPlan, type FlashRun, type JsonObject } from "../shared/schemas.js";
import { readBonzoMarket, readUserAccountData, findReserve } from "./bonzo.js";
import type { FlashDeps } from "./deps.js";
import { wadToDecimal } from "./math.js";
import { resolveOperator } from "./plan.js";
import type { Address } from "viem";
import type { BalanceChange } from "../executor/types.js";

const GAS_CAP = 15_000_000;
const GAS_MARGIN_PERCENT = 125n;
const FALLBACK_GAS = 8_000_000;

type RunStatus = FlashRun["status"];

/** Net change of `tokenId` for `accountId` in a transaction's balance changes (the realised profit of a liquidation). */
export function netChange(changes: readonly BalanceChange[], accountId: string, tokenId: string): bigint {
  return changes.filter((c) => c.account === accountId && c.asset === tokenId).reduce((sum, c) => sum + BigInt(c.amount), 0n);
}

interface RunRecord {
  id: string;
  plan: FlashPlan;
  status: RunStatus;
  txId?: string;
  hfAfter?: number | null;
  profit?: string;
  error?: string;
}

async function saveRun(deps: FlashDeps, run: RunRecord, insert: boolean): Promise<void> {
  if (!deps.db) return;
  const { plan } = run;
  const takeId = plan.request.takeId ?? null;
  const assets = JSON.stringify(plan.request.assets);
  const amounts = JSON.stringify([plan.request.amount]);
  const write = (take: string | null) =>
    insert
      ? deps.db!.query(
          `INSERT INTO flash_runs (id, strategy, take_id, assets, amounts, premium, hf_before, hf_after, profit, tx_id, status, error)
           VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8, $9, $10, $11, $12)`,
          [run.id, plan.request.strategy, take, assets, amounts, plan.premium, plan.hfBefore, run.hfAfter ?? null, run.profit ?? null, run.txId ?? null, run.status, run.error ?? null],
        )
      : deps.db!.query(`UPDATE flash_runs SET hf_after = $2, profit = $3, tx_id = $4, status = $5, error = $6 WHERE id = $1`, [
          run.id,
          run.hfAfter ?? null,
          run.profit ?? null,
          run.txId ?? null,
          run.status,
          run.error ?? null,
        ]);
  try {
    await write(takeId);
  } catch (err) {
    // flash_runs.take_id references takes: a take that is not stored yet must not lose the audit row.
    if (insert && takeId && typeof err === "object" && err !== null && (err as { code?: string }).code === "23503") await write(null);
    else throw err;
  }
}

async function estimateUsd(deps: FlashDeps, plan: FlashPlan): Promise<number | undefined> {
  try {
    const market = await readBonzoMarket(deps);
    const reserve = findReserve(market, plan.request.assets[0]!);
    if (!reserve) return undefined;
    const units = Number(plan.request.amount) / 10 ** reserve.decimals;
    if (reserve.symbol.toUpperCase().includes("USD")) return units;
    const tick = await deps.prices?.latest(`${reserve.symbol.toUpperCase() === "WHBAR" ? "HBAR" : reserve.symbol.toUpperCase()}/USD`);
    return tick ? units * tick.price : undefined;
  } catch {
    return undefined;
  }
}

/** Runs the policy check, sends (only with LIVE_TX=1 and options.dryRun !== true), records flash_runs and logs FLASH_EXECUTED to HCS. */
export async function executeFlash(deps: FlashDeps, plan: FlashPlan, options: { dryRun?: boolean } = {}): Promise<FlashRun> {
  const live = deps.env.LIVE_TX && options.dryRun !== true;
  const run: RunRecord = { id: randomUUID(), plan, status: "planned" };
  const takeId = plan.request.takeId ?? null;
  const result = (): FlashRun => ({
    id: run.id,
    strategy: plan.request.strategy,
    takeId,
    status: run.status,
    txId: run.txId,
    premium: plan.premium,
    hfBefore: plan.hfBefore,
    hfAfter: run.hfAfter,
    profit: run.profit,
    error: run.error,
  });
  const fail = async (message: string): Promise<FlashRun> => {
    run.status = "failed";
    run.error = message;
    await saveRun(deps, run, true);
    return result();
  };

  // 1. Policy (postCore: the decoded transaction is known).
  if (deps.policy) {
    const usdValue = await estimateUsd(deps, plan);
    const decision = await deps.policy.evaluate("postCore", {
      network: deps.env.NETWORK,
      phase: "execute",
      takeId: takeId ?? undefined,
      toolName: "flash_strategy_tool",
      venue: "bonzo",
      action: "flash",
      tx: plan.tx,
      assets: plan.request.assets,
      usdValue,
      slippageBps: plan.request.slippageBps,
      leverage: plan.request.maxLeverage,
      actor: "agent",
    });
    if (decision.outcome !== "allow") {
      const reasons = decision.reasons.map((r) => `${r.rule}: ${r.message}`).join("; ");
      return fail(`policy ${decision.outcome}${reasons ? `: ${reasons}` : ""}`);
    }
  }

  // 2. Fresh simulation (the plan may be stale; any failed on-chain check shows up here as a revert).
  const operator = await resolveOperator(deps, plan.request);
  const sim = await deps.mirror.callContract({ from: operator, to: plan.tx.target, data: plan.tx.calldata, estimate: true, gas: GAS_CAP });
  if (!sim.ok) return fail(`simulation failed: ${sim.error}${sim.detail ? ` (${sim.detail})` : ""}`);
  run.status = "simulated";

  const hfAfterExpected = plan.hfAfterExpected;
  if (!live) {
    run.status = "dry_run";
    run.hfAfter = hfAfterExpected;
    run.profit = plan.expectedProfit;
    await saveRun(deps, run, true);
    await publishExecuted(deps, plan, run, true);
    return result();
  }

  // 3. Send.
  if (!deps.sender) return fail("LIVE_TX=1 but no transaction sender is configured");
  const gas = sim.gasEstimate ? Number((sim.gasEstimate * GAS_MARGIN_PERCENT) / 100n) : FALLBACK_GAS;
  const transactionId = deps.sender.newTransactionId();
  run.status = "submitted";
  run.txId = transactionId;
  await saveRun(deps, run, true);
  try {
    const sent = await deps.sender.sendEvm(plan.tx, { gas: Math.min(gas, GAS_CAP), transactionId });
    run.txId = sent.txId;
    if (!sent.success) {
      run.status = "failed";
      run.error = `transaction ${sent.status}`;
      await saveRun(deps, run, false);
      return result();
    }
    run.status = "settled";
    run.hfAfter = await readHealthAfter(deps, operator).catch(() => hfAfterExpected);
    run.profit = await realisedProfit(deps, plan, sent.balanceChanges).catch(() => plan.expectedProfit);
    await saveRun(deps, run, false);
    await deps.policy?.recordSpend({ takeId: takeId ?? undefined, usd: (await estimateUsd(deps, plan)) ?? 0, kind: "flash", txId: sent.txId });
    await publishExecuted(deps, plan, run, false);
  } catch (err) {
    // Unknown outcome: leave the row "submitted" so it is reconciled from the mirror node, never re-sent.
    run.error = err instanceof Error ? err.message : String(err);
    await saveRun(deps, run, false).catch(() => undefined);
    deps.logger?.error("flash: send outcome unknown", { txId: run.txId, error: run.error });
  }
  return result();
}

async function readHealthAfter(deps: FlashDeps, owner: Address): Promise<number | null> {
  const data = await readUserAccountData(deps, owner);
  return wadToDecimal(data.healthFactor);
}

async function realisedProfit(deps: FlashDeps, plan: FlashPlan, changes: readonly BalanceChange[]): Promise<string | undefined> {
  if (plan.request.strategy !== "liquidation" || !deps.sender) return plan.expectedProfit;
  const market = await readBonzoMarket(deps);
  const debt = findReserve(market, plan.request.assets[0]!);
  if (!debt) return plan.expectedProfit;
  return netChange(changes, deps.sender.accountId, evmAddressToHederaId(debt.address)).toString();
}

async function publishExecuted(deps: FlashDeps, plan: FlashPlan, run: RunRecord, dryRun: boolean): Promise<void> {
  if (!deps.hcs) return;
  try {
    const takeParse = plan.request.takeId ? TakeIdSchema.safeParse(plan.request.takeId) : undefined;
    const body: JsonObject = {
      strategy: plan.request.strategy,
      assets: plan.request.assets,
      amounts: [plan.request.amount],
      premium: plan.premium,
      premiumBps: plan.premiumBps,
      hfBefore: plan.hfBefore,
      hfAfter: run.hfAfter ?? null,
      profit: run.profit ?? null,
      minOut: plan.minOut,
      flashRunId: run.id,
      dryRun,
    };
    const envelope = buildEnvelope({
      type: "FLASH_EXECUTED",
      takeId: takeParse?.success ? takeParse.data : undefined,
      refs: run.txId ? { txs: [run.txId] } : undefined,
      body,
    });
    await deps.hcs.publish(envelope);
  } catch (err) {
    deps.logger?.warn("flash: FLASH_EXECUTED publish failed", { error: err instanceof Error ? err.message : String(err) });
  }
}
