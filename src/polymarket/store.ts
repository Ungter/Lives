// Polymarket persistence: poly_orders, poly_fills, poly_positions, poly_float_ledger and bridge_transfers (migrations 001 and 035).
import type { Queryable } from "../db/client.js";
import type {
  BridgeTransferRow,
  LedgerEntry,
  PolyFillRow,
  PolyOrderRow,
  PolyOrderStatus,
  PolyPositionRow,
  PolyStore,
  TransferDirection,
  TransferStatus,
} from "./types.js";

export const OPEN_ORDER_STATUSES: readonly PolyOrderStatus[] = ["open", "partial", "dry_run"];

// ---------------------------------------------------------------------------
// Memory
// ---------------------------------------------------------------------------

export function createMemoryPolyStore(): PolyStore {
  const orders = new Map<string, PolyOrderRow>();
  const fills = new Map<string, PolyFillRow>();
  const positions = new Map<string, PolyPositionRow>();
  const transfers = new Map<string, BridgeTransferRow>();
  const ledger = new Map<string, LedgerEntry>();
  return {
    async insertOrder(row) {
      if (orders.has(row.id)) throw new Error(`poly order ${row.id} already exists`);
      orders.set(row.id, { ...row });
    },
    async updateOrder(id, patch) {
      const cur = orders.get(id);
      if (!cur) return undefined;
      const next = { ...cur, ...patch };
      orders.set(id, next);
      return { ...next };
    },
    async getOrder(id) {
      const row = orders.get(id);
      return row ? { ...row } : undefined;
    },
    async getOrderByClobId(clobOrderId) {
      for (const row of orders.values()) if (row.clobOrderId === clobOrderId) return { ...row };
      return undefined;
    },
    async listOrders(filter = {}) {
      return [...orders.values()]
        .filter((o) => (filter.takeId === undefined || o.takeId === filter.takeId) && (!filter.statuses || filter.statuses.includes(o.status)) && (filter.sinceMs === undefined || o.createdAt > filter.sinceMs))
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((o) => ({ ...o }));
    },
    async insertFill(row) {
      if (fills.has(row.id)) return false;
      fills.set(row.id, { ...row });
      return true;
    },
    async listFills(orderId) {
      return [...fills.values()].filter((f) => f.orderId === orderId).map((f) => ({ ...f }));
    },
    async upsertPosition(row) {
      positions.set(`${row.takeId}:${row.tokenId}`, { ...row });
    },
    async getPosition(takeId, tokenId) {
      const row = positions.get(`${takeId}:${tokenId}`);
      return row ? { ...row } : undefined;
    },
    async listPositions(filter = {}) {
      return [...positions.values()].filter((p) => (filter.takeId === undefined || p.takeId === filter.takeId) && (filter.status === undefined || p.status === filter.status)).map((p) => ({ ...p }));
    },
    async insertTransfer(row) {
      if (transfers.has(row.id)) throw new Error(`bridge transfer ${row.id} already exists`);
      transfers.set(row.id, { ...row });
    },
    async updateTransfer(id, patch) {
      const cur = transfers.get(id);
      if (!cur) return undefined;
      const next = { ...cur, ...patch };
      transfers.set(id, next);
      return { ...next };
    },
    async getTransfer(id) {
      const row = transfers.get(id);
      return row ? { ...row } : undefined;
    },
    async listTransfers(filter = {}) {
      return [...transfers.values()]
        .filter((t) => (!filter.statuses || filter.statuses.includes(t.status)) && (filter.direction === undefined || t.direction === filter.direction))
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((t) => ({ ...t }));
    },
    async addLedger(entry) {
      if (ledger.has(entry.key)) return false;
      ledger.set(entry.key, { ...entry });
      return true;
    },
    async settledUsd(dryRun) {
      let total = 0;
      for (const e of ledger.values()) if (e.dryRun === dryRun) total += e.usd;
      return Math.round(total * 1e6) / 1e6;
    },
  };
}

// ---------------------------------------------------------------------------
// Postgres
// ---------------------------------------------------------------------------

