// Polymarket legs (N12, PROPOSAL 6.19): shared types and ports. Everything that touches the network or a wallet sits behind a port so the
// whole flow (search -> forecast -> edge -> order -> fill -> cancel -> redeem -> sweep) runs against mocks and in dry-run.
import type { HcsPublisher, LlmClient, PolicyEngine } from "../shared/ports.js";

export type PolyOutcome = "yes" | "no";
export type PolySide = "buy" | "sell";

/** A Gamma market reduced to what the agent uses. */
export interface PolyMarket {
  /** Gamma market id: the only identifier the model may choose (schema enum). */
  id: string;
  conditionId: string;
  question: string;
  slug: string;
  description: string;
  /** Empty when the market names no resolution source. */
  resolutionSource: string;
  endDate: string | undefined;
  liquidityUsd: number;
  volumeUsd: number;
  bestBid: number | undefined;
  bestAsk: number | undefined;
  spread: number | undefined;
  yesTokenId: string;
  noTokenId: string;
  negRisk: boolean;
  tickSize: number;
  minOrderSize: number;
  acceptingOrders: boolean;
  closed: boolean;
}

export interface BookLevel {
  price: number;
  size: number;
}

/** CLOB order book of one outcome token. */
export interface PolyBook {
  tokenId: string;
  bids: BookLevel[];
  asks: BookLevel[];
  tickSize: number;
  minOrderSize: number;
  negRisk: boolean;
}

export const bestBid = (book: PolyBook): number | undefined => book.bids.reduce<number | undefined>((m, l) => (m === undefined || l.price > m ? l.price : m), undefined);
export const bestAsk = (book: PolyBook): number | undefined => book.asks.reduce<number | undefined>((m, l) => (m === undefined || l.price < m ? l.price : m), undefined);

export interface PlaceOrderRequest {
  tokenId: string;
  conditionId: string;
  side: PolySide;
  price: number;
  /** Outcome shares. */
  size: number;
  tickSize: number;
  negRisk: boolean;
  /** Never crosses the book as a taker when set. */
  postOnly?: boolean;
}

export interface PlacedOrder {
  /** CLOB order id (0x hash); `dry:<hash>` in dry-run. */
  orderId: string;
  status: "open" | "filled" | "partial" | "rejected";
  filledSize: number;
  tradeIds: string[];
  error?: string;
}

export interface ClobOpenOrder {
  id: string;
  tokenId: string;
  side: PolySide;
  price: number;
  size: number;
  filled: number;
  status: string;
}

/** Public reads: no signer needed. */
export interface ClobReader {
  getBook(tokenId: string): Promise<PolyBook>;
}

/** Signed trading on the CLOB with the session key. Only built when live trading is possible. */
export interface ClobTrader {
  place(request: PlaceOrderRequest): Promise<PlacedOrder>;
  cancel(orderId: string): Promise<void>;
  openOrders(): Promise<ClobOpenOrder[]>;
  /** Settled pUSD collateral balance of the deposit wallet, in USD. */
  collateralUsd(): Promise<number>;
  /** Credentials for the user websocket (`auth` of the subscribe message). */
  streamAuth(): Promise<{ apiKey: string; secret: string; passphrase: string }>;
}

export type ClobPort = ClobReader & { trader?: ClobTrader };

export interface Eligibility {
  eligible: boolean;
  /** "ok", or why not (blocked country, check failed, feature off). */
  reason: string;
  country?: string;
  region?: string;
  checkedAt: number;
}

export interface PolyLogger {
  debug(msg: string, data?: Record<string, unknown>): void;
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}

export interface PolyModelDeps {
  llm: LlmClient;
  /** Reviews market matches (the Skeptic). Default: a devil's-advocate LLM reviewer. Failure rejects. */
  reviewer?: MatchReviewer;
}

export interface MatchReview {
  approve: boolean;
  reasons: string[];
}

export type MatchReviewer = (input: { event: { question: string; side: PolyOutcome }; market: PolyMarket; thesisText: string }) => Promise<MatchReview>;

export type { HcsPublisher, PolicyEngine };

// ---------------------------------------------------------------------------
// Stored rows
// ---------------------------------------------------------------------------

export type PolyOrderStatus = "dry_run" | "open" | "partial" | "filled" | "cancelled" | "rejected" | "replaced";

