// Float manager (PROPOSAL 6.19 "Float, not per-trade bridging"): keeps the settled pUSD float on Polymarket between POLY_FLOAT_FLOOR_USD and
// POLY_FLOAT_CEILING_USD. Below the floor it refills from Hedera USDC (0.0.456858) -> SODAX swap intent -> USDC on Polygon -> the Polymarket
// deposit address (the Bridge API wraps it into pUSD); above the ceiling, and on a schedule, it sweeps back (Bridge API withdraw -> USDC on
// Polygon -> SODAX -> Hedera). Pending transfers are tracked in bridge_transfers and NEVER count as spendable: trades spend the settled float only.
//   - `planFloat` is pure and is what the fast-check property exercises.
//   - Dry-run (default) settles on paper in the ledger and sends nothing; live needs LIVE_TX=1 and POLYMARKET_ENABLED=1.
//   - SODAX recipient [verify]: route "direct" asks SODAX to deliver to the deposit address, "via_own" to our own Polygon address followed by
//     one USDC transfer. Both are implemented behind POLY_SODAX_ROUTE.
//   - Withdrawing pUSD from the owner's Deposit Wallet needs the OWNER (the Session Key cannot withdraw): the sweep parks as `awaiting_owner`
//     until a WithdrawPort signs it or the owner confirms with `confirmOwnerWithdrawal`.
import { createLogger, type Logger } from "../lib/log.js";
import { sha256Hex } from "../lib/hash.js";
import { systemClock } from "../lib/clock.js";
import type { Clock, HcsPublisher, VenueAdapter } from "../shared/ports.js";
import { bridgeEnvelope } from "./envelopes.js";
import { POLYGON_CHAIN_ID_NUM, SODAX_POLYGON_CHAIN, USDC_POLYGON, type PolyBridgeClient, type PolygonWallet } from "./bridge.js";
import type { BridgeTransferRow, ClobTrader, PolyStore, TransferDirection } from "./types.js";

export interface FloatConfig {
  floorUsd: number;
  ceilingUsd: number;
  /** Smallest transfer (the bridge minimum). */
  minTransferUsd: number;
}

/** A config the manager can keep its promise with: transfers of at least the minimum fit twice between floor and ceiling. */
export function validateFloatConfig(cfg: FloatConfig): string | undefined {
  if (!(cfg.floorUsd >= 0) || !(cfg.ceilingUsd > cfg.floorUsd)) return "the float ceiling must be above the floor";
  if (!(cfg.minTransferUsd > 0)) return "the minimum transfer must be positive";
  if (cfg.ceilingUsd - cfg.floorUsd < 2 * cfg.minTransferUsd) return `ceiling - floor must be at least twice the minimum transfer ($${cfg.minTransferUsd})`;
  return undefined;
}

export interface FloatState {
  /** Settled pUSD on Polymarket. */
  settledUsd: number;
  /** Locked by open buy orders (price x unfilled size). */
  reservedUsd: number;
  /** Refills in flight (not spendable yet). */
  pendingInUsd: number;
  /** Sweeps in flight (already left the settled float or about to). */
  pendingOutUsd: number;
}

export type FloatAction = { kind: "none" } | { kind: "refill"; usd: number } | { kind: "sweep"; usd: number };

export const targetUsd = (cfg: FloatConfig): number => (cfg.floorUsd + cfg.ceilingUsd) / 2;
const cents = (x: number): number => Math.floor(x * 100 + 1e-9) / 100;

/**
 * What to do now. Refill when settled + pending refills - pending sweeps is below the floor (up to the target, never past the ceiling);
 * sweep when settled funds not locked by orders exceed the ceiling, or, on a schedule, exceed the target by a whole transfer.
 */