interface OrderDb {
  id: string;
  take_id: string | null;
  market_id: string;
  condition_id: string | null;
  token_id: string;
  outcome: "yes" | "no" | null;
  question: string | null;
  side: "buy" | "sell";
  price: string;
  size: string;
  filled: string;
  usd: string | null;
  forecast_p: string | null;
  edge: string | null;
  clob_order_id: string | null;
  session_key: string | null;
  status: PolyOrderStatus;
  dry_run: boolean;
  replaces: string | null;
  reason: string | null;
  neg_risk: boolean;
  created_at: Date;
}

const toNum = (v: string | null): number | undefined => (v === null ? undefined : Number(v));

function orderFromDb(r: OrderDb): PolyOrderRow {
  return {
    id: r.id,
    takeId: r.take_id ?? undefined,
    marketId: r.market_id,
    conditionId: r.condition_id ?? "",
    tokenId: r.token_id,
    outcome: r.outcome ?? "yes",
    question: r.question ?? "",
    side: r.side,
    price: Number(r.price),
    size: Number(r.size),
    filled: Number(r.filled),
    usd: Number(r.usd ?? Number(r.price) * Number(r.size)),
    forecastP: toNum(r.forecast_p),
    edge: toNum(r.edge),
    clobOrderId: r.clob_order_id ?? undefined,
    sessionKey: r.session_key ?? undefined,
    status: r.status,
    dryRun: r.dry_run,
    replaces: r.replaces ?? undefined,
    reason: r.reason ?? undefined,
    negRisk: r.neg_risk,
    createdAt: r.created_at.getTime(),
  };
}

const ORDER_COLUMNS: Record<keyof PolyOrderRow, string> = {
  id: "id",
  takeId: "take_id",
  marketId: "market_id",
  conditionId: "condition_id",
  tokenId: "token_id",
  outcome: "outcome",
  question: "question",
  side: "side",
  price: "price",
  size: "size",
  filled: "filled",
  usd: "usd",
  forecastP: "forecast_p",
  edge: "edge",
  clobOrderId: "clob_order_id",
  sessionKey: "session_key",
  status: "status",
  dryRun: "dry_run",
  replaces: "replaces",
  reason: "reason",
  negRisk: "neg_risk",
  createdAt: "created_at",
};

interface TransferDb {
  id: string;
  direction: TransferDirection;
  take_id: string | null;
  amount: string;
  route: "direct" | "via_own" | null;
  sodax_intent_id: string | null;
  polymarket_bridge_status: string | null;
  hedera_tx: string | null;
  polygon_tx: string | null;
  deposit_address: string | null;
  status: TransferStatus;
  dry_run: boolean;
  error: string | null;
  detail: Record<string, unknown>;
  created_at: Date;
}

function transferFromDb(r: TransferDb): BridgeTransferRow {
  return {
    id: r.id,
    direction: r.direction,
    takeId: r.take_id ?? undefined,
    usd: Number(r.amount),
    route: r.route ?? "via_own",
    sodaxIntentId: r.sodax_intent_id ?? undefined,
    polymarketBridgeStatus: r.polymarket_bridge_status ?? undefined,
    hederaTx: r.hedera_tx ?? undefined,
    polygonTx: r.polygon_tx ?? undefined,
    depositAddress: r.deposit_address ?? undefined,
    status: r.status,
    dryRun: r.dry_run,
    error: r.error ?? undefined,
    detail: r.detail ?? {},
    createdAt: r.created_at.getTime(),
  };
}

const TRANSFER_COLUMNS: Record<keyof BridgeTransferRow, string> = {
  id: "id",
  direction: "direction",
  takeId: "take_id",
  usd: "amount",
  route: "route",
  sodaxIntentId: "sodax_intent_id",
  polymarketBridgeStatus: "polymarket_bridge_status",
  hederaTx: "hedera_tx",
  polygonTx: "polygon_tx",
  depositAddress: "deposit_address",
  status: "status",
  dryRun: "dry_run",
  error: "error",
  detail: "detail",
  createdAt: "created_at",
};

function sqlValue(key: string, value: unknown): unknown {
  if (key === "createdAt" && typeof value === "number") return new Date(value).toISOString();
  if (key === "detail") return JSON.stringify(value ?? {});
  return value === undefined ? null : value;
}

