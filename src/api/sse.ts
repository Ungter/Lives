// GET /takes/:id/events: Server-Sent Events stream of GraphEvents (node add/edit/link/remove, conviction, status, HCS).
// The SSE `event:` is the GraphEvent kind and `data:` its JSON. `id:` counts events per connection, starting after Last-Event-ID
// (or ?since=), which is also the `sinceSeq` handed to GraphEvents.replay so a reconnecting client resumes without gaps.
import type { Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { GraphEvent } from "../shared/schemas.js";
import type { GraphEvents } from "../shared/ports.js";

export interface EventRouteDeps {
  events: GraphEvents;
  /** Throws a 404 ApiError when the take does not exist for the caller. */
  loadTake(c: Context, takeId: string): Promise<void>;
  takeIdParam(c: Context): string;
  heartbeatMs: number;
}

/**
 * Resume point: Last-Event-ID (browser auto-reconnect) or ?since=; with ?live=1 and no resume point, start at the current head so a
 * client that loads GET /takes/:id/graph first does not get the whole history replayed on top of the snapshot.
 */
function sinceOf(c: Context, events: GraphEvents, takeId: string): number {
  const raw = c.req.header("last-event-id") ?? c.req.query("since");
  if (raw !== undefined) {
    const n = Number(raw);
    return Number.isInteger(n) && n >= 0 ? n : 0;
  }
  return c.req.query("live") === "1" ? (events.replay?.(takeId, 0)?.length ?? 0) : 0;
}

export function registerEventRoutes(app: Hono, deps: EventRouteDeps): void {
  app.get("/takes/:id/events", async (c) => {
    const takeId = deps.takeIdParam(c);
    await deps.loadTake(c, takeId);
    const since = sinceOf(c, deps.events, takeId);
    c.header("X-Accel-Buffering", "no");

    return streamSSE(c, async (stream) => {
      let seq = since;
      let chain: Promise<void> = Promise.resolve();
      const enqueue = (write: () => Promise<void>) => {
        chain = chain.then(write).catch(() => undefined);
      };
      const send = (event: GraphEvent) => {
        seq += 1;
        const id = String(seq);
        enqueue(() => stream.writeSSE({ id, event: event.kind, data: JSON.stringify(event) }));
      };

      // Replay and subscribe in one synchronous step: no event can fall between them.
      const replayed = deps.events.replay?.(takeId, since) ?? [];
      const unsubscribe = deps.events.subscribe(takeId, (event) => {
        if (event.takeId === takeId) send(event);
      });
      enqueue(() => stream.writeSSE({ event: "ready", data: JSON.stringify({ takeId, since, replayed: replayed.length }), retry: 3_000 }));
      for (const event of replayed) if (event.takeId === takeId) send(event);

      const heartbeat = setInterval(() => enqueue(() => stream.writeSSE({ event: "ping", data: "{}" })), deps.heartbeatMs);
      heartbeat.unref?.();
      await new Promise<void>((resolve) => {
        stream.onAbort(() => {
          clearInterval(heartbeat);
          unsubscribe();
          resolve();
        });
      });
    });
  });
}