export function planFloat(state: FloatState, cfg: FloatConfig, options: { scheduled?: boolean } = {}): FloatAction {
  const err = validateFloatConfig(cfg);
  if (err) return { kind: "none" };
  const target = targetUsd(cfg);
  const projected = state.settledUsd + state.pendingInUsd - state.pendingOutUsd;
  if (projected < cfg.floorUsd) {
    const room = cents(cfg.ceilingUsd - projected);
    const want = Math.max(cents(target - projected), cfg.minTransferUsd);
    const usd = Math.min(want, room);
    return usd >= cfg.minTransferUsd ? { kind: "refill", usd } : { kind: "none" };
  }
  const settledAfterPending = state.settledUsd - state.pendingOutUsd;
  const over = settledAfterPending > cfg.ceilingUsd || (options.scheduled === true && settledAfterPending - target >= cfg.minTransferUsd);
  if (over) {
    const usd = Math.min(cents(settledAfterPending - target), cents(Math.max(0, settledAfterPending - state.reservedUsd)));
    return usd >= cfg.minTransferUsd ? { kind: "sweep", usd } : { kind: "none" };
  }
  return { kind: "none" };
}

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------

/** Moves pUSD out of the owner's Deposit Wallet toward `to` (a Bridge API withdraw address). The Session Key cannot, so the default parks. */
export interface WithdrawPort {
  withdraw(request: { amountUsd: number; to: string }): Promise<{ status: "submitted" | "awaiting_owner"; txHash?: string; note?: string }>;
}

export interface FloatManagerDeps {
  store: PolyStore;
  cfg: FloatConfig;
  /** LIVE_TX && POLYMARKET_ENABLED. False: everything settles on paper and nothing is sent. */
  live: boolean;
  sodax?: VenueAdapter;
  bridge: PolyBridgeClient;
  polygon?: PolygonWallet;
  route: "direct" | "via_own";
  /** The owner's Polymarket Deposit Wallet. */
  depositWallet?: string;
  /** EVM address the SODAX intents are placed from (the operator's alias). */
  operatorAddress?: string;
  /** Our Polygon address (via_own hop, withdraw recipient). Default: the polygon wallet's address. */
  ownPolygonAddress?: string;
  withdraw?: WithdrawPort;
  /** Live: the CLOB's own collateral balance reconciles the ledger. */
  trader?: ClobTrader;
  hcs?: HcsPublisher;
  clock?: Clock;
  logger?: Logger;
}

export interface FloatManager {
  state(): Promise<FloatState>;
  /** Plan and execute one action (a transfer is started, not awaited). */
  manage(options?: { scheduled?: boolean }): Promise<{ action: FloatAction; transfer?: BridgeTransferRow }>;
  refill(usd: number, options?: { key?: string; takeId?: string }): Promise<BridgeTransferRow>;
  sweep(usd: number, options?: { key?: string }): Promise<BridgeTransferRow>;
  /** Progresses one in-flight transfer a step. */
  advance(id: string): Promise<BridgeTransferRow | undefined>;
  advanceAll(): Promise<BridgeTransferRow[]>;
  /** The owner withdrew pUSD to the withdraw address themselves. */
  confirmOwnerWithdrawal(id: string, txHash?: string): Promise<BridgeTransferRow | undefined>;
  /** Live: aligns the ledger with the CLOB balance. */
  reconcile(): Promise<number | undefined>;
}

const IN_FLIGHT = ["pending"] as const;
const units6 = (usd: number): bigint => BigInt(Math.round(usd * 1e6));
const usdOf = (units: string | bigint): number => Number(units) / 1e6;
const errMsg = (e: unknown): string => (e instanceof Error ? e.message.slice(0, 240) : String(e).slice(0, 240));