function buildUpdate<T extends object>(table: string, columns: Record<string, string>, id: string, patch: Partial<T>): { sql: string; params: unknown[] } | undefined {
  const sets: string[] = [];
  const params: unknown[] = [id];
  for (const [key, value] of Object.entries(patch)) {
    const column = columns[key];
    if (!column || key === "id") continue;
    params.push(sqlValue(key, value));
    sets.push(`${column} = $${params.length}${column === "detail" ? "::jsonb" : column === "created_at" ? "::timestamptz" : ""}`);
  }
  if (sets.length === 0) return undefined;
  const touch = table === "poly_orders" || table === "bridge_transfers" ? ", updated_at = now()" : "";
  return { sql: `UPDATE ${table} SET ${sets.join(", ")}${touch} WHERE id = $1 RETURNING *`, params };
}

export function createPgPolyStore(db: Queryable): PolyStore {
  async function getOrder(id: string): Promise<PolyOrderRow | undefined> {
    const { rows } = await db.query<OrderDb>("SELECT * FROM poly_orders WHERE id = $1", [id]);
    return rows[0] ? orderFromDb(rows[0]) : undefined;
  }
  async function getTransfer(id: string): Promise<BridgeTransferRow | undefined> {
    const { rows } = await db.query<TransferDb>("SELECT * FROM bridge_transfers WHERE id = $1", [id]);
    return rows[0] ? transferFromDb(rows[0]) : undefined;
  }
  return {
    async insertOrder(o) {
      await db.query(
        `INSERT INTO poly_orders (id, take_id, market_id, condition_id, token_id, outcome, question, side, price, size, filled, usd, forecast_p, edge, clob_order_id,
           session_key, status, dry_run, replaces, reason, neg_risk, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22::timestamptz)`,
        [o.id, o.takeId ?? null, o.marketId, o.conditionId, o.tokenId, o.outcome, o.question, o.side, o.price, o.size, o.filled, o.usd, o.forecastP ?? null, o.edge ?? null, o.clobOrderId ?? null, o.sessionKey ?? null, o.status, o.dryRun, o.replaces ?? null, o.reason ?? null, o.negRisk, new Date(o.createdAt).toISOString()],
      );
    },
    async updateOrder(id, patch) {
      const q = buildUpdate("poly_orders", ORDER_COLUMNS, id, patch);
      if (!q) return getOrder(id);
      const { rows } = await db.query<OrderDb>(q.sql, q.params);
      return rows[0] ? orderFromDb(rows[0]) : undefined;
    },
    getOrder,
    async getOrderByClobId(clobOrderId) {
      const { rows } = await db.query<OrderDb>("SELECT * FROM poly_orders WHERE clob_order_id = $1 LIMIT 1", [clobOrderId]);
      return rows[0] ? orderFromDb(rows[0]) : undefined;
    },
    async listOrders(filter = {}) {
      const params: unknown[] = [];
      const where: string[] = [];
      if (filter.takeId !== undefined) {
        params.push(filter.takeId);
        where.push(`take_id = $${params.length}`);
      }
      if (filter.statuses) {
        params.push([...filter.statuses]);
        where.push(`status = ANY($${params.length}::text[])`);
      }
      if (filter.sinceMs !== undefined) {
        params.push(new Date(filter.sinceMs).toISOString());
        where.push(`created_at > $${params.length}::timestamptz`);
      }
      const { rows } = await db.query<OrderDb>(`SELECT * FROM poly_orders ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at, id`, params);
      return rows.map(orderFromDb);
    },
    async insertFill(f) {
      const { rowCount } = await db.query(
        `INSERT INTO poly_fills (id, order_id, take_id, trade_id, token_id, side, size, price, status, tx_hash) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING`,
        [f.id, f.orderId, f.takeId ?? null, f.tradeId, f.tokenId, f.side, f.size, f.price, f.status, f.txHash ?? null],
      );
      return (rowCount ?? 0) > 0;
    },
    async listFills(orderId) {
      const { rows } = await db.query<{ id: string; order_id: string; take_id: string | null; trade_id: string; token_id: string; side: "buy" | "sell"; size: string; price: string; status: string; tx_hash: string | null }>(
        "SELECT * FROM poly_fills WHERE order_id = $1 ORDER BY created_at, id",
        [orderId],
      );
      return rows.map((r) => ({ id: r.id, orderId: r.order_id, takeId: r.take_id ?? undefined, tradeId: r.trade_id, tokenId: r.token_id, side: r.side, size: Number(r.size), price: Number(r.price), status: r.status, txHash: r.tx_hash ?? undefined }));
    },
    async upsertPosition(p) {
      await db.query(
        `INSERT INTO poly_positions (take_id, token_id, market_id, condition_id, outcome, question, shares, cost_usd, neg_risk, dry_run, status, payout_usd, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, now())
         ON CONFLICT (take_id, token_id) DO UPDATE SET shares = EXCLUDED.shares, cost_usd = EXCLUDED.cost_usd, status = EXCLUDED.status, payout_usd = EXCLUDED.payout_usd, dry_run = EXCLUDED.dry_run, updated_at = now()`,
        [p.takeId, p.tokenId, p.marketId, p.conditionId, p.outcome, p.question, p.shares, p.costUsd, p.negRisk, p.dryRun, p.status, p.payoutUsd ?? null],
      );
    },
    async getPosition(takeId, tokenId) {
      return (await this.listPositions({ takeId })).find((p) => p.tokenId === tokenId);
    },
    async listPositions(filter = {}) {
      const params: unknown[] = [];
      const where: string[] = [];
      if (filter.takeId !== undefined) {
        params.push(filter.takeId);
        where.push(`take_id = $${params.length}`);
      }
      if (filter.status !== undefined) {
        params.push(filter.status);
        where.push(`status = $${params.length}`);
      }
      const { rows } = await db.query<{ take_id: string; token_id: string; market_id: string; condition_id: string; outcome: "yes" | "no"; question: string | null; shares: string; cost_usd: string; neg_risk: boolean; dry_run: boolean; status: "open" | "closed" | "redeemed"; payout_usd: string | null }>(
        `SELECT * FROM poly_positions ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY updated_at, token_id`,
        params,
      );
      return rows.map((r) => ({
        takeId: r.take_id,
        tokenId: r.token_id,
        marketId: r.market_id,
        conditionId: r.condition_id,
        outcome: r.outcome,
        question: r.question ?? "",
        shares: Number(r.shares),
        costUsd: Number(r.cost_usd),
        negRisk: r.neg_risk,
        dryRun: r.dry_run,
        status: r.status,
        payoutUsd: toNum(r.payout_usd),
      }));
    },
    async insertTransfer(t) {
      await db.query(
        `INSERT INTO bridge_transfers (id, direction, take_id, amount, route, sodax_intent_id, polymarket_bridge_status, hedera_tx, polygon_tx, deposit_address, status, dry_run, error, detail, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15::timestamptz)`,
        [t.id, t.direction, t.takeId ?? null, t.usd, t.route, t.sodaxIntentId ?? null, t.polymarketBridgeStatus ?? null, t.hederaTx ?? null, t.polygonTx ?? null, t.depositAddress ?? null, t.status, t.dryRun, t.error ?? null, JSON.stringify(t.detail), new Date(t.createdAt).toISOString()],
      );
    },
    async updateTransfer(id, patch) {
      const q = buildUpdate("bridge_transfers", TRANSFER_COLUMNS, id, patch);
      if (!q) return getTransfer(id);
      const { rows } = await db.query<TransferDb>(q.sql, q.params);
      return rows[0] ? transferFromDb(rows[0]) : undefined;
    },
    getTransfer,
    async listTransfers(filter = {}) {
      const params: unknown[] = [];
      const where: string[] = [];
      if (filter.statuses) {
        params.push([...filter.statuses]);
        where.push(`status = ANY($${params.length}::text[])`);
      }
      if (filter.direction) {
        params.push(filter.direction);
        where.push(`direction = $${params.length}`);
      }
      const { rows } = await db.query<TransferDb>(`SELECT * FROM bridge_transfers ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at, id`, params);
      return rows.map(transferFromDb);
    },
    async addLedger(e) {
      const { rowCount } = await db.query("INSERT INTO poly_float_ledger (key, kind, usd, dry_run, ref) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (key) DO NOTHING", [e.key, e.kind, e.usd, e.dryRun, e.ref ?? null]);
      return (rowCount ?? 0) > 0;
    },
    async settledUsd(dryRun) {
      const { rows } = await db.query<{ total: string }>("SELECT COALESCE(SUM(usd), 0)::text AS total FROM poly_float_ledger WHERE dry_run = $1", [dryRun]);
      return Math.round(Number(rows[0]?.total ?? 0) * 1e6) / 1e6;
    },
  };
}
