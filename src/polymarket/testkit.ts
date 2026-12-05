// Fakes for the Polymarket tests (and the CLI tests): Gamma, CLOB, SODAX, the Bridge API and a Polygon wallet. Not imported by production code.
import { sha256Hex } from "../lib/hash.js";
import type { IntentStatus, VenueAdapter } from "../shared/ports.js";
import { QuoteSchema, type BuildTxRequest, type Quote, type QuoteRequest } from "../shared/schemas.js";
import type { PolyBridgeClient, PolygonWallet } from "./bridge.js";
import type { GammaClient } from "./gamma.js";
import type { BookLevel, ClobOpenOrder, ClobPort, ClobTrader, PlaceOrderRequest, PlacedOrder, PolyBook, PolyMarket } from "./types.js";

export const NOW = Date.UTC(2026, 6, 1, 12, 0, 0);
export const DAY = 86_400_000;
export const TAKE = `0x${"ab".repeat(32)}`;

export function makeMarket(over: Partial<PolyMarket> = {}): PolyMarket {
  const id = over.id ?? "501";
  return {
    id,
    conditionId: `0x${sha256Hex(`cond${id}`)}`,
    question: "Will the SEC approve a spot HBAR ETF by September 30?",
    slug: `hbar-etf-${id}`,
    description: "Resolves YES if the SEC approves a spot HBAR ETF before the end date, per the SEC's published orders.",
    resolutionSource: "https://www.sec.gov/rules-regulations",
    endDate: new Date(NOW + 20 * DAY).toISOString(),
    liquidityUsd: 60_000,
    volumeUsd: 200_000,
    bestBid: 0.4137,
    bestAsk: 0.4313,
    spread: 0.0176,
    yesTokenId: `${id}1`,
    noTokenId: `${id}2`,
    negRisk: false,
    tickSize: 0.01,
    minOrderSize: 5,
    acceptingOrders: true,
    closed: false,
    ...over,
  };
}

export function fakeGamma(markets: PolyMarket[], raw: Record<string, Record<string, unknown>> = {}): GammaClient & { searches: string[]; setRaw(id: string, value: Record<string, unknown>): void } {
  const searches: string[] = [];
  return {
    searches,
    setRaw: (id, value) => void (raw[id] = value),
    async search(query) {
      searches.push(query);
      return markets;
    },
    async getMarket(id) {
      return markets.find((m) => m.id === id);
    },
    async getRaw(id) {
      return raw[id];
    },
  };
}

export const level = (price: number, size = 500): BookLevel => ({ price, size });

export function makeBook(tokenId: string, bid: number | undefined, ask: number | undefined, tick = 0.01): PolyBook {
  return { tokenId, bids: bid === undefined ? [] : [level(bid)], asks: ask === undefined ? [] : [level(ask)], tickSize: tick, minOrderSize: 5, negRisk: false };
}

export interface FakeTrader extends ClobTrader {
  placed: PlaceOrderRequest[];
  cancelled: string[];
  balance: number;
  /** Next place() answers with this status (default open). */
  nextStatus: PlacedOrder["status"];
}

export function fakeTrader(): FakeTrader {
  const t: FakeTrader = {
    placed: [],
    cancelled: [],
    balance: 0,
    nextStatus: "open",
    async place(req) {
      t.placed.push(req);
      if (t.nextStatus === "rejected") return { orderId: "", status: "rejected", filledSize: 0, tradeIds: [], error: "not enough balance" };
      return { orderId: `0x${sha256Hex(`clob${t.placed.length}`)}`, status: t.nextStatus, filledSize: 0, tradeIds: [] };
    },
    async cancel(id) {
      t.cancelled.push(id);
    },
    async openOrders(): Promise<ClobOpenOrder[]> {
      return [];
    },
    async collateralUsd() {
      return t.balance;
    },
    async streamAuth() {
      return { apiKey: "k", secret: "s", passphrase: "p" };
    },
  };
  return t;
}

export function fakeClob(books: Record<string, PolyBook>, trader?: ClobTrader): ClobPort & { reads: string[]; books: Record<string, PolyBook> } {
  const reads: string[] = [];
  return {
    reads,
    books,
    ...(trader ? { trader } : {}),
    async getBook(tokenId) {
      reads.push(tokenId);
      const b = books[tokenId];
      if (!b) throw new Error(`no book for ${tokenId}`);
      return b;
    },
  };
}

export interface FakeSodax extends VenueAdapter {
  quotes: QuoteRequest[];
  submitted: BuildTxRequest[];
  /** Status returned for every intent. */
  state: IntentStatus;
}

export function fakeSodax(options: { out?: number } = {}): FakeSodax {
  const a: FakeSodax = {
    id: "sodax",
    networks: ["mainnet"],
    actions: ["swap", "bridgeIn", "bridgeOut"],
    executionKind: "asyncIntent",
    quotes: [],
    submitted: [],
    state: { state: "pending" },
    async quote(req): Promise<Quote> {
      a.quotes.push(req);
      const out = Math.floor(Number(req.amountIn) * (options.out ?? 0.998));
      return QuoteSchema.parse({ venue: "sodax", action: req.action, assetIn: req.assetIn, assetOut: "USDC", amountIn: req.amountIn, amountOut: String(out), minAmountOut: String(Math.floor(out * 0.99)), priceImpactBps: 1, route: ["USDC"], details: { dstChain: String(req.params?.dstChain ?? "hedera") } });
    },
    async buildTx() {
      throw new Error("async intent only");
    },
    async exitRoute() {
      throw new Error("not used");
    },
    intent: {
      async submit(req) {
        a.submitted.push(req);
        return { intentId: `intent-${a.submitted.length}` };
      },
      async status() {
        return a.state;
      },
    },
  };
  return a;
}

export interface FakeBridge extends PolyBridgeClient {
  status_: Record<string, { status: string; txHash?: string }[]>;
  deposits: string[];
  withdraws: unknown[];
}

export const DEPOSIT_ADDRESS = "0x00000000000000000000000000000000000de705";
export const WITHDRAW_ADDRESS = "0x000000000000000000000000000000000000d1a3";

export function fakeBridge(): FakeBridge {
  const b: FakeBridge = {
    status_: {},
    deposits: [],
    withdraws: [],
    async depositAddress(wallet) {
      b.deposits.push(wallet);
      return DEPOSIT_ADDRESS;
    },
    async supportedAssets() {
      return [{ chainId: "137", symbol: "USDC", address: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", decimals: 6, minCheckoutUsd: 2 }];
    },
    async status(address) {
      return b.status_[address.toLowerCase()] ?? [];
    },
    async withdrawAddress(input) {
      b.withdraws.push(input);
      return WITHDRAW_ADDRESS;
    },
  };
  return b;
}

export const OWN_POLYGON = "0x00000000000000000000000000000000000a0a0a";

export function fakePolygon(balance = 0n): PolygonWallet & { transfers: { to: string; amount: bigint }[]; balance: bigint } {
  const w = {
    address: OWN_POLYGON,
    balance,
    transfers: [] as { to: string; amount: bigint }[],
    async usdcBalance() {
      return w.balance;
    },
    async transferUsdc(to: string, amount: bigint) {
      w.transfers.push({ to, amount });
      w.balance -= amount;
      return `0x${sha256Hex(`polygon${w.transfers.length}`)}`;
    },
  };
  return w;
}