export interface PolyOrderRow {
  /** Our id: `po_<hash>`; the CLOB id is `clobOrderId`. */
  id: string;
  takeId: string | undefined;
  marketId: string;
  conditionId: string;
  tokenId: string;
  outcome: PolyOutcome;
  question: string;
  side: PolySide;
  price: number;
  size: number;
  filled: number;
  usd: number;
  forecastP: number | undefined;
  edge: number | undefined;
  clobOrderId: string | undefined;
  sessionKey: string | undefined;
  status: PolyOrderStatus;
  dryRun: boolean;
  replaces: string | undefined;
  reason: string | undefined;
  negRisk: boolean;
  createdAt: number;
}

export interface PolyFillRow {
  id: string;
  orderId: string;
  takeId: string | undefined;
  tradeId: string;
  tokenId: string;
  side: PolySide;
  size: number;
  price: number;
  status: string;
  txHash: string | undefined;
}

export interface PolyPositionRow {
  takeId: string;
  tokenId: string;
  marketId: string;
  conditionId: string;
  outcome: PolyOutcome;
  question: string;
  shares: number;
  costUsd: number;
  negRisk: boolean;
  dryRun: boolean;
  status: "open" | "closed" | "redeemed";
  payoutUsd: number | undefined;
}

export type TransferDirection = "out" | "in";
export type TransferStatus = "dry_run" | "pending" | "awaiting_owner" | "settled" | "failed";

export interface BridgeTransferRow {
  id: string;
  /** out = Hedera -> Polymarket (refill), in = Polymarket -> Hedera (sweep). */
  direction: TransferDirection;
  takeId: string | undefined;
  /** USD, 6 dp. */
  usd: number;
  route: "direct" | "via_own";
  sodaxIntentId: string | undefined;
  polymarketBridgeStatus: string | undefined;
  hederaTx: string | undefined;
  polygonTx: string | undefined;
  depositAddress: string | undefined;
  status: TransferStatus;
  dryRun: boolean;
  error: string | undefined;
  detail: Record<string, unknown>;
  createdAt: number;
}

export type LedgerKind = "refill" | "sweep" | "buy_fill" | "sell_fill" | "redeem" | "adjust";

export interface LedgerEntry {
  /** Unique: a replayed event never counts twice. */
  key: string;
  kind: LedgerKind;
  /** Signed USD delta of the settled float. */
  usd: number;
  dryRun: boolean;
  ref?: string;
}

/** Persistence port. `createMemoryPolyStore` for tests and the CLI, `createPgPolyStore` for the services. */
export interface PolyStore {
  insertOrder(row: PolyOrderRow): Promise<void>;
  updateOrder(id: string, patch: Partial<PolyOrderRow>): Promise<PolyOrderRow | undefined>;
  getOrder(id: string): Promise<PolyOrderRow | undefined>;
  getOrderByClobId(clobOrderId: string): Promise<PolyOrderRow | undefined>;
  listOrders(filter?: { takeId?: string; statuses?: readonly PolyOrderStatus[]; sinceMs?: number }): Promise<PolyOrderRow[]>;
  /** True when the fill was new. */
  insertFill(row: PolyFillRow): Promise<boolean>;
  listFills(orderId: string): Promise<PolyFillRow[]>;
  upsertPosition(row: PolyPositionRow): Promise<void>;
  getPosition(takeId: string, tokenId: string): Promise<PolyPositionRow | undefined>;
  listPositions(filter?: { takeId?: string; status?: PolyPositionRow["status"] }): Promise<PolyPositionRow[]>;
  insertTransfer(row: BridgeTransferRow): Promise<void>;
  updateTransfer(id: string, patch: Partial<BridgeTransferRow>): Promise<BridgeTransferRow | undefined>;
  getTransfer(id: string): Promise<BridgeTransferRow | undefined>;
  listTransfers(filter?: { statuses?: readonly TransferStatus[]; direction?: TransferDirection }): Promise<BridgeTransferRow[]>;
  /** False when `entry.key` already exists. */
  addLedger(entry: LedgerEntry): Promise<boolean>;
  /** Sum of the ledger, optionally for one mode: dry-run (paper) and live floats never mix. */
  settledUsd(dryRun: boolean): Promise<number>;
}