export function createFloatManager(deps: FloatManagerDeps): FloatManager {
  const clock = deps.clock ?? systemClock;
  const log = deps.logger ?? createLogger("polymarket:float");
  const { store, cfg } = deps;
  const ownPolygon = (): string | undefined => deps.ownPolygonAddress ?? deps.polygon?.address;

  async function publish(row: BridgeTransferRow): Promise<void> {
    if (!deps.hcs) return;
    try {
      await deps.hcs.publish(bridgeEnvelope(row, clock.now()));
    } catch (err) {
      log.warn("bridge envelope publish failed", { id: row.id, err: errMsg(err) });
    }
  }

  async function reservedUsd(): Promise<number> {
    const open = await store.listOrders({ statuses: ["open", "partial", "dry_run"] });
    return open.filter((o) => o.side === "buy" && o.dryRun === !deps.live).reduce((s, o) => s + o.price * Math.max(0, o.size - o.filled), 0);
  }

  async function state(): Promise<FloatState> {
    const transfers = await store.listTransfers({ statuses: IN_FLIGHT });
    const live = transfers.filter((t) => !t.dryRun);
    return {
      settledUsd: await store.settledUsd(!deps.live),
      reservedUsd: await reservedUsd(),
      pendingInUsd: live.filter((t) => t.direction === "out").reduce((s, t) => s + t.usd, 0),
      pendingOutUsd: live.filter((t) => t.direction === "in" && t.detail.debited !== true).reduce((s, t) => s + t.usd, 0),
    };
  }

  async function update(id: string, patch: Partial<BridgeTransferRow>): Promise<BridgeTransferRow> {
    const row = await store.updateTransfer(id, patch);
    if (!row) throw new Error(`bridge transfer ${id} vanished`);
    return row;
  }

  function newRow(direction: TransferDirection, usd: number, key: string, takeId?: string): BridgeTransferRow {
    return {
      id: `bt_${sha256Hex(`${direction}:${key}`).slice(0, 20)}`,
      direction,
      takeId,
      usd,
      route: deps.route,
      sodaxIntentId: undefined,
      polymarketBridgeStatus: undefined,
      hederaTx: undefined,
      polygonTx: undefined,
      depositAddress: undefined,
      status: deps.live ? "pending" : "dry_run",
      dryRun: !deps.live,
      error: undefined,
      detail: {},
      createdAt: clock.now(),
    };
  }

  async function guard(direction: TransferDirection, usd: number, key: string, takeId?: string): Promise<{ row?: BridgeTransferRow; existing?: BridgeTransferRow }> {
    if (!(usd >= cfg.minTransferUsd)) throw new RangeError(`transfers start at $${cfg.minTransferUsd}`);
    const row = newRow(direction, usd, key, takeId);
    const existing = await store.getTransfer(row.id);
    if (existing) return { existing };
    // One transfer per direction in flight: a second refill would count the same shortfall twice.
    const busy = (await store.listTransfers({ statuses: [...IN_FLIGHT, "awaiting_owner"], direction })).find((t) => t.dryRun === row.dryRun);
    if (busy) return { existing: busy };
    return { row };
  }

  async function failRow(id: string, error: string): Promise<BridgeTransferRow> {
    const row = await update(id, { status: "failed", error });
    await publish(row);
    return row;
  }

  // --- refill: Hedera USDC -> Polygon -> deposit address ------------------------------------------------------------------------------------

  async function refill(usd: number, options: { key?: string; takeId?: string } = {}): Promise<BridgeTransferRow> {
    const { row, existing } = await guard("out", usd, options.key ?? `${clock.now()}`, options.takeId);
    if (existing) return existing;
    const base = row!;
    if (!deps.sodax) {
      await store.insertTransfer(base);
      return failRow(base.id, "SODAX is not available");
    }
    const amountIn = units6(usd).toString();
    const quote = await deps.sodax.quote({
      network: "mainnet",
      action: "swap",
      assetIn: "USDC",
      amountIn,
      slippageBps: 100,
      params: { dstChain: SODAX_POLYGON_CHAIN, dstToken: USDC_POLYGON, dstSymbol: "USDC" },
    });
    const expectedUsd = Math.min(usd, usdOf(quote.minAmountOut));
    base.detail = { stage: deps.live ? "quoted" : "paper_settled", expectedUsd, quoteOut: quote.amountOut, quoteMin: quote.minAmountOut, route: deps.route };
    await store.insertTransfer(base);

    if (!deps.live) {
      // Paper float: the whole chain settles instantly, nothing is sent and no bridge address is requested.
      await store.addLedger({ key: `refill:${base.id}`, kind: "refill", usd: expectedUsd, dryRun: true, ref: base.id });
      const done = await update(base.id, { depositAddress: deps.depositWallet ?? "(dry run)", detail: { ...base.detail, debited: true } });
      await publish(done);
      return done;
    }

    try {
      if (!deps.depositWallet) throw new Error("POLYMARKET_DEPOSIT_WALLET is not configured");
      if (!deps.operatorAddress) throw new Error("no operator address for the SODAX intent");
      if (!deps.sodax.intent) throw new Error("SODAX has no intent API");
      const depositAddress = await deps.bridge.depositAddress(deps.depositWallet);
      const recipient = deps.route === "direct" ? depositAddress : ownPolygon();
      if (!recipient) throw new Error("via_own route needs a Polygon wallet");
      const { intentId } = await deps.sodax.intent.submit({
        network: "mainnet",
        action: "swap",
        account: deps.operatorAddress as `0x${string}`,
        quote,
        // `dstAddress` is the third-party recipient [verify]: the wallet-bound SODAX gateway must honor it, else the route fails at submit.
        params: { dstAddress: recipient, idempotencyKey: `poly-float:${base.id}` },
      });
      const next = await update(base.id, { depositAddress, sodaxIntentId: intentId, detail: { ...base.detail, stage: "swap_submitted", recipient } });
      await publish(next);
      return next;
    } catch (err) {
      return failRow(base.id, errMsg(err));
    }
  }

  async function advanceRefill(t: BridgeTransferRow): Promise<BridgeTransferRow> {
    const stage = t.detail.stage;
    const expectedUsd = typeof t.detail.expectedUsd === "number" ? t.detail.expectedUsd : t.usd;
    if (stage === "swap_submitted" && t.sodaxIntentId && deps.sodax?.intent) {
      const s = await deps.sodax.intent.status(t.sodaxIntentId);
      if (s.state === "failed") return failRow(t.id, `SODAX intent failed: ${s.detail ?? "unknown"}`);
      if (s.state === "pending") return t;
      const hederaTx = s.txHashes?.[0];
      if (deps.route === "direct") return update(t.id, { ...(hederaTx ? { hederaTx } : {}), detail: { ...t.detail, stage: "bridge_processing" } });
      if (!deps.polygon || !t.depositAddress) return failRow(t.id, "via_own route needs a Polygon wallet and a deposit address");
      const balance = await deps.polygon.usdcBalance();
      const amount = balance < units6(expectedUsd) ? balance : units6(expectedUsd);
      if (amount <= 0n) return update(t.id, { ...(hederaTx ? { hederaTx } : {}), detail: { ...t.detail, stage: "swap_settled_waiting_balance" } });
      const polygonTx = await deps.polygon.transferUsdc(t.depositAddress, amount);
      return update(t.id, { ...(hederaTx ? { hederaTx } : {}), polygonTx, detail: { ...t.detail, stage: "bridge_processing", transferred: amount.toString() } });
    }
    if (stage === "swap_settled_waiting_balance" && deps.polygon && t.depositAddress) {
      const balance = await deps.polygon.usdcBalance();
      if (balance <= 0n) return t;
      const amount = balance < units6(expectedUsd) ? balance : units6(expectedUsd);
      const polygonTx = await deps.polygon.transferUsdc(t.depositAddress, amount);
      return update(t.id, { polygonTx, detail: { ...t.detail, stage: "bridge_processing", transferred: amount.toString() } });
    }
    if (stage === "bridge_processing" && t.depositAddress) {
      const txs = await deps.bridge.status(t.depositAddress);
      const last = txs.at(-1);
      if (!last) return t;
      if (last.status === "FAILED") return failRow(t.id, "Polymarket bridge reported FAILED");
      if (last.status !== "COMPLETED") return update(t.id, { polymarketBridgeStatus: last.status });
      const credited = await store.addLedger({ key: `refill:${t.id}`, kind: "refill", usd: expectedUsd, dryRun: false, ref: t.id });
      if (credited) log.info("float refilled", { id: t.id, usd: expectedUsd });
      const done = await update(t.id, { status: "settled", polymarketBridgeStatus: "COMPLETED", detail: { ...t.detail, stage: "settled" } });
      await publish(done);
      return done;
    }
    return t;
  }

  // --- sweep: pUSD -> USDC on Polygon -> SODAX -> Hedera ------------------------------------------------------------------------------------

  async function sweep(usd: number, options: { key?: string } = {}): Promise<BridgeTransferRow> {
    const { row, existing } = await guard("in", usd, options.key ?? `${clock.now()}`);
    if (existing) return existing;
    const base = row!;
    const s = await state();
    if (usd > s.settledUsd - s.reservedUsd + 1e-9) throw new RangeError(`only $${(s.settledUsd - s.reservedUsd).toFixed(2)} of the float is free to sweep`);
    let quoteMin: string | undefined;
    if (deps.sodax) {
      try {
        const q = await deps.sodax.quote({ network: "mainnet", action: "bridgeIn", assetIn: "USDC", amountIn: units6(usd).toString(), slippageBps: 100, params: { srcChain: SODAX_POLYGON_CHAIN, srcToken: USDC_POLYGON, remoteDecimals: 6, remoteSymbol: "USDC" } });
        quoteMin = q.minAmountOut;
      } catch (err) {
        base.detail = { quoteError: errMsg(err) };
      }
    }
    base.detail = { ...base.detail, stage: deps.live ? "requested" : "paper_settled", ...(quoteMin ? { quoteMin } : {}) };
    await store.insertTransfer(base);

    if (!deps.live) {
      await store.addLedger({ key: `sweep:${base.id}`, kind: "sweep", usd: -usd, dryRun: true, ref: base.id });
      const done = await update(base.id, { detail: { ...base.detail, debited: true } });
      await publish(done);
      return done;
    }
    try {
      const recipient = ownPolygon();
      if (!deps.depositWallet || !recipient) throw new Error("sweeping needs POLYMARKET_DEPOSIT_WALLET and a Polygon address");
      const withdrawAddress = await deps.bridge.withdrawAddress({ wallet: deps.depositWallet, toChainId: POLYGON_CHAIN_ID_NUM, toToken: USDC_POLYGON, recipient });
      const sent = deps.withdraw ? await deps.withdraw.withdraw({ amountUsd: usd, to: withdrawAddress }) : { status: "awaiting_owner" as const, note: "no withdraw signer configured" };
      if (sent.status === "awaiting_owner") {
        const parked = await update(base.id, {
          status: "awaiting_owner",
          depositAddress: withdrawAddress,
          detail: { ...base.detail, stage: "awaiting_owner", instructions: `send $${usd.toFixed(2)} pUSD from the Polymarket Deposit Wallet to ${withdrawAddress}`, ...(sent.note ? { note: sent.note } : {}) },
        });
        await publish(parked);
        return parked;
      }
      return await markWithdrawn(base.id, withdrawAddress, sent.txHash);
    } catch (err) {
      return failRow(base.id, errMsg(err));
    }
  }

  async function markWithdrawn(id: string, withdrawAddress: string, txHash?: string): Promise<BridgeTransferRow> {
    const t = await store.getTransfer(id);
    if (!t) throw new Error(`bridge transfer ${id} not found`);
    await store.addLedger({ key: `sweep:${id}`, kind: "sweep", usd: -t.usd, dryRun: false, ref: id });
    const next = await update(id, { status: "pending", depositAddress: withdrawAddress, ...(txHash ? { polygonTx: txHash } : {}), detail: { ...t.detail, stage: "withdraw_submitted", debited: true } });
    await publish(next);
    return next;
  }

  async function advanceSweep(t: BridgeTransferRow): Promise<BridgeTransferRow> {
    const stage = t.detail.stage;
    if (stage === "withdraw_submitted" && t.depositAddress) {
      const last = (await deps.bridge.status(t.depositAddress)).at(-1);
      if (!last) return t;
      if (last.status === "FAILED") return failRow(t.id, "Polymarket bridge withdraw reported FAILED");
      if (last.status !== "COMPLETED") return update(t.id, { polymarketBridgeStatus: last.status });
      if (!deps.sodax?.intent || !deps.operatorAddress) return failRow(t.id, "no SODAX intent API or operator address to bring the USDC home");
      const q = await deps.sodax.quote({ network: "mainnet", action: "bridgeIn", assetIn: "USDC", amountIn: units6(t.usd).toString(), slippageBps: 100, params: { srcChain: SODAX_POLYGON_CHAIN, srcToken: USDC_POLYGON, remoteDecimals: 6, remoteSymbol: "USDC" } });
      const { intentId } = await deps.sodax.intent.submit({
        network: "mainnet",
        action: "bridgeIn",
        account: deps.operatorAddress as `0x${string}`,
        quote: q,
        // The source address is our own Polygon wallet, which must sign the SODAX deposit; the gateway needs a remote signer for it.
        params: { srcAddress: ownPolygon() ?? "", idempotencyKey: `poly-sweep:${t.id}` },
      });
      return update(t.id, { sodaxIntentId: intentId, polymarketBridgeStatus: "COMPLETED", detail: { ...t.detail, stage: "swap_submitted" } });
    }
    if (stage === "swap_submitted" && t.sodaxIntentId && deps.sodax?.intent) {
      const s = await deps.sodax.intent.status(t.sodaxIntentId);
      if (s.state === "failed") return failRow(t.id, `SODAX intent failed: ${s.detail ?? "unknown"}`);
      if (s.state === "pending") return t;
      const done = await update(t.id, { status: "settled", ...(s.txHashes?.[0] ? { hederaTx: s.txHashes[0] } : {}), detail: { ...t.detail, stage: "settled" } });
      await publish(done);
      return done;
    }
    return t;
  }

  async function advance(id: string): Promise<BridgeTransferRow | undefined> {
    const t = await store.getTransfer(id);
    if (!t || t.dryRun || t.status !== "pending") return t;
    try {
      return t.direction === "out" ? await advanceRefill(t) : await advanceSweep(t);
    } catch (err) {
      log.warn("transfer step failed; will retry", { id, err: errMsg(err) });
      return t;
    }
  }

  return {
    state,
    refill,
    sweep,
    advance,
    async advanceAll() {
      const out: BridgeTransferRow[] = [];
      for (const t of await store.listTransfers({ statuses: IN_FLIGHT })) {
        const next = await advance(t.id);
        if (next) out.push(next);
      }
      return out;
    },
    async confirmOwnerWithdrawal(id, txHash) {
      const t = await store.getTransfer(id);
      if (!t || t.status !== "awaiting_owner" || !t.depositAddress) return undefined;
      return markWithdrawn(id, t.depositAddress, txHash);
    },
    async reconcile() {
      if (!deps.live || !deps.trader) return undefined;
      const onChain = await deps.trader.collateralUsd();
      const ledger = await store.settledUsd(false);
      const reserved = 0;
      const diff = Math.round((onChain - ledger - reserved) * 1e6) / 1e6;
      // Trading proceeds, fees and redemptions land in the balance without a transfer: align the ledger so the float is what the exchange says.
      if (Math.abs(diff) >= 0.01) await store.addLedger({ key: `adjust:${Math.floor(clock.now() / 60_000)}`, kind: "adjust", usd: diff, dryRun: false });
      return onChain;
    },
    async manage(options = {}) {
      await this.reconcile();
      const action = planFloat(await state(), cfg, options);
      if (action.kind === "refill") return { action, transfer: await refill(action.usd) };
      if (action.kind === "sweep") return { action, transfer: await sweep(action.usd) };
      return { action };
    },
  };
}
