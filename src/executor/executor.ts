// Execution engine (PROPOSAL 6.4): DAG order, policy at every stage, simulation before every EVM step, idempotent sends,
// saga compensation, receipt accounting, exits through committed routes. Dry-run unless env.LIVE_TX and dryRun is not true.
import { z } from "zod";
import { operatorFor } from "../config/env.js";
import { buildEnvelope } from "../hcs/envelope.js";
import { systemClock } from "../lib/clock.js";
import { createLogger } from "../lib/log.js";
import { toEvmAddress } from "../lib/rpc.js";
import { TOOL_NAMES, toolNameForStep } from "../router/index.js";
import type { ExecutePlanOptions } from "../shared/ports.js";
import type { VenueAdapter } from "../shared/ports.js";
import {
  AmountSchema,
  ExecutionReportSchema,
  HederaIdSchema,
  PlanSchema,
  QuoteSchema,
  StepResultSchema,
  TakeStatusReportSchema,
  TxRequestSchema,
  type ExecutionReport,
  type ExitSource,
  type HcsMessageType,
  type JsonObject,
  type JsonValue,
  type Leg,
  type Plan,
  type PlanStep,
  type PolicyContext,
  type PolicyStage,
  type Quote,
  type StepResult,
  type TakeStatus,
  type TakeStatusReport,
  type TxRequest,
} from "../shared/schemas.js";
import { COST_USD_MICROS, accountingFromResult, addAmounts, amountsFromQuote, heldAmount, type Amounts } from "./accounting.js";
import { groupSteps, orderSteps } from "./dag.js";
import { createLedger, txIdAgeSec, type ExecutionRow } from "./ledger.js";
import { oracleMinOut, usdValueOf, type PricingDeps } from "./pricing.js";
import { SendUncertainError, createSdkSender, evmAddressOfAccount } from "./sender.js";
import { encodeExit, encodeOpenTake, vaultExitReason } from "../vault/encode.js";
import { exitRoutesForLegs, routesThroughVault, translateToVault } from "../vault/routing.js";
import { loadLegs, loadTake, setTakeStatus, updateLeg, upsertLegs } from "./store.js";
import { assetTokenId } from "../catalog/index.js";
import type { DecisionMeta, ExecutorDeps, ExecutorHandle, NativeAction, PollOptions, SendResult, TxSender } from "./types.js";
import { ApprovalUnavailableError, type ApprovalTicket, type ScheduledAction } from "../approvals/types.js";
import type { PolicyReason } from "../shared/schemas.js";

export const EXIT_USD_MICROS = "exitUsdMicros";
/** A transaction ID older than this (validStart + 120 s duration + margin) that is not on the mirror node never executed. */
const TX_EXPIRY_SEC = 180;
const MAX_GAS = 15_000_000;
const DEFAULT_GAS = 1_500_000;
// The mirror node simulates on state that trails consensus by a few seconds (see simulateFresh).
const MIRROR_LAG_MS = 15_000;
const MIRROR_RETRY_MS = 2_000;

interface RunEnv {
  takeId: string;
  dryRun: boolean;
  signal?: AbortSignal;
  /** Risk-reducing run (exit, trim, compensation unwind): exempt from caps, uses the monitor phase. */
  exit: boolean;
  actor: "agent" | "owner";
  /** The plan being executed: stored with a scheduled-transaction approval so the saga can resume it (N7). */
  plan?: Plan;
  /** An owner-approved conviction decision (S6): needs_approval on its unwind steps goes to the approval service (N7) instead of blocking. */
  decision?: { id: string; action: "trim" | "exit"; pct: number; reason: string; requestId?: string };
}

/** A needs_approval verdict collected for a step that an approval service will schedule for the owner (N7). */
interface DeferredApproval {
  stage: PolicyStage;
  reasons: PolicyReason[];
  error: string;
}

const isAwaiting = (r: StepResult | undefined): boolean => r?.receipt?.awaitingApproval === true;

const NativeAssociate = z.object({ accountId: HederaIdSchema.optional(), tokenIds: z.array(HederaIdSchema).min(1) });
const NativeTransfer = z.object({ to: HederaIdSchema, tokenId: HederaIdSchema.optional(), amount: AmountSchema });
const NativeMessage = z.object({ topicId: HederaIdSchema, message: z.string().min(1) });
const ReceiptAmounts = z.record(AmountSchema);

const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const compact = (o: Record<string, JsonValue | undefined>): JsonObject =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as JsonObject;

const EXIT_ACTION: Record<string, string> = {
  stake: "unstake",
  supply: "withdraw",
  addLiquidity: "removeLiquidity",
  borrow: "repay",
};

const isDone = (s: StepResult | undefined): boolean => s?.status === "settled" || s?.status === "simulated";

