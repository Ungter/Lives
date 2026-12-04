// Bonzo liquidation monitor: borrower discovery from pool logs, health-factor refresh on price updates and on a timer,
// profit-filtered flash liquidation (dry-run unless LIVE_TX=1).
import { formatUnits, type Address } from "viem";
import {
  bonzoAddresses,
  readAssetPrices,
  readBonzoMarket,
  readTokenBalance,
  readUserAccountData,
  type BonzoMarket,
  type BonzoReserve,
} from "../../flash/bonzo.js";
import type { FlashDeps } from "../../flash/deps.js";
import { executeFlash } from "../../flash/execute.js";
import { MAX_UINT256, WAD, toBaseValue } from "../../flash/math.js";
import { FlashPlanError, planFlash } from "../../flash/plan.js";
import { systemClock } from "../../lib/clock.js";
import type { Db } from "../../db/client.js";
import type { Logger } from "../../lib/log.js";
import type { MirrorClient } from "../../lib/mirror.js";
import type { Clock, PriceSource, Stoppable, Unsubscribe } from "../../shared/ports.js";
import type { FlashRun, PricePair, PriceTick } from "../../shared/schemas.js";
import { BORROW_TOPIC, DEPOSIT_TOPIC, decodeBonzoLog, laterTimestamp } from "./decode.js";
import { DEFAULT_IMPACT_BPS, evaluateLiquidation } from "./profit.js";

export interface LiquidationDeps {
  flash: FlashDeps;
  db: Db;
  mirror: MirrorClient;
  prices: PriceSource;
  /** Minimum profit (base units of the debt asset) a liquidation must clear after premium and price impact. */
  minProfit: string;
  clock?: Clock;
  logger?: Logger;
  /** Health-factor re-read interval for every known borrower. Default 30 s. */
  pollIntervalMs?: number;
  /** Swap impact assumed by the profit pre-filter. Default 100 bps. */
  impactBps?: number;
  /** Do not retry the same borrower sooner than this after an attempt. Default 60 s. */
  cooldownMs?: number;
  slippageBps?: number;
  /** Forces dry-run. By default a run is live only when LIVE_TX=1. */
  dryRun?: boolean;
  /** Safety bound on borrowers refreshed per cycle. Default 200. */
  maxBorrowers?: number;
}

export interface PositionSnapshot {
  borrower: Address;
  collateralBase: bigint;
  debtBase: bigint;
  /** WAD; uint256.max when there is no debt. */
  healthFactorWad: bigint;
}

export type LiquidationOutcome =
  | { status: "healthy" }
  | { status: "cooldown" }
  | { status: "skipped"; reason: string }
  | { status: "attempted"; run: FlashRun };

export interface LiquidationMonitor extends Stoppable {
  /** Reads new Deposit/Borrow logs since the stored cursors; returns the number of borrowers seen in this pass. */
  discover(): Promise<number>;
  /** Re-reads health factors (all known borrowers by default), upserts bonzo_positions. Does not liquidate. */
  refresh(borrowers?: readonly Address[]): Promise<PositionSnapshot[]>;
  /** Handles one price tick: refresh the borrowers exposed to the repriced reserves, then liquidate the underwater ones. */
  onPrice(tick: PriceTick): Promise<LiquidationOutcome[]>;
  /** One full cycle: discover, refresh everyone, liquidate the underwater ones. */
  cycle(): Promise<LiquidationOutcome[]>;
  /** Evaluates a snapshot and, when HF < 1 and the profit filter passes, plans and executes a flash liquidation. */
  handle(snapshot: PositionSnapshot): Promise<LiquidationOutcome>;
  knownBorrowers(): Address[];
}

interface Cursors {
  deposit?: string;
  borrow?: string;
}

const STATE_KEY = (pool: Address) => `bonzo_liquidation_cursors:${pool.toLowerCase()}`;

/** Price pair feeding a reserve: WHBAR is priced by HBAR/USD, every other reserve by <SYMBOL>/USD. */
export function pairForReserve(reserve: Pick<BonzoReserve, "symbol">): PricePair {
  const symbol = reserve.symbol.toUpperCase();
  return `${symbol === "WHBAR" ? "HBAR" : symbol}/USD`;
}

