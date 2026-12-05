// User order/fill websocket (`wss://ws-subscriptions-clob.polymarket.com/ws/user`). The parser is pure; the connection reconnects with backoff
// and answers the keep-alive. Nothing here sends orders: it only reports what the exchange says about OUR orders.
import { z } from "zod";
import { systemClock } from "../lib/clock.js";
import { createLogger, type Logger } from "../lib/log.js";
import type { Clock, Stoppable } from "../shared/ports.js";
import type { PolySide } from "./types.js";

export type StreamEvent =
  | { kind: "order"; orderId: string; tokenId: string; conditionId: string; side: PolySide; price: number; size: number; matched: number; update: "placement" | "update" | "cancellation" }
  | { kind: "fill"; tradeId: string; orderId: string; tokenId: string; conditionId: string; side: PolySide; size: number; price: number; status: "matched" | "mined" | "confirmed" | "retrying" | "failed"; txHash?: string };

const n = z.coerce.number().finite();
const sideOf = (s: string): PolySide => (s.toLowerCase() === "sell" ? "sell" : "buy");

const OrderMsg = z.object({
  event_type: z.literal("order"),
  id: z.string(),
  market: z.string().default(""),
  asset_id: z.string(),
  side: z.string(),
  price: n,
  original_size: n,
  size_matched: n.default(0),
  type: z.string().default("UPDATE"),
});

const TradeMsg = z.object({
  event_type: z.literal("trade"),
  id: z.string(),
  market: z.string().default(""),
  asset_id: z.string(),
  side: z.string(),
  size: n,
  price: n,
  status: z.string().default("MATCHED"),
  taker_order_id: z.string().optional(),
  transaction_hash: z.string().optional(),
  maker_orders: z
    .array(z.object({ order_id: z.string(), matched_amount: n, price: n, asset_id: z.string().optional(), side: z.string().optional() }).passthrough())
    .default([]),
});

/** Normalizes one websocket frame (a JSON object, an array of them, or "PONG"). Unknown or malformed messages are dropped. */
export function parseUserMessage(raw: unknown): StreamEvent[] {
  let data: unknown = raw;
  if (typeof raw === "string") {
    if (raw === "PONG" || raw === "PING" || raw.length === 0) return [];
    try {
      data = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (Array.isArray(data)) return data.flatMap((d) => parseUserMessage(d));
  if (typeof data !== "object" || data === null) return [];
  const o = OrderMsg.safeParse(data);
  if (o.success) {
    const m = o.data;
    const type = m.type.toUpperCase();
    return [{ kind: "order", orderId: m.id, tokenId: m.asset_id, conditionId: m.market, side: sideOf(m.side), price: m.price, size: m.original_size, matched: m.size_matched, update: type === "PLACEMENT" ? "placement" : type === "CANCELLATION" ? "cancellation" : "update" }];
  }
  const t = TradeMsg.safeParse(data);
  if (!t.success) return [];
  const m = t.data;
  const status = m.status.toLowerCase();
  const normal = (["matched", "mined", "confirmed", "retrying", "failed"] as const).find((s) => s === status) ?? "matched";
  const base = { kind: "fill" as const, tradeId: m.id, status: normal, conditionId: m.market, ...(m.transaction_hash ? { txHash: m.transaction_hash } : {}) };
  const out: StreamEvent[] = [];
  // The taker order filled `size` at the trade price; each maker order filled its matched amount at its own price.
  if (m.taker_order_id) out.push({ ...base, orderId: m.taker_order_id, tokenId: m.asset_id, side: sideOf(m.side), size: m.size, price: m.price });
  for (const mo of m.maker_orders) out.push({ ...base, orderId: mo.order_id, tokenId: mo.asset_id ?? m.asset_id, side: mo.side ? sideOf(mo.side) : sideOf(m.side) === "buy" ? "sell" : "buy", size: mo.matched_amount, price: mo.price });
  return out;
}

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

export interface WebSocketLike {
  send(data: string): void;
  close(): void;
  addEventListener(type: "open" | "message" | "close" | "error", listener: (event: { data?: unknown }) => void): void;
}

export interface UserStreamOptions {
  url: string;
  auth(): Promise<{ apiKey: string; secret: string; passphrase: string }>;
  /** Condition ids to subscribe to; re-read on every (re)connect. */
  markets(): string[] | Promise<string[]>;
  onEvent(event: StreamEvent): void | Promise<void>;
  wsFactory?: (url: string) => WebSocketLike;
  clock?: Clock;
  logger?: Logger;
  pingMs?: number;
  backoffMs?: { base: number; max: number };
}

export interface UserStream extends Stoppable {
  /** Resolves once the first connection is subscribed (tests and the CLI). */
  ready(): Promise<void>;
}

export function startUserStream(options: UserStreamOptions): UserStream {
  const clock = options.clock ?? systemClock;
  const log = options.logger ?? createLogger("polymarket:stream");
  const make = options.wsFactory ?? ((url: string) => new WebSocket(url) as unknown as WebSocketLike);
  const backoff = options.backoffMs ?? { base: 1_000, max: 30_000 };
  const controller = new AbortController();
  let current: WebSocketLike | undefined;
  let resolveReady: () => void = () => undefined;
  const ready = new Promise<void>((r) => (resolveReady = r));

  const run = async (): Promise<void> => {
    let failures = 0;
    while (!controller.signal.aborted) {
      let opened = false;
      try {
        const creds = await options.auth();
        const markets = await options.markets();
        await new Promise<void>((resolve) => {
          const ws = make(options.url);
          current = ws;
          let ping: ReturnType<typeof setInterval> | undefined;
          const finish = (): void => {
            if (ping) clearInterval(ping);
            resolve();
          };
          ws.addEventListener("open", () => {
            opened = true;
            ws.send(JSON.stringify({ auth: creds, markets, type: "user" }));
            ping = setInterval(() => ws.send("PING"), options.pingMs ?? 10_000);
            resolveReady();
          });
          ws.addEventListener("message", (ev) => {
            for (const event of parseUserMessage(typeof ev.data === "string" ? ev.data : String(ev.data ?? ""))) {
              Promise.resolve(options.onEvent(event)).catch((err: unknown) => log.error("stream handler failed", { err: String(err) }));
            }
          });
          ws.addEventListener("error", () => log.warn("stream error"));
          ws.addEventListener("close", finish);
          controller.signal.addEventListener(
            "abort",
            () => {
              try {
                ws.close();
              } catch {
                // already closed
              }
              finish();
            },
            { once: true },
          );
        });
      } catch (err) {
        log.warn("stream connect failed", { err: String(err) });
      }
      if (controller.signal.aborted) return;
      failures = opened ? 0 : failures + 1;
      const wait = Math.min(backoff.max, backoff.base * 2 ** Math.min(failures, 10));
      try {
        await clock.sleep(wait, controller.signal);
      } catch {
        return;
      }
    }
  };
  const loop = run();
  return {
    ready: () => ready,
    async stop() {
      controller.abort();
      await loop.catch(() => undefined);
    },
  };
}