export function createExecutor(deps: ExecutorDeps): ExecutorHandle {
  const { env, network, db, policy, hcs, mirror } = deps;
  const clock = deps.clock ?? systemClock;
  const logger = deps.logger ?? createLogger("executor");
  const ledger = createLedger(db);
  const poll: PollOptions = { intervalMs: 2_000, maxIntervalMs: 15_000, timeoutMs: 10 * 60_000, ...deps.poll };
  const pricing: PricingDeps = { prices: deps.prices, catalog: deps.catalog, nowMs: () => clock.now() };
  let sender: TxSender | undefined = deps.sender;
  /** When the last live send settled (simulateFresh). */
  let lastLiveSettleMs: number | undefined;
  const getSender = (): TxSender => (sender ??= createSdkSender(env, network, mirror));

  /** Serializes operations on one take inside this process (cross-process safety comes from the ledger's lock + compare-and-set). */
  const locks = new Map<string, Promise<unknown>>();
  function withTakeLock<T>(takeId: string, fn: () => Promise<T>): Promise<T> {
    const previous = locks.get(takeId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(fn);
    const tail = run.catch(() => undefined);
    locks.set(takeId, tail);
    void tail.then(() => {
      if (locks.get(takeId) === tail) locks.delete(takeId);
    });
    return run;
  }

  // --- configuration helpers ---------------------------------------------------------------------------------------------

  const effectiveDryRun = (requested?: boolean): boolean => !env.LIVE_TX || requested === true;
  const publishEnabled = (dryRun: boolean): boolean => !dryRun || !env.LIVE_TX;
  const payerId = (): string | undefined => deps.sender?.accountId ?? operatorFor(env, network)?.accountId;
  const accountAddress = (): string | undefined => {
    if (deps.account) return toEvmAddress(deps.account);
    const id = payerId();
    return id ? evmAddressOfAccount(id) : undefined;
  };
  const watched = (): readonly string[] =>
    deps.accounts ?? [...(payerId() ? [payerId()!] : []), ...(deps.vault?.accountId ? [deps.vault.accountId] : [])];
  const resolveAsset = (ref: string): string => {
    if (deps.resolveAsset) return deps.resolveAsset(ref);
    if (ref === "HBAR") return ref;
    return deps.catalog?.assets.find((a) => a.tokenIds[network] === ref)?.id ?? ref;
  };
  const adapterFor = (venue: string): VenueAdapter | undefined =>
    deps.venues.find((v) => v.id === venue && v.networks.includes(network));

  // --- HCS / events ------------------------------------------------------------------------------------------------------

  async function publish(
    log: ExecutionReport["hcs"],
    dryRun: boolean,
    type: HcsMessageType,
    takeId: string,
    body: JsonObject,
    extra: { hashOf?: Record<string, unknown>; txs?: string[]; hashes?: Record<string, `sha256:${string}`> } = {},
  ): Promise<void> {
    if (!publishEnabled(dryRun)) return;
    try {
      await hcs.createTakeTopic(takeId);
      const envelope = buildEnvelope({
        type,
        takeId,
        ts: clock.now(),
        hashOf: extra.hashOf,
        hashes: extra.hashes,
        refs: extra.txs && extra.txs.length > 0 ? { txs: extra.txs } : undefined,
        body: { ...body, dryRun },
      });
      const res = await hcs.publish(envelope);
      log.push({ type, topicId: res.topicId, seq: res.seq });
      deps.events?.publish(takeId, { kind: "hcs", takeId, ts: new Date(clock.now()).toISOString(), type, topicId: res.topicId, seq: res.seq });
    } catch (err) {
      logger.warn("hcs publish failed", { type, takeId, error: msg(err) });
    }
  }

  function emitStatus(takeId: string, status: TakeStatus): void {
    deps.events?.publish(takeId, { kind: "take_status", takeId, ts: new Date(clock.now()).toISOString(), status });
  }

  // --- policy ------------------------------------------------------------------------------------------------------------

  function policyCtx(step: PlanStep, env_: RunEnv, extra: { tx?: TxRequest; quote?: Quote } = {}): PolicyContext {
    const p = step.params;
    const isTransfer = step.kind === "native" && step.action === "transfer";
    const assetIn = isTransfer ? (str(p.tokenId) ?? "HBAR") : str(p.assetIn);
    const assetOut = str(p.assetOut);
    const asset = str(p.asset);
    const assets = [assetIn, assetOut, asset].filter((x): x is string => x !== undefined);
    let slippage = num(p.slippageBps);
    const q = extra.quote;
    if (slippage === undefined && q) {
      const out = BigInt(q.amountOut);
      slippage = out > 0n ? Number(((out - BigInt(q.minAmountOut)) * 10_000n) / out) : undefined;
    }
    const ctx: PolicyContext = {
      network,
      phase: env_.exit ? "monitor" : "execute",
      takeId: env_.takeId,
      venue: step.venue,
      action: step.action,
      actor: env_.actor,
      params: compact({
        assetIn,
        assetOut,
        amountIn: isTransfer ? str(p.amount) : str(p.amountIn),
        recipients: isTransfer && str(p.to) ? [str(p.to)!] : undefined,
        slippageBps: slippage,
        priceImpactBps: num(p.priceImpactBps) ?? q?.priceImpactBps,
        leverage: num(p.leverage),
        exit: env_.exit ? true : undefined,
      }),
    };
    const toolName = env_.exit ? TOOL_NAMES.vaultExit : toolNameForStep(step.venue, step.action);
    if (toolName) ctx.toolName = toolName;
    if (assets.length > 0) ctx.assets = assets;
    if (step.usdValue !== undefined) ctx.usdValue = step.usdValue;
    if (slippage !== undefined) ctx.slippageBps = slippage;
    if (extra.tx) ctx.tx = extra.tx;
    return ctx;
  }

  /** Returns an error message when the stage does not allow the step, else undefined. */
  async function gate(stage: PolicyStage, ctx: PolicyContext): Promise<string | undefined> {
    return (await verdict(stage, ctx)).error;
  }

  async function verdict(stage: PolicyStage, ctx: PolicyContext): Promise<{ error?: string; needsApproval: boolean; reasons: PolicyReason[] }> {
    const d = await policy.evaluate(stage, ctx);
    if (d.outcome === "allow") return { needsApproval: false, reasons: [] };
    const reasons = d.reasons.filter((r) => r.severity !== "info");
    const why = reasons.map((r) => `${r.rule}: ${r.message}`).join("; ");
    return { error: `${d.outcome === "deny" ? "policy_denied" : "needs_approval"}(${stage}): ${why}`, needsApproval: d.outcome === "needs_approval", reasons };
  }

  /**
   * Like gate, but with an approval service a needs_approval verdict on a risk-adding step that has a Hedera transaction is not a block:
   * it is collected (when `sink` is given) so the step can be scheduled for the owner. Deny verdicts, exits and intent steps block as before.
   */
  async function gateOrDefer(stage: PolicyStage, ctx: PolicyContext, step: PlanStep, env_: RunEnv, sink?: DeferredApproval[]): Promise<string | undefined> {
    const v = await verdict(stage, ctx);
    if (!v.error) return undefined;
    if (v.needsApproval && deps.approvals && (!env_.exit || env_.decision) && step.kind !== "asyncIntent") {
      sink?.push({ stage, reasons: v.reasons, error: v.error });
      return undefined;
    }
    return v.error;
  }

  /** True when the step's own policy verdict is needs_approval (and not a deny before it). */
  async function needsScheduling(step: PlanStep, env_: RunEnv): Promise<boolean> {
    for (const stage of ["preTool", "postNormalize", "postCore"] as const) {
      const v = await verdict(stage, policyCtx(step, env_));
      if (v.needsApproval) return true;
      if (v.error) return false;
    }
    return false;
  }

  // --- building blocks ---------------------------------------------------------------------------------------------------

  function parseNative(step: PlanStep): NativeAction {
    const p = step.params;
    switch (step.action) {
      case "associate": {
        const v = NativeAssociate.parse(p);
        const accountId = v.accountId ?? payerId();
        if (!accountId) throw new Error("associate needs accountId (no operator configured)");
        return { kind: "associate", accountId, tokenIds: v.tokenIds };
      }
      case "transfer": {
        const v = NativeTransfer.parse(p);
        return v.tokenId
          ? { kind: "transferToken", to: v.to, tokenId: v.tokenId, amount: v.amount }
          : { kind: "transferHbar", to: v.to, tinybars: v.amount };
      }
      case "submitMessage":
        return { kind: "submitMessage", ...NativeMessage.parse(p) };
      default:
        throw new Error(`unsupported native action ${step.action}`);
    }
  }

  async function resolveQuote(step: PlanStep, adapter: VenueAdapter | undefined): Promise<Quote | undefined> {
    const p = step.params;
    const given = QuoteSchema.safeParse(p.quote);
    const needsQuote = p.needsQuote === true;
    if (given.success && !needsQuote) return given.data;
    if (!needsQuote) return undefined;
    if (!adapter) throw new Error(`no venue adapter for ${step.venue} on ${network}`);
    const assetIn = str(p.assetIn);
    const amountIn = str(p.amountIn);
    const assetOut = str(p.assetOut);
    if (!assetIn || !amountIn) throw new Error("quote needs assetIn and amountIn");
    const slippageBps = num(p.slippageBps) ?? 100;
    const quote = await adapter.quote({
      network,
      action: step.action,
      assetIn,
      assetOut,
      amountIn,
      slippageBps,
      params: p.exitRoute && typeof p.exitRoute === "object" && !Array.isArray(p.exitRoute) ? { exitRoute: p.exitRoute } : undefined,
    });
    if (deps.oracleMinOut !== false && p.exit === true && assetOut) {
      const floor = await oracleMinOut(pricing, assetIn, assetOut, BigInt(amountIn), slippageBps);
      if (floor !== undefined) return { ...quote, minAmountOut: floor.toString() };
    }
    return quote;
  }

  async function buildEvm(step: PlanStep, quote: Quote | undefined, takeId?: string): Promise<TxRequest> {
    // Vault mode: the venue's own transaction is built with the vault as the account (it receives the output) and only decoded; what is
    // sent is `vault.execute(takeId, adapter, data)`. Steps that already target the vault, and venues without a vault adapter, are untouched.
    const vault = takeId !== undefined && step.venue !== "vault" && routesThroughVault(deps.vault, step.venue) ? deps.vault : undefined;
    const viaVault = async (tx: TxRequest): Promise<TxRequest> =>
      vault ? translateToVault({ routing: vault, venue: step.venue, takeId: takeId!, tx, quote }) : tx;
    const direct = TxRequestSchema.safeParse(step.params.tx);
    if (direct.success) return viaVault(direct.data);
    const adapter = adapterFor(step.venue);
    if (!adapter) throw new Error(`no venue adapter for ${step.venue} on ${network}`);
    const account = vault ? vault.address : accountAddress();
    if (!account) throw new Error("no sender account configured (set HEDERA_<NETWORK>_OPERATOR_ID or ExecutorDeps.account)");
    return viaVault(TxRequestSchema.parse(await adapter.buildTx({ network, action: step.action, account, quote, params: step.params })));
  }

  /**
   * Why a step's simulation reverted when the sender simply lacks the input: reads the HTS balance behind the step's balanceAtLeast
   * precondition. Only for steps whose dependencies produce no assets (none, or vault bookkeeping such as vault:open): a dependency that
   * swaps or stakes would deliver the input itself. Mainnet takes are funded in USDC, so an operator (or vault) holding only HBAR reverts
   * the first swap with an opaque "Safe token transfer failed". Undefined when funded or unknown.
   */
  async function fundingShortfall(step: PlanStep, env_: RunEnv): Promise<string | undefined> {
    if (!deps.catalog) return undefined;
    const producing = step.dependsOn.filter((id) => id !== VAULT_OPEN_ID && env_.plan?.steps.find((s) => s.id === id)?.venue !== "vault");
    if (producing.length > 0) return undefined;
    const need = step.preconditions.find((p) => p.kind === "balanceAtLeast");
    const assetId = str(need?.params.asset);
    const amount = str(need?.params.amount);
    if (!assetId || !amount || !/^\d+$/.test(amount)) return undefined;
    const asset = deps.catalog.assets.find((a) => a.id === assetId);
    const tokenId = asset ? assetTokenId(asset, network) : undefined;
    // The mirror node resolves a contract's EVM address too, so a vault configured by address works.
    const account = deps.vault && routesThroughVault(deps.vault, step.venue) ? (deps.vault.accountId ?? deps.vault.address) : payerId();
    if (!tokenId || !account) return undefined;
    try {
      const held = await mirror.getTokenBalance(account, tokenId);
      if (held >= BigInt(amount)) return undefined;
      return `insufficient_balance: ${account} holds ${held} base units of ${assetId} (${tokenId}), the step needs ${amount}; fund it in ${assetId}`;
    } catch {
      return undefined;
    }
  }

  /** Mirror-node simulation with a funded `from` (HIP-1217). A failed simulation aborts the step. */
  async function simulate(tx: TxRequest, fromAddress?: string): Promise<{ ok: true; gas: number } | { ok: false; error: string }> {
    const from = fromAddress ?? accountAddress();
    if (!from) return { ok: false, error: "simulation_failed: no funded sender account configured (HIP-1217)" };
    try {
      const r = await mirror.callContract({ from, to: tx.target, data: tx.calldata, value: BigInt(tx.value), estimate: true });
      if (!r.ok) return { ok: false, error: `simulation_failed: ${r.error}${r.detail ? ` (${r.detail})` : ""}` };
      const estimate = r.gasEstimate !== undefined ? Number(r.gasEstimate) : 0;
      return { ok: true, gas: estimate > 0 ? estimate : DEFAULT_GAS };
    } catch (err) {
      return { ok: false, error: `simulation_error: ${msg(err)}` };
    }
  }

  const bufferedGas = (estimate: number): number => Math.min(MAX_GAS, Math.ceil(estimate * (deps.gasBuffer ?? 1.2)));

  function rowToResult(row: ExecutionRow): StepResult {
    const amounts = ReceiptAmounts.safeParse(row.receipt?.amounts);
    return StepResultSchema.parse({
      stepId: row.stepId,
      status: row.status,
      txId: row.txId,
      dryRun: row.dryRun,
      error: row.error,
      amounts: amounts.success ? amounts.data : undefined,
      receipt: row.receipt,
    });
  }

  async function failStep(step: PlanStep, env_: RunEnv, error: string): Promise<StepResult> {
    await ledger.update(step.idempotencyKey, { status: "failed", error, dryRun: env_.dryRun });
    return StepResultSchema.parse({ stepId: step.id, status: "failed", dryRun: env_.dryRun, error });
  }

  async function afterSettle(step: PlanStep, env_: RunEnv, txId: string | undefined): Promise<void> {
    try {
      const assetIn = str(step.params.assetIn);
      if (!env_.exit && step.usdValue !== undefined && step.usdValue > 0) {
        await policy.recordSpend({ takeId: env_.takeId, usd: step.usdValue, asset: assetIn, kind: "trade", txId });
      }
      await policy.evaluate("postTool", {
        ...policyCtx(step, env_),
        result: compact({ status: "SUCCESS", txId, spendRecorded: true }),
      });
    } catch (err) {
      logger.warn("post-send bookkeeping failed", { step: step.id, error: msg(err) });
    }
  }

  function simulatedAmounts(step: PlanStep, quote: Quote | undefined, native: NativeAction | undefined): Amounts {
    if (native?.kind === "transferHbar") return { "out:HBAR": native.tinybars };
    if (native?.kind === "transferToken") return { [`out:${resolveAsset(native.tokenId)}`]: native.amount };
    const q = quote ?? QuoteSchema.safeParse(step.params.quote).data;
    return amountsFromQuote(q as unknown as JsonObject | undefined);
  }

  async function settleSend(step: PlanStep, env_: RunEnv, sent: SendResult): Promise<StepResult> {
    const amounts = accountingFromResult(sent, watched(), payerId(), resolveAsset);
    const receipt: JsonObject = { txStatus: sent.status, amounts, ...(sent.receipt ?? {}) };
    if (!sent.success) {
      const error = `tx_failed: ${sent.status}`;
      await ledger.update(step.idempotencyKey, { status: "failed", txId: sent.txId, receipt, error });
      return StepResultSchema.parse({ stepId: step.id, status: "failed", txId: sent.txId, dryRun: false, error, amounts, receipt });
    }
    await ledger.update(step.idempotencyKey, { status: "settled", txId: sent.txId, receipt });
    lastLiveSettleMs = clock.now();
    await afterSettle(step, env_, sent.txId);
    return StepResultSchema.parse({ stepId: step.id, status: "settled", txId: sent.txId, dryRun: false, amounts, receipt });
  }

  /**
   * `simulate`, retried while the mirror node may not have caught up with a live send that just settled. A step that depends on it can
   * revert there for a reason that is already gone on-chain (measured on testnet: a vault swap simulated 2 s after its `openTake` settled
   * reverted, and the same call simulated a minute later passed). For a step with dependencies, a revert within MIRROR_LAG_MS of the last
   * live settle is retried; outside that window, or for an independent step, the first answer stands.
   */
  async function simulateFresh(tx: TxRequest, fromAddress: string | undefined, step: PlanStep, signal: AbortSignal | undefined): ReturnType<typeof simulate> {
    let sim = await simulate(tx, fromAddress);
    while (!sim.ok && step.dependsOn.length > 0 && sim.error.startsWith("simulation_failed") && lastLiveSettleMs !== undefined && clock.now() - lastLiveSettleMs < MIRROR_LAG_MS) {
      try {
        await clock.sleep(MIRROR_RETRY_MS, signal);
      } catch {
        break;
      }
      sim = await simulate(tx, fromAddress);
    }
    return sim;
  }

  async function uncertain(step: PlanStep, txId: string | undefined, err: unknown): Promise<StepResult> {
    const error = `send_uncertain: ${msg(err)}`;
    await ledger.update(step.idempotencyKey, { status: "submitted", error });
    return StepResultSchema.parse({ stepId: step.id, status: "submitted", txId, dryRun: false, error });
  }

  async function existing(step: PlanStep, fallbackError: string): Promise<StepResult> {
    const row = await ledger.get(step.idempotencyKey);
    return row ? rowToResult(row) : StepResultSchema.parse({ stepId: step.id, status: "failed", dryRun: false, error: fallbackError });
  }

  // --- step execution ----------------------------------------------------------------------------------------------------

  async function runStep(step: PlanStep, env_: RunEnv): Promise<StepResult> {
    if (!step.idempotencyKey) {
      return StepResultSchema.parse({ stepId: step.id, status: "failed", dryRun: env_.dryRun, error: "step has no idempotency key; refusing to run" });
    }
    const claim = await ledger.claim({ takeId: env_.takeId, stepId: step.id, key: step.idempotencyKey, kind: step.kind, dryRun: env_.dryRun });
    if (claim.action === "reuse") return rowToResult(claim.row);
    if (claim.action === "reconcile") return reconcile(step, env_, claim.row);
    try {
      return await execute(step, env_);
    } catch (err) {
      logger.error("step crashed", { step: step.id, error: msg(err) });
      return failStep(step, env_, `internal_error: ${msg(err)}`);
    }
  }

  async function execute(step: PlanStep, env_: RunEnv): Promise<StepResult> {
    const fail = (error: string) => failStep(step, env_, error);
    const deferred: DeferredApproval[] = [];
    const pre = await gateOrDefer("preTool", policyCtx(step, env_), step, env_, deferred);
    if (pre) return fail(pre);

    let quote: Quote | undefined;
    let tx: TxRequest | undefined;
    let native: NativeAction | undefined;
    const adapter = adapterFor(step.venue);
    try {
      if (step.kind === "native") native = parseNative(step);
      else if (step.kind === "evm") {
        quote = await resolveQuote(step, adapter);
        tx = await buildEvm(step, quote, env_.takeId);
      } else {
        if (!adapter?.intent) return fail(`build_failed: venue ${step.venue} has no async intent API on ${network}`);
        quote = await resolveQuote(step, adapter);
      }
    } catch (err) {
      return fail(`build_failed: ${msg(err)}`);
    }

    const ctx = policyCtx(step, env_, { tx, quote });
    const normalized = await gateOrDefer("postNormalize", ctx, step, env_, deferred);
    if (normalized) return fail(normalized);
    const core = await gateOrDefer("postCore", ctx, step, env_, deferred);
    if (core) return fail(core);

    let gas = DEFAULT_GAS;
    let unverified: string | undefined;
    if (tx) {
      // A step that waits for the owner's signature will run from the owner's account: simulate it from there.
      const owner = deferred.length > 0 ? await deps.approvals?.ownerOf?.(env_.takeId) : undefined;
      const sim = await simulateFresh(tx, owner ? toEvmAddress(owner) : undefined, step, env_.signal);
      if (!sim.ok) {
        // A dry run sends nothing, so the balances and allowances that earlier steps would have produced do not exist on chain: a
        // revert of a dependent step cannot be blamed on the step itself. It is recorded as unverified, never as simulated-ok.
        const shortfall = sim.error.startsWith("simulation_failed") ? await fundingShortfall(step, env_) : undefined;
        // An unfunded sender is a funding gap, not a broken step: a dry run reports it and goes on evaluating the rest of the plan.
        if (shortfall && deps.dryRunDependentReverts && env_.dryRun) unverified = `${shortfall} (${sim.error})`;
        else if (!shortfall && deps.dryRunDependentReverts && env_.dryRun && step.dependsOn.length > 0 && sim.error.startsWith("simulation_failed")) {
          unverified = `depends on ${step.dependsOn.join(", ")}, which a dry run does not send: ${sim.error}`;
        } else return fail(shortfall ? `${shortfall} (${sim.error})` : sim.error);
      } else gas = sim.gas;
    }

    if (deferred.length > 0) return awaitApproval(step, env_, deferred, { tx, native, quote, gas });

    if (env_.dryRun) {
      const amounts = simulatedAmounts(step, quote, native);
      const receipt: JsonObject = compact({
        dryRun: true,
        simulated: tx !== undefined && unverified === undefined,
        gasEstimate: tx && unverified === undefined ? gas : undefined,
        simulationUnverified: unverified,
        amounts,
      });
      await ledger.update(step.idempotencyKey, { status: "simulated", receipt, dryRun: true });
      return StepResultSchema.parse({ stepId: step.id, status: "simulated", dryRun: true, amounts, receipt });
    }

    const live = getSender();
    if (step.kind === "asyncIntent") return runIntent(step, env_, adapter!, quote);

    const txId = live.newTransactionId();
    const claimed = await ledger.markSubmitted(step.idempotencyKey, txId);
    if (!claimed) return existing(step, "lost the idempotency race and no row exists");
    try {
      const sent = tx
        ? await live.sendEvm(tx, { gas: bufferedGas(gas), transactionId: txId })
        : await live.sendNative(native!, { transactionId: txId });
      return await settleSend(step, env_, sent);
    } catch (err) {
      return uncertain(step, txId, err);
    }
  }

  // --- scheduled-transaction approvals (N7) ------------------------------------------------------------------------------------

  /**
   * The step needs the owner's approval: hand the built transaction to the approval service, which wraps it in a ScheduleCreate. A dry
   * run records a pending approval and reports the step as simulated; a live run leaves the step `submitted` (awaiting the owner's
   * ScheduleSign). The schedule is the execution, so the step is never sent from here. Without a usable approval service the step
   * fails with the plain needs_approval verdict, as before.
   */
  async function awaitApproval(
    step: PlanStep,
    env_: RunEnv,
    deferred: readonly DeferredApproval[],
    built: { tx?: TxRequest; native?: NativeAction; quote?: Quote; gas: number },
  ): Promise<StepResult> {
    const first = deferred[0]!;
    const action: ScheduledAction = built.tx ? { kind: "evm", tx: built.tx, gas: bufferedGas(built.gas) } : { kind: "native", action: built.native! };
    const amounts = simulatedAmounts(step, built.quote, built.native);
    const reasons = [...new Map(deferred.flatMap((d) => d.reasons).map((r) => [`${r.rule}:${r.message}`, r])).values()];
    let ticket: ApprovalTicket;
    try {
      ticket = await deps.approvals!.request({
        takeId: env_.takeId,
        stepId: step.id,
        idempotencyKey: step.idempotencyKey,
        dryRun: env_.dryRun,
        action,
        stage: deferred[deferred.length - 1]!.stage,
        reasons,
        venue: step.venue,
        stepAction: step.action,
        ...(step.usdValue !== undefined ? { usdValue: step.usdValue } : {}),
        assets: policyCtx(step, env_).assets ?? [],
        amounts,
        ...(env_.plan ? { plan: env_.plan } : {}),
        ...(env_.decision ? { source: "decision" as const, decisionId: env_.decision.id, decision: { action: env_.decision.action, pct: env_.decision.pct, reason: env_.decision.reason, ...(env_.decision.requestId ? { requestId: env_.decision.requestId } : {}) } } : {}),
      });
    } catch (err) {
      if (err instanceof ApprovalUnavailableError) return failStep(step, env_, `${first.error} (approval unavailable: ${err.message})`);
      throw err;
    }
    if (ticket.status === "executed") return settleApproved(step, env_, ticket);
    const receipt: JsonObject = compact({
      dryRun: env_.dryRun ? true : undefined,
      simulated: env_.dryRun && built.tx !== undefined ? true : undefined,
      awaitingApproval: true,
      phase: env_.dryRun ? undefined : "awaiting_approval",
      approvalId: ticket.id,
      scheduleId: ticket.scheduleId,
      approvalExpiresAt: ticket.expiresAt,
      innerTxHash: ticket.innerTxHash,
      amounts,
    });
    if (env_.dryRun) {
      await ledger.update(step.idempotencyKey, { status: "simulated", receipt, dryRun: true });
      return StepResultSchema.parse({ stepId: step.id, status: "simulated", dryRun: true, amounts, receipt });
    }
    const claimed = await ledger.markSubmitted(step.idempotencyKey, undefined, receipt);
    if (!claimed) return existing(step, "lost the idempotency race and no row exists");
    const error = `approval_pending: ${ticket.id} awaits the owner's ScheduleSign (${ticket.scheduleId ?? "no schedule yet"})`;
    await ledger.update(step.idempotencyKey, { status: "submitted", error });
    return StepResultSchema.parse({ stepId: step.id, status: "submitted", dryRun: false, error, receipt });
  }

  /** The schedule executed: the step is settled from the approval (planned amounts), never sent again. */
  async function settleApproved(step: PlanStep, env_: RunEnv, ticket: ApprovalTicket): Promise<StepResult> {
    const amounts = ticket.amounts ?? {};
    const receipt: JsonObject = compact({
      txStatus: "SUCCESS",
      scheduled: true,
      approvalId: ticket.id,
      scheduleId: ticket.scheduleId,
      executedTimestamp: ticket.executedTimestamp,
      amounts,
      amountsSource: "approval",
    });
    await ledger.update(step.idempotencyKey, { status: "settled", receipt, error: null });
    await afterSettle(step, env_, undefined);
    return StepResultSchema.parse({ stepId: step.id, status: "settled", dryRun: false, amounts, receipt });
  }

  /** A step waiting for approval: ask the approval service where it stands. Settled when executed, failed when it can no longer execute. */
  async function reconcileApproval(step: PlanStep, env_: RunEnv, row: ExecutionRow, approvalId: string): Promise<StepResult> {
    if (!deps.approvals) return rowToResult(row);
    let ticket: ApprovalTicket;
    try {
      ticket = await deps.approvals.refresh(approvalId);
    } catch (err) {
      logger.warn("approval refresh failed", { approvalId, error: msg(err) });
      return rowToResult(row);
    }
    if (ticket.status === "pending") return rowToResult(row);
    if (ticket.status === "executed") return settleApproved(step, env_, ticket);
    const error = `approval_${ticket.status}: ${ticket.resolvedReason ?? ticket.status}`;
    const receipt: JsonObject = compact({ approvalId, scheduleId: ticket.scheduleId, approvalStatus: ticket.status });
    await ledger.update(step.idempotencyKey, { status: "failed", receipt, error });
    return StepResultSchema.parse({ stepId: step.id, status: "failed", dryRun: false, error, receipt });
  }

  async function runIntent(step: PlanStep, env_: RunEnv, adapter: VenueAdapter, quote: Quote | undefined): Promise<StepResult> {
    const account = accountAddress();
    if (!account) return failStep(step, env_, "build_failed: no sender account configured");
    const claimed = await ledger.markSubmitted(step.idempotencyKey, undefined, { phase: "submitting" });
    if (!claimed) return existing(step, "lost the idempotency race and no row exists");
    let intentId: string;
    try {
      const submitted = await adapter.intent!.submit({
        network,
        action: step.action,
        account: account as `0x${string}`,
        quote,
        params: { ...step.params, idempotencyKey: step.idempotencyKey },
      });
      intentId = submitted.intentId;
    } catch (err) {
      return failStep(step, env_, `intent_submit_failed: ${msg(err)}`);
    }
    await ledger.update(step.idempotencyKey, { status: "submitted", receipt: { phase: "polling", intentId } });
    return pollIntent(step, env_, adapter, intentId, quote);
  }

  async function pollIntent(step: PlanStep, env_: RunEnv, adapter: VenueAdapter, intentId: string, quote: Quote | undefined): Promise<StepResult> {
    const deadline = clock.now() + poll.timeoutMs;
    let interval = poll.intervalMs;
    for (;;) {
      let status: Awaited<ReturnType<NonNullable<VenueAdapter["intent"]>["status"]>> | undefined;
      try {
        status = await adapter.intent!.status(intentId);
      } catch (err) {
        logger.warn("intent status poll failed", { intentId, error: msg(err) });
      }
      if (status?.state === "settled") {
        // Intents have no Hedera receipt: amounts fall back to the quote floor and say so.
        const amounts = amountsFromQuote(quote as unknown as JsonObject | undefined);
        const receipt: JsonObject = compact({ intentId, txHashes: status.txHashes, amounts, amountsSource: "quote" });
        const txId = status.txHashes?.[0];
        await ledger.update(step.idempotencyKey, { status: "settled", txId, receipt });
        await afterSettle(step, env_, txId);
        return StepResultSchema.parse({ stepId: step.id, status: "settled", txId, dryRun: false, amounts, receipt });
      }
      if (status?.state === "failed") {
        const error = `intent_failed: ${status.detail ?? "unknown"}`;
        await ledger.update(step.idempotencyKey, { status: "failed", receipt: { intentId }, error });
        return StepResultSchema.parse({ stepId: step.id, status: "failed", dryRun: false, error, receipt: { intentId } });
      }
      if (clock.now() >= deadline || env_.signal?.aborted) {
        const error = `intent_pending: ${intentId} not settled yet`;
        await ledger.update(step.idempotencyKey, { status: "submitted", receipt: { phase: "polling", intentId }, error });
        return StepResultSchema.parse({ stepId: step.id, status: "submitted", dryRun: false, error, receipt: { intentId } });
      }
      try {
        await clock.sleep(interval, env_.signal);
      } catch {
        // aborted: the next iteration returns the pending result
      }
      interval = Math.min(interval * 2, poll.maxIntervalMs);
    }
  }

  /** A submitted step whose outcome is unknown: look it up, never send again. */
  async function reconcile(step: PlanStep, env_: RunEnv, row: ExecutionRow): Promise<StepResult> {
    const approvalId = str(row.receipt?.approvalId);
    if (approvalId && row.receipt?.phase === "awaiting_approval") return reconcileApproval(step, env_, row, approvalId);
    if (step.kind === "asyncIntent") {
      const intentId = str(row.receipt?.intentId);
      const adapter = adapterFor(step.venue);
      if (!intentId || !adapter?.intent) {
        return StepResultSchema.parse({
          stepId: step.id,
          status: "submitted",
          dryRun: false,
          error: "intent submission state unknown; refusing to resubmit (reconcile manually)",
        });
      }
      return pollIntent(step, env_, adapter, intentId, QuoteSchema.safeParse(step.params.quote).data);
    }
    if (!row.txId) return rowToResult(row);
    let found: SendResult | undefined;
    try {
      found = await getSender().lookup(row.txId);
    } catch (err) {
      logger.warn("reconcile lookup failed", { txId: row.txId, error: msg(err) });
      return rowToResult(row);
    }
    if (found) return settleSend(step, env_, found);
    const age = txIdAgeSec(row.txId, clock.now());
    if (age !== undefined && age > TX_EXPIRY_SEC) {
      // The transaction ID expired without reaching consensus: it provably never executed, so one fresh attempt is safe.
      await ledger.resetToPending(step.idempotencyKey);
      try {
        return await execute(step, env_);
      } catch (err) {
        return failStep(step, env_, `internal_error: ${msg(err)}`);
      }
    }
    return rowToResult(row);
  }

  /** Several independent native steps as one atomic HIP-551 batch. */
  async function runNativeBatch(steps: readonly PlanStep[], env_: RunEnv): Promise<StepResult[]> {
    if (deps.approvals) {
      // A step that needs the owner's signature cannot ride in an atomic batch: run the group one step at a time (N7).
      let needsOwner = false;
      for (const s of steps) needsOwner ||= await needsScheduling(s, env_);
      if (needsOwner) {
        const out: StepResult[] = [];
        for (const s of steps) {
          const stop = out.find((r) => r.status === "failed" || r.status === "submitted");
          out.push(
            stop
              ? StepResultSchema.parse({ stepId: s.id, status: "skipped", dryRun: env_.dryRun, error: `not run: step ${stop.stepId} did not complete` })
              : await runStep(s, env_),
          );
        }
        return out;
      }
    }
    const live = getSender();
    const results = new Map<string, StepResult>();
    const todo: { step: PlanStep; action: NativeAction }[] = [];
    for (const step of steps) {
      const claim = await ledger.claim({ takeId: env_.takeId, stepId: step.id, key: step.idempotencyKey, kind: step.kind, dryRun: false });
      if (claim.action === "reuse") results.set(step.id, rowToResult(claim.row));
      else if (claim.action === "reconcile") results.set(step.id, await reconcile(step, env_, claim.row));
      else {
        try {
          const pre = await gate("preTool", policyCtx(step, env_));
          const action = parseNative(step);
          const ctx = policyCtx(step, env_);
          const stage = pre ?? (await gate("postNormalize", ctx)) ?? (await gate("postCore", ctx));
          if (stage) results.set(step.id, await failStep(step, env_, stage));
          else todo.push({ step, action });
        } catch (err) {
          results.set(step.id, await failStep(step, env_, `build_failed: ${msg(err)}`));
        }
      }
    }
    const blocked = [...results.values()].find((r) => r.status === "failed" || r.status === "submitted");
    if (blocked && todo.length > 0) {
      for (const t of todo) results.set(t.step.id, await failStep(t.step, env_, `batch_aborted: step ${blocked.stepId} cannot run`));
    } else if (todo.length > 0) {
      const txId = live.newTransactionId();
      const winners: typeof todo = [];
      for (const t of todo) {
        if (await ledger.markSubmitted(t.step.idempotencyKey, txId)) winners.push(t);
        else results.set(t.step.id, await existing(t.step, "lost the idempotency race"));
      }
      if (winners.length > 0) {
        try {
          const sent = await live.sendNativeBatch!(winners.map((w) => w.action), { transactionId: txId });
          for (const w of winners) results.set(w.step.id, await settleSend(w.step, env_, sent));
        } catch (err) {
          for (const w of winners) results.set(w.step.id, await uncertain(w.step, txId, err));
        }
      }
    }
    return steps.map((s) => results.get(s.id)!);
  }

  // --- unwinding (compensation, exit, trim) ------------------------------------------------------------------------------

  function unwindStep(args: {
    takeId: string;
    id: string;
    key: string;
    venue: PlanStep["venue"];
    action: string;
    legId?: string;
    params: JsonObject;
  }): PlanStep {
    const adapter = adapterFor(args.venue);
    return {
      id: args.id,
      kind: adapter?.executionKind ?? "evm",
      venue: args.venue,
      action: args.action,
      params: { ...args.params, needsQuote: true, exit: true },
      dependsOn: [],
      preconditions: [],
      compensation: { action: "none", description: "unwind steps are not compensated", params: {} },
      requiresSimulation: true,
      idempotencyKey: args.key,
      legId: args.legId,
    };
  }

  /** Default compensation: swap what a settled step acquired back to USDC through the step's (or a swap-capable) venue. */
  async function defaultUnwind(step: PlanStep, res: StepResult, env_: RunEnv): Promise<{ ok: boolean; detail?: string }> {
    if (env_.dryRun) return { ok: true, detail: "planned (dry run)" };
    const acquired = Object.entries(res.amounts ?? {})
      .filter(([k]) => k.startsWith("in:"))
      .map(([k, v]) => ({ asset: k.slice(3), amount: BigInt(v) }))
      .filter((a) => a.asset !== "USDC" && a.asset !== "HBAR" && a.amount > 0n);
    if (acquired.length === 0) return { ok: true, detail: "nothing to unwind" };
    const cp = step.compensation.params;
    const venue = (str(cp.venue) as PlanStep["venue"] | undefined) ?? (adapterFor(step.venue)?.actions.includes("swap") ? step.venue : deps.venues.find((v) => v.actions.includes("swap"))?.id);
    if (!venue) return { ok: false, detail: "no swap-capable venue to reroute through" };
    for (const a of acquired) {
      const s = unwindStep({
        takeId: env_.takeId,
        id: `${step.id}:comp:${a.asset}`,
        key: `${step.idempotencyKey}:comp:${a.asset}`,
        venue,
        action: "swap",
        legId: step.legId,
        params: { assetIn: a.asset, assetOut: "USDC", amountIn: a.amount.toString(), slippageBps: num(cp.maxSlippageBps) ?? 100 },
      });
      const r = await runStep(s, { ...env_, exit: true });
      if (r.status !== "settled") return { ok: false, detail: r.error ?? r.status };
    }
    return { ok: true };
  }

  interface SagaOutcome {
    compensated: string[];
    kept: string[];
    compensationFailed: string[];
  }

  /** Runs the compensations of completed steps in reverse order. Funds that are not unwound stay as cash in the vault. */
  async function compensate(done: readonly PlanStep[], results: Map<string, StepResult>, env_: RunEnv): Promise<SagaOutcome> {
    const outcome: SagaOutcome = { compensated: [], kept: [], compensationFailed: [] };
    for (const step of [...done].reverse()) {
      const res = results.get(step.id);
      if (!res || !isDone(res)) continue;
      const action = step.compensation.action;
      if (action === "none") continue;
      const custom = deps.compensators?.[action];
      let ok: boolean;
      let detail: string | undefined;
      if (custom) {
        try {
          ({ ok, detail } = await custom({ takeId: env_.takeId, step, result: res, dryRun: env_.dryRun }));
        } catch (err) {
          ok = false;
          detail = msg(err);
        }
      } else if (action === "rerouteToUsdc" || action === "unwind") {
        ({ ok, detail } = await defaultUnwind(step, res, env_));
      } else {
        outcome.kept.push(step.id);
        continue;
      }
      if (ok) {
        outcome.compensated.push(step.id);
        results.set(step.id, { ...res, status: "compensated" });
        await ledger.update(step.idempotencyKey, { status: "compensated", error: null }).catch(() => undefined);
      } else {
        outcome.compensationFailed.push(step.id);
        logger.warn("compensation failed", { step: step.id, detail });
      }
    }
    return outcome;
  }

  // --- legs --------------------------------------------------------------------------------------------------------------

  async function recordLegAmounts(legAmounts: Map<string, Amounts>, step: PlanStep, res: StepResult, env_: RunEnv): Promise<void> {
    if (!step.legId || res.status !== "settled" || env_.dryRun) return;
    let costUsd: number | undefined = 0;
    for (const [k, v] of Object.entries(res.amounts ?? {})) {
      if (!k.startsWith("out:")) continue;
      const usd = await usdValueOf(pricing, k.slice(4), BigInt(v));
      costUsd = usd === undefined || costUsd === undefined ? undefined : costUsd + usd;
    }
    const cost = costUsd ?? step.usdValue ?? 0;
    const delta: Amounts = { ...(res.amounts ?? {}), [COST_USD_MICROS]: String(Math.round(cost * 1_000_000)) };
    const merged = addAmounts(legAmounts.get(step.legId), delta);
    legAmounts.set(step.legId, merged);
    await updateLeg(db, env_.takeId, step.legId, { status: "executing", entryAmounts: merged });
  }

  // --- reports -----------------------------------------------------------------------------------------------------------

  function report(takeId: string, status: TakeStatus, steps: StepResult[], dryRun: boolean, log: ExecutionReport["hcs"]): ExecutionReport {
    return ExecutionReportSchema.parse({ takeId, status, steps, dryRun, hcs: log });
  }

  async function publishLeg(log: ExecutionReport["hcs"], env_: RunEnv, step: PlanStep, res: StepResult): Promise<void> {
    await publish(
      log,
      env_.dryRun,
      "LEG_EXECUTED",
      env_.takeId,
      compact({
        stepId: step.id,
        legId: step.legId,
        status: res.status === "settled" || res.status === "simulated" ? "settled" : res.status === "failed" ? "failed" : "partial",
        txId: res.txId,
        amounts: res.amounts,
        error: res.error,
      }),
      { txs: res.txId ? [res.txId] : undefined },
    );
  }

  // --- executePlan -------------------------------------------------------------------------------------------------------

  /** Build and policy-check every step that still has to run, before anything is sent, so a deny never leaves a half-done plan. */
  async function preflight(ordered: readonly PlanStep[], env_: RunEnv): Promise<{ step: PlanStep; error: string } | undefined> {
    for (const step of ordered) {
      const row = await ledger.get(step.idempotencyKey);
      if (row && (row.status === "settled" || row.status === "compensated")) continue;
      const pre = await gateOrDefer("preTool", policyCtx(step, env_), step, env_);
      if (pre) return { step, error: pre };
      try {
        let quote: Quote | undefined;
        let tx: TxRequest | undefined;
        if (step.kind === "native") parseNative(step);
        else if (step.kind === "evm") {
          quote = await resolveQuote(step, adapterFor(step.venue));
          tx = await buildEvm(step, quote, env_.takeId);
        } else if (!adapterFor(step.venue)?.intent) return { step, error: `build_failed: venue ${step.venue} has no async intent API on ${network}` };
        else quote = QuoteSchema.safeParse(step.params.quote).data;
        const ctx = policyCtx(step, env_, { tx, quote });
        const error = (await gateOrDefer("postNormalize", ctx, step, env_)) ?? (await gateOrDefer("postCore", ctx, step, env_));
        if (error) return { step, error };
      } catch (err) {
        return { step, error: `build_failed: ${msg(err)}` };
      }
    }
    return undefined;
  }

  // --- TakeVault (S1): open with the committed exit routes, exit through the vault ---------------------------------------------

  const VAULT_OPEN_ID = "vault:open";
  const vaultOpenKey = (takeId: string): string => `${takeId}:${VAULT_OPEN_ID}`;

  function vaultStep(id: string, key: string, action: string, tx: TxRequest, extra: JsonObject = {}): PlanStep {
    return {
      id,
      kind: "evm",
      venue: "vault",
      action,
      params: { tx: tx as unknown as JsonObject, ...extra },
      dependsOn: [],
      preconditions: [],
      compensation: { action: "none", description: "vault calls are not compensated", params: {} },
      requiresSimulation: true,
      idempotencyKey: key,
    };
  }

  /** The vault `openTake` step (committing the legs' exit routes) in front of the plan; vault-routed steps wait for it. No vault: unchanged. */
  async function withVaultOpen(takeId: string, steps: readonly PlanStep[]): Promise<PlanStep[]> {
    const routing = deps.vault;
    if (!routing) return [...steps];
    const exits = exitRoutesForLegs(routing, await loadLegs(db, takeId));
    const calldata = encodeOpenTake(takeId as `0x${string}`, exits);
    const open = vaultStep(VAULT_OPEN_ID, vaultOpenKey(takeId), "openTake", { target: routing.address, calldata, value: "0" });
    return [open, ...steps.map((s) => (s.kind === "evm" && routesThroughVault(routing, s.venue) ? { ...s, dependsOn: [...s.dependsOn, open.id] } : s))];
  }

  /** A take is vault-bound once its `openTake` step has run (settled, or simulated in a dry run). */
  async function vaultBound(takeId: string): Promise<boolean> {
    if (!deps.vault) return false;
    const row = await ledger.get(vaultOpenKey(takeId));
    return row?.status === "settled" || row?.status === "simulated";
  }

  /** First key whose step is not a settled exit that left the take open on-chain (a partial vault exit is retried with a new key). */
  async function vaultExitKey(takeId: string): Promise<string> {
    const base = `${takeId}:exit:vault`;
    for (let n = 0; n < 50; n++) {
      const key = n === 0 ? base : `${base}:r${n}`;
      const row = await ledger.get(key);
      if (!row) return key;
      if (row.status === "simulated") return key;
      if (row.status === "settled" && (await deps.vault?.takeState?.(takeId)) === "exited") return key;
    }
    throw new Error(`too many vault exit attempts for ${takeId}`);
  }

  /** Full exit through `vault.exit`: one call, the committed routes, minOut computed on-chain. Per-leg results share the one step. */
  async function vaultExit(takeId: string, legs: readonly Leg[], source: ExitSource, env_: RunEnv): Promise<{ done: Unwound[]; steps: StepResult[] }> {
    const routing = deps.vault!;
    const key = await vaultExitKey(takeId);
    const calldata = encodeExit(takeId as `0x${string}`, vaultExitReason(source));
    const step = vaultStep(key.slice(takeId.length + 1), key, "exit", { target: routing.address, calldata, value: "0" }, { exit: true });
    const before = await ledger.get(key);
    let res = await runStep(step, env_);
    if (res.status === "settled" && !env_.dryRun) {
      const state = await routing.takeState?.(takeId).catch(() => undefined);
      if (state !== undefined && state !== "exited") {
        res = StepResultSchema.parse({ ...res, status: "failed", error: "vault exit incomplete: a route failed (stale oracle or adapter) and the take is still open on-chain; retry" });
      }
    }
    const fresh = before?.status !== "settled";
    const done = legs.map((leg, i) => ({ legId: leg.id, fresh, result: i === 0 ? res : StepResultSchema.parse({ ...res, amounts: {} }) }));
    return { done, steps: [res] };
  }

  async function executePlanLocked(takeId: string, planInput: Plan, options: ExecutePlanOptions = {}): Promise<ExecutionReport> {
    const plan = PlanSchema.parse(planInput);
    if (plan.takeId !== takeId) throw new Error(`plan is for take ${plan.takeId}, not ${takeId}`);
    if (plan.network !== network) throw new Error(`plan is for ${plan.network} but the executor is bound to ${network}`);
    const ordered = await withVaultOpen(takeId, orderSteps(plan.steps));
    const dryRun = effectiveDryRun(options.dryRun);
    const env_: RunEnv = { takeId, dryRun, signal: options.signal, exit: false, actor: "agent", plan };
    const take = await loadTake(db, takeId);
    if (take.status === "closed" || take.status === "expired") throw new Error(`take ${takeId} is ${take.status}; refusing to execute a plan`);

    const log: ExecutionReport["hcs"] = [];
    if (!options.resume) {
      await publish(log, dryRun, "PLAN", takeId, { steps: plan.steps.length, notionalUsd: plan.notionalUsd }, { hashOf: { plan } });
    }

    const blocked = await preflight(ordered, env_);
    if (blocked) {
      const approval = blocked.error.startsWith("needs_approval");
      const steps = ordered.map((s) =>
        StepResultSchema.parse({
          stepId: s.id,
          status: "skipped",
          dryRun,
          error: s.id === blocked.step.id ? blocked.error : `not run: step ${blocked.step.id} was blocked before execution`,
        }),
      );
      const status: TakeStatus = approval ? "armed" : "rejected";
      if (!dryRun && !approval) await setTakeStatus(db, takeId, status);
      if (!dryRun && !approval) emitStatus(takeId, status);
      return report(takeId, status, steps, dryRun, log);
    }

    const legAmounts = new Map<string, Amounts>();
    for (const leg of await loadLegs(db, takeId)) legAmounts.set(leg.id, { ...(leg.entryAmounts ?? {}) });

    let batching = false;
    if (!dryRun) {
      try {
        batching = typeof getSender().sendNativeBatch === "function";
      } catch (err) {
        logger.warn("no live sender available", { error: msg(err) });
      }
    }
    const results = new Map<string, StepResult>();
    let failure: StepResult | undefined;
    let unresolved: StepResult | undefined;
    const completed: PlanStep[] = [];

    for (const group of groupSteps(ordered, batching)) {
      if (options.signal?.aborted) {
        failure = StepResultSchema.parse({ stepId: group[0]!.id, status: "skipped", dryRun, error: "aborted by caller" });
        results.set(group[0]!.id, failure);
        break;
      }
      let outs: StepResult[];
      try {
        outs = group.length > 1 ? await runNativeBatch(group, env_) : [await runStep(group[0]!, env_)];
      } catch (err) {
        // Infrastructure failure (database, sender): fail closed on the first step of the group.
        outs = group.map((s, i) =>
          StepResultSchema.parse({ stepId: s.id, status: i === 0 ? "failed" : "skipped", dryRun, error: `internal_error: ${msg(err)}` }),
        );
      }
      for (const [i, out] of outs.entries()) {
        const step = group[i]!;
        results.set(step.id, out);
        await publishLeg(log, env_, step, out);
        if (isDone(out)) {
          completed.push(step);
          await recordLegAmounts(legAmounts, step, out, env_);
        }
      }
      failure = outs.find((o) => o.status === "failed");
      unresolved = outs.find((o) => o.status === "submitted");
      if (failure || unresolved) break;
    }

    const stopped = failure ?? unresolved;
    let status: TakeStatus = "open";
    let saga: SagaOutcome | undefined;
    if (stopped) {
      // A step still "submitted" may yet settle, so nothing is unwound; a failed step triggers the compensations in reverse.
      saga = failure ? await compensate(completed, results, env_) : { compensated: [], kept: [], compensationFailed: [] };
      const stillHeld = completed.some((s) => {
        const r = results.get(s.id);
        return isDone(r) && s.compensation.action !== "none";
      });
      status = stillHeld || unresolved || (saga?.compensationFailed.length ?? 0) > 0 ? "partial" : "rejected";
      // Waiting for the owner's signature is not a failure: with nothing settled yet the take stays armed.
      if (!failure && isAwaiting(unresolved) && completed.length === 0) status = "armed";
      await publish(
        log,
        dryRun,
        "LEG_EXECUTED",
        takeId,
        compact({
          stepId: stopped.stepId,
          legId: ordered.find((s) => s.id === stopped.stepId)?.legId,
          status: "partial",
          error: stopped.error,
          failedStep: stopped.stepId,
          compensated: saga.compensated,
          keptAsCash: saga.kept,
          compensationFailed: saga.compensationFailed,
          unresolved: unresolved ? unresolved.stepId : undefined,
          awaitingApproval: isAwaiting(unresolved) ? true : undefined,
        }),
      );
    } else if ([...results.values()].some(isAwaiting)) {
      // Dry run: the plan would pause at the step(s) waiting for the owner's signature.
      status = "armed";
    } else {
      await publish(log, dryRun, "TAKE_OPENED", takeId, { status: "open", steps: plan.steps.length, notionalUsd: plan.notionalUsd }, { hashOf: { plan } });
    }

    if (!dryRun) {
      await finalizeLegs(takeId, ordered, results, legAmounts);
      await setTakeStatus(db, takeId, status);
      emitStatus(takeId, status);
    }
    const steps = ordered.map(
      (s) => results.get(s.id) ?? StepResultSchema.parse({ stepId: s.id, status: "skipped", dryRun, error: "not executed" }),
    );
    return report(takeId, status, steps, dryRun, log);
  }

  async function finalizeLegs(takeId: string, ordered: readonly PlanStep[], results: Map<string, StepResult>, legAmounts: Map<string, Amounts>): Promise<void> {
    const legIds = [...new Set(ordered.map((s) => s.legId).filter((x): x is string => x !== undefined))];
    for (const legId of legIds) {
      const rs = ordered.filter((s) => s.legId === legId).map((s) => results.get(s.id));
      let status: Leg["status"] = "planned";
      if (rs.every((r) => r?.status === "settled")) status = "open";
      else if (rs.some((r) => r?.status === "failed" || r?.status === "compensated")) status = "failed";
      else if (rs.some((r) => r !== undefined)) status = "executing";
      await updateLeg(db, takeId, legId, { status, entryAmounts: legAmounts.get(legId) });
    }
  }

  // --- exit / trim -------------------------------------------------------------------------------------------------------

  /** First unused (or safely re-runnable) key: a step that failed on chain is final, so a retry takes a new suffix. */
  async function freshKey(base: string): Promise<string> {
    for (let n = 0; n < 50; n++) {
      const key = n === 0 ? base : `${base}:r${n}`;
      const row = await ledger.get(key);
      if (!row || !(row.status === "failed" && row.txId)) return key;
    }
    throw new Error(`too many failed attempts for ${base}`);
  }

  interface Unwound {
    legId: string;
    result: StepResult;
    /** False when the step was already settled by an earlier call (its bookkeeping must not be applied twice). */
    fresh: boolean;
  }

  /**
   * Live exits and trims re-read the HTS balance from the mirror node and never sell more than the chain says is there (the ledger
   * can be stale after a manual transfer). A failed read falls back to the ledger amount: it can only be too high, never sell more
   * than the plan acquired. Dry runs and legs without a catalog token id use the ledger amount.
   */
  async function reconcileHeld(leg: Leg, ledgerHeld: bigint, env_: RunEnv): Promise<bigint> {
    if (env_.dryRun || ledgerHeld === 0n || !deps.catalog) return ledgerHeld;
    const asset = deps.catalog.assets.find((a) => a.id === leg.asset);
    const tokenId = asset ? assetTokenId(asset, network) : undefined;
    const account = deps.accounts?.[0] ?? payerId();
    if (!tokenId || !account) return ledgerHeld;
    try {
      const onChain = await mirror.getTokenBalance(account, tokenId);
      if (onChain < ledgerHeld) logger.warn("on-chain balance is below the ledger; unwinding the on-chain amount", { asset: leg.asset, ledger: ledgerHeld.toString(), onChain: onChain.toString() });
      return onChain < ledgerHeld ? onChain : ledgerHeld;
    } catch (err) {
      logger.warn("could not re-read the balance on chain; using the ledger amount", { asset: leg.asset, error: msg(err) });
      return ledgerHeld;
    }
  }

  async function unwindLegs(
    takeId: string,
    legs: readonly Leg[],
    pctBps: number,
    keyBase: (leg: Leg) => string,
    env_: RunEnv,
  ): Promise<Unwound[]> {
    const out: Unwound[] = [];
    for (const leg of legs) {
      const stepId = `${keyBase(leg).slice(takeId.length + 1)}`;
      const held = await reconcileHeld(leg, heldAmount(leg.entryAmounts, leg.asset), env_);
      const route = leg.exitRoute;
      const amount = (held * BigInt(pctBps)) / 10_000n;
      if (amount === 0n) {
        out.push({ legId: leg.id, fresh: false, result: StepResultSchema.parse({ stepId, status: "skipped", dryRun: env_.dryRun, error: "nothing held" }) });
        continue;
      }
      if (!route) {
        out.push({
          legId: leg.id,
          fresh: false,
          result: StepResultSchema.parse({ stepId, status: "failed", dryRun: env_.dryRun, error: "no committed exit route for this leg" }),
        });
        continue;
      }
      const assetOut = route.assets[route.assets.length - 1]!;
      const key = await freshKey(keyBase(leg));
      const step = unwindStep({
        takeId,
        id: key.slice(takeId.length + 1),
        key,
        venue: route.venue,
        action: EXIT_ACTION[leg.action] ?? "swap",
        legId: leg.id,
        params: compact({
          assetIn: leg.asset,
          assetOut: assetOut === leg.asset ? undefined : assetOut,
          amountIn: amount.toString(),
          slippageBps: route.maxSlippageBps,
          exitRoute: route as unknown as JsonObject,
        }),
      });
      const before = await ledger.get(key);
      out.push({ legId: leg.id, fresh: before?.status !== "settled", result: await runStep(step, env_) });
    }
    return out;
  }

  /** Bookkeeping after settled unwinds: proceeds, remaining holding and cost basis (trim) or leg status exited (full exit). */
  async function closeOut(takeId: string, legs: readonly Leg[], done: readonly Unwound[], full: boolean): Promise<void> {
    for (const { legId, result, fresh } of done) {
      if (result.status !== "settled") continue;
      const leg = legs.find((l) => l.id === legId);
      if (!leg) continue;
      // A trim already applied by an earlier call must not shrink the holding twice; a full exit is idempotent (it sets, not adds).
      if (!full && !fresh) continue;
      let proceeds: number | undefined = 0;
      for (const [k, v] of Object.entries(result.amounts ?? {})) {
        if (!k.startsWith("in:")) continue;
        const usd = await usdValueOf(pricing, k.slice(3), BigInt(v));
        proceeds = usd === undefined || proceeds === undefined ? undefined : proceeds + usd;
      }
      const proceedsMicros = proceeds === undefined ? undefined : Math.round(proceeds * 1_000_000);
      const previous = BigInt(leg.entryAmounts?.[EXIT_USD_MICROS] ?? "0");
      let entry: Amounts = { ...(leg.entryAmounts ?? {}) };
      if (proceedsMicros !== undefined) entry[EXIT_USD_MICROS] = (full ? BigInt(proceedsMicros) : previous + BigInt(proceedsMicros)).toString();
      const sold = BigInt(result.amounts?.[`out:${leg.asset}`] ?? "0");
      const held = heldAmount(leg.entryAmounts, leg.asset);
      if (!full && sold > 0n && held > 0n) {
        const remaining = held > sold ? held - sold : 0n;
        const holdKey = BigInt(leg.entryAmounts?.[`in:${leg.asset}`] ?? "0") > 0n ? `in:${leg.asset}` : `out:${leg.asset}`;
        const cost = Number(leg.entryAmounts?.[COST_USD_MICROS] ?? "0");
        entry = { ...entry, [holdKey]: remaining.toString(), [COST_USD_MICROS]: String(Math.round((cost * Number(remaining)) / Number(held))) };
      }
      await updateLeg(db, takeId, legId, { status: full ? "exited" : undefined, entryAmounts: entry });
    }
  }

  const exitOrTrim = (
    takeId: string,
    reason: string,
      source: ExitSource,
    pct: number,
    keyBase: (leg: Leg) => string,
    meta?: DecisionMeta,
    requestId?: string,
    ): Promise<ExecutionReport> => withTakeLock(takeId, () => exitOrTrimLocked(takeId, reason, source, pct, keyBase, meta, requestId));

  async function exitOrTrimLocked(
    takeId: string,
    reason: string,
    source: ExitSource,
    pct: number,
    keyBase: (leg: Leg) => string,
    meta?: DecisionMeta,
    requestId?: string,
  ): Promise<ExecutionReport> {
    const dryRun = effectiveDryRun();
    const take = await loadTake(db, takeId);
    const env_: RunEnv = {
      takeId,
      dryRun,
      exit: true,
      actor: source === "owner" ? "owner" : "agent",
      ...(meta?.ownerApproved ? { decision: { id: meta.ownerApproved.decisionId, action: pct >= 100 ? ("exit" as const) : ("trim" as const), pct, reason, ...(requestId ? { requestId } : {}) } } : {}),
    };
    const log: ExecutionReport["hcs"] = [];
    const rows = await ledger.forTake(takeId);
    const exitSteps = rows.filter((r) => r.stepId.startsWith("exit:") || r.stepId.startsWith("trim:")).map(rowToResult);
    if (pct >= 100 && take.status === "closed") return report(takeId, "closed", exitSteps, dryRun, log);

    const legs = (await loadLegs(db, takeId)).filter((l) => l.status !== "exited" && l.status !== "planned");
    const bps = Math.round(Math.min(100, Math.max(0, pct)) * 100);
    // A vault-bound take exits in one `vault.exit` call (its committed routes); a trim still goes leg by leg through `vault.execute`.
    const vaultOut = pct >= 100 && (await vaultBound(takeId)) ? await vaultExit(takeId, legs, source, env_) : undefined;
    const done = vaultOut?.done ?? (await unwindLegs(takeId, legs, bps, keyBase, env_));
    const steps = vaultOut?.steps ?? done.map((d) => d.result);
    const failed = steps.filter((s) => s.status === "failed" || s.status === "submitted");
    const full = pct >= 100;
    let status: TakeStatus = take.status;
    if (full) status = failed.length === 0 ? "closed" : "partial";
    if (!dryRun) {
      await closeOut(takeId, legs, done, full);
      await setTakeStatus(db, takeId, status);
      emitStatus(takeId, status);
    }
    await publish(
      log,
      dryRun,
      full ? "EXIT" : "TRIM",
      takeId,
      compact({
        reason,
        source,
        pct,
        status,
        failed: failed.length > 0 ? failed.map((f) => f.stepId) : undefined,
        txIds: steps.flatMap((s) => (s.txId ? [s.txId] : [])),
          // Receipt amounts summed over the steps (in:/out:<asset>, base units): the leaderboard (N11) prices the proceeds from them.
          amounts: ((total) => (Object.keys(total).length > 0 ? total : undefined))(steps.reduce<Amounts>((acc, s) => addAmounts(acc, s.amounts), {})),
          ...(meta
            ? {
                conviction: meta.conviction,
              tauTrim: meta.tauTrim,
              tauExit: meta.tauExit,
              findingIds: [...meta.findingIds],
              requestId: full ? undefined : requestId,
            }
          : {}),
      }),
      { txs: steps.flatMap((s) => (s.txId ? [s.txId] : [])), ...(meta ? { hashes: { graph: meta.graphHash as `sha256:${string}` } } : {}) },
    );
    return report(takeId, full ? status : take.status, steps, dryRun, log);
  }

  // --- status / mark to market -------------------------------------------------------------------------------------------

  async function markToMarket(legs: readonly Leg[]): Promise<number | undefined> {
    let pnl = 0;
    let any = false;
    for (const leg of legs) {
      const entry = leg.entryAmounts;
      if (!entry || entry[COST_USD_MICROS] === undefined) continue;
      const cost = Number(entry[COST_USD_MICROS]) / 1_000_000;
      let value: number | undefined;
      if (leg.status === "exited") {
        value = entry[EXIT_USD_MICROS] !== undefined ? Number(entry[EXIT_USD_MICROS]) / 1_000_000 : undefined;
      } else {
        const held = heldAmount(entry, leg.asset);
        value = await usdValueOf(pricing, leg.asset, held);
        if (value === undefined) value = await quoteValue(leg, held);
      }
      if (value === undefined) return undefined;
      pnl += value - cost;
      any = true;
    }
    return any ? pnl : undefined;
  }

  /** Venue-quote fallback when the oracle has no fresh price: value the holding by quoting it into USDC. */
  async function quoteValue(leg: Leg, held: bigint): Promise<number | undefined> {
    const adapter = adapterFor(leg.venue) ?? deps.venues.find((v) => v.actions.includes("swap"));
    if (!adapter || held === 0n) return held === 0n ? 0 : undefined;
    try {
      const q = await adapter.quote({ network, action: "swap", assetIn: leg.asset, assetOut: "USDC", amountIn: held.toString() });
      const dec = deps.catalog?.assets.find((a) => a.id === "USDC")?.decimals ?? 6;
      return Number(q.amountOut) / 10 ** dec;
    } catch {
      return undefined;
    }
  }

  return {
    executePlan: (takeId, plan, options) => withTakeLock(takeId, () => executePlanLocked(takeId, plan, options)),

    exitTake: (takeId, reason, source, meta) => exitOrTrim(takeId, reason, source, 100, (leg) => `${takeId}:exit:${leg.id}`, meta),

    trimTake(takeId, pct, reason, requestId, meta) {
      if (!(pct > 0 && pct <= 100)) throw new RangeError("trim percentage must be in (0, 100]");
      return exitOrTrim(takeId, reason, "agent", pct, (leg) => `${takeId}:trim:${requestId}:${leg.id}`, meta, requestId);
    },

    async status(takeId): Promise<TakeStatusReport> {
      const take = await loadTake(db, takeId);
      const legs = await loadLegs(db, takeId);
      const rows = await ledger.forTake(takeId);
      return TakeStatusReportSchema.parse({
        takeId,
        status: take.status,
        legs,
        steps: rows.map(rowToResult),
        pnlUsd: await markToMarket(legs),
        hcsTopic: take.hcsTopic,
        updatedAt: take.updatedAt,
      });
    },

    upsertLegs: (takeId, legs) => upsertLegs(db, takeId, legs),
  };
}