export function startLiquidationMonitor(deps: LiquidationDeps): LiquidationMonitor {
  const clock = deps.clock ?? systemClock;
  const log = deps.logger;
  const flash: FlashDeps = { ...deps.flash, db: deps.flash.db ?? deps.db };
  const pool = bonzoAddresses(deps.flash.env).pool;
  const pollIntervalMs = deps.pollIntervalMs ?? 30_000;
  const cooldownMs = deps.cooldownMs ?? 60_000;
  const maxBorrowers = deps.maxBorrowers ?? 200;
  const minProfit = BigInt(deps.minProfit);

  const borrowers = new Map<Address, Set<Address>>();
  const lastAttempt = new Map<Address, number>();
  let cursors: Cursors = {};
  let cursorsLoaded = false;
  let marketCache: { at: number; market: BonzoMarket } | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  const abort = new AbortController();
  const aborted = new Promise<never>((_, reject) => abort.signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true }));
  aborted.catch(() => undefined);
  let unsubscribe: Unsubscribe | undefined;
  let stopped = false;

  /** Serialises discovery, refreshes and liquidations so ticks and the timer never overlap. */
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => undefined);
    return next;
  };

  async function market(): Promise<BonzoMarket> {
    if (marketCache && clock.now() - marketCache.at < 300_000) return marketCache.market;
    const fresh = await readBonzoMarket(flash);
    marketCache = { at: clock.now(), market: fresh };
    return fresh;
  }

  async function loadCursors(): Promise<void> {
    if (cursorsLoaded) return;
    cursorsLoaded = true;
    try {
      const res = await deps.db.query<{ value: Cursors }>(`SELECT value FROM watcher_state WHERE key = $1`, [STATE_KEY(pool)]);
      if (res.rows[0]) cursors = res.rows[0].value;
    } catch (err) {
      log?.warn("liquidation: could not load cursors", { error: String(err) });
    }
  }

  async function saveCursors(): Promise<void> {
    await deps.db.query(
      `INSERT INTO watcher_state (key, value, updated_at) VALUES ($1, $2::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [STATE_KEY(pool), JSON.stringify(cursors)],
    );
  }

  async function discoverNow(): Promise<number> {
    await loadCursors();
    const seen = new Set<Address>();
    const topics: [keyof Cursors, string][] = [
      ["deposit", DEPOSIT_TOPIC],
      ["borrow", BORROW_TOPIC],
    ];
    for (const [name, topic0] of topics) {
      const logs = await deps.mirror.getContractLogs(pool, { topic0, fromTimestamp: cursors[name], limit: 100, maxPages: 10, order: "asc" });
      for (const entry of logs) {
        cursors[name] = laterTimestamp(cursors[name], entry.timestamp);
        const event = decodeBonzoLog(entry);
        if (!event) continue;
        const reserves = borrowers.get(event.borrower) ?? new Set<Address>();
        reserves.add(event.reserve);
        borrowers.set(event.borrower, reserves);
        seen.add(event.borrower);
      }
    }
    await saveCursors();
    if (seen.size > 0) log?.info("liquidation: borrowers discovered", { count: seen.size, known: borrowers.size });
    return seen.size;
  }

  async function upsert(snapshot: PositionSnapshot): Promise<void> {
    const hf = snapshot.healthFactorWad >= MAX_UINT256 / 2n ? null : formatUnits(snapshot.healthFactorWad, 18);
    await deps.db.query(
      `INSERT INTO bonzo_positions (borrower, network, collateral, debt, health_factor, last_checked)
       VALUES ($1, 'testnet', $2, $3, $4, now())
       ON CONFLICT (network, borrower) DO UPDATE
         SET collateral = EXCLUDED.collateral, debt = EXCLUDED.debt, health_factor = EXCLUDED.health_factor, last_checked = EXCLUDED.last_checked`,
      [snapshot.borrower, snapshot.collateralBase.toString(), snapshot.debtBase.toString(), hf],
    );
  }

  async function refreshNow(list?: readonly Address[]): Promise<PositionSnapshot[]> {
    const targets = (list ?? [...borrowers.keys()]).slice(0, maxBorrowers);
    const out: PositionSnapshot[] = [];
    for (let i = 0; i < targets.length; i += 5) {
      const chunk = targets.slice(i, i + 5);
      const reads = await Promise.all(
        chunk.map(async (borrower): Promise<PositionSnapshot | undefined> => {
          try {
            const data = await readUserAccountData(flash, borrower);
            return { borrower, collateralBase: data.totalCollateralBase, debtBase: data.totalDebtBase, healthFactorWad: data.healthFactor };
          } catch (err) {
            log?.warn("liquidation: health-factor read failed", { borrower, error: String(err) });
            return undefined;
          }
        }),
      );
      for (const snapshot of reads) {
        if (!snapshot) continue;
        await upsert(snapshot);
        out.push(snapshot);
      }
    }
    return out;
  }

  /** The reserve with the largest base value of `kind` for the borrower. */
  async function dominantReserve(
    borrower: Address,
    m: BonzoMarket,
    kind: "debt" | "collateral",
  ): Promise<{ reserve: BonzoReserve; balance: bigint } | undefined> {
    const prices = await readAssetPrices(flash, m.reserves.map((r) => r.address));
    let best: { reserve: BonzoReserve; balance: bigint; value: bigint } | undefined;
    for (const reserve of m.reserves) {
      const token = kind === "debt" ? reserve.variableDebtToken : reserve.aToken;
      const balance = await readTokenBalance(flash, token, borrower);
      if (balance === 0n) continue;
      const value = toBaseValue(balance, prices.get(reserve.address) ?? 0n, reserve.decimals);
      if (!best || value > best.value) best = { reserve, balance, value };
    }
    return best && { reserve: best.reserve, balance: best.balance };
  }

  async function handleNow(snapshot: PositionSnapshot): Promise<LiquidationOutcome> {
    if (snapshot.debtBase === 0n || snapshot.healthFactorWad >= WAD) return { status: "healthy" };
    const last = lastAttempt.get(snapshot.borrower);
    if (last !== undefined && clock.now() - last < cooldownMs) return { status: "cooldown" };
    const m = await market();
    if (m.paused) return { status: "skipped", reason: "pool paused" };
    const debt = await dominantReserve(snapshot.borrower, m, "debt");
    const collateral = await dominantReserve(snapshot.borrower, m, "collateral");
    if (!debt || !collateral) return { status: "skipped", reason: "no variable debt or no collateral found" };
    if (debt.reserve.address === collateral.reserve.address) return { status: "skipped", reason: "single-asset position (nothing to swap)" };

    const decision = evaluateLiquidation({
      userDebt: debt.balance,
      liquidationBonusBps: collateral.reserve.liquidationBonusBps,
      premiumBps: m.premiumBps,
      impactBps: deps.impactBps ?? DEFAULT_IMPACT_BPS,
      minProfit,
    });
    if (!decision.execute) {
      log?.info("liquidation: skipped by profit filter", { borrower: snapshot.borrower, reason: decision.reason });
      return { status: "skipped", reason: decision.reason ?? "unprofitable" };
    }
    lastAttempt.set(snapshot.borrower, clock.now());
    try {
      const plan = await planFlash(flash, {
        strategy: "liquidation",
        assets: [debt.reserve.symbol, collateral.reserve.symbol],
        amount: decision.debtToCover.toString(),
        minProfit: minProfit.toString(),
        slippageBps: deps.slippageBps ?? 100,
        borrower: snapshot.borrower,
      });
      const run = await executeFlash(flash, plan, { dryRun: deps.dryRun });
      log?.info("liquidation: attempted", { borrower: snapshot.borrower, status: run.status, txId: run.txId, profit: run.profit });
      return { status: "attempted", run };
    } catch (err) {
      if (err instanceof FlashPlanError) {
        log?.info("liquidation: plan rejected", { borrower: snapshot.borrower, reason: err.message });
        return { status: "skipped", reason: err.message };
      }
      throw err;
    }
  }

  async function handleAll(snapshots: readonly PositionSnapshot[]): Promise<LiquidationOutcome[]> {
    const out: LiquidationOutcome[] = [];
    for (const snapshot of snapshots) {
      if (snapshot.debtBase === 0n || snapshot.healthFactorWad >= WAD) continue;
      out.push(await handleNow(snapshot));
    }
    return out;
  }

  async function onPriceNow(tick: PriceTick): Promise<LiquidationOutcome[]> {
    const m = await market();
    const affected = new Set(m.reserves.filter((r) => pairForReserve(r) === tick.pair).map((r) => r.address));
    if (affected.size === 0) return [];
    const targets = [...borrowers.entries()]
      // An empty reserve set means "unknown exposure" (e.g. restored after a restart): refresh it to be safe.
      .filter(([, reserves]) => reserves.size === 0 || [...reserves].some((r) => affected.has(r)))
      .map(([borrower]) => borrower);
    return handleAll(await refreshNow(targets));
  }

  async function cycleNow(): Promise<LiquidationOutcome[]> {
    await discoverNow();
    return handleAll(await refreshNow());
  }

  const monitor: LiquidationMonitor = {
    discover: () => serial(discoverNow),
    refresh: (list) => serial(() => refreshNow(list)),
    onPrice: (tick) => serial(() => onPriceNow(tick)),
    cycle: () => serial(cycleNow),
    handle: (snapshot) => serial(() => handleNow(snapshot)),
    knownBorrowers: () => [...borrowers.keys()],
    async stop() {
      if (stopped) return;
      stopped = true;
      abort.abort();
      unsubscribe?.();
      await loop.catch(() => undefined);
      await queue.catch(() => undefined);
    },
  };

  const safe = async <T>(label: string, fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (err) {
      log?.error(`liquidation: ${label} failed`, { error: err instanceof Error ? err.message : String(err) });
      return undefined;
    }
  };

  // Price-driven refreshes: one subscription over the pair of every Bonzo reserve that has a feed.
  void safe("subscribe", async () => {
    const m = await market();
    const pairs = [...new Set(m.reserves.map(pairForReserve))];
    if (stopped) return;
    unsubscribe = deps.prices.subscribe(
      pairs,
      (tick) => void safe("price update", () => monitor.onPrice(tick)),
      (err) => log?.warn("liquidation: price stream error", { error: err.message }),
    );
  });

  // Timer-driven cycle.
  const loop: Promise<void> = (async () => {
    await safe("initial cycle", () => monitor.cycle());
    while (!stopped) {
      try {
        // The injected clock may ignore the signal (test clocks do), so stop() races it explicitly.
        await Promise.race([clock.sleep(pollIntervalMs, abort.signal), aborted]);
      } catch {
        break;
      }
      if (stopped) break;
      await safe("cycle", () => monitor.cycle());
    }
  })();

  return monitor;
}
