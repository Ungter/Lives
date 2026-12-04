// Graph events: in-process pub/sub per take with replay, plus a Postgres LISTEN/NOTIFY bridge so the API process (SSE) sees events
// published by the agent / watcher process.
import { randomUUID } from "node:crypto";
import type { Db, DbClient } from "../../db/client.js";
import { createLogger, type Logger } from "../../lib/log.js";
import type { GraphEvents, Stoppable, Unsubscribe } from "../../shared/ports.js";
import { GraphEventSchema, GraphNodeSchema, type GraphEvent, type GraphNode } from "../../shared/schemas.js";

export interface GraphEventEntry {
  seq: number;
  event: GraphEvent;
}

/** GraphEvents plus sequence numbers (usable as SSE `id:` / Last-Event-ID). */
export interface GraphEventHub extends GraphEvents {
  replay(takeId: string, sinceSeq?: number): GraphEvent[];
  replayEntries(takeId: string, sinceSeq?: number): GraphEventEntry[];
  lastSeq(takeId: string): number;
}

export interface GraphEventsOptions {
  /** Events kept per take for replay. Default 500. */
  replayLimit?: number;
  logger?: Logger;
}

/** In-memory pub/sub per take. A throwing subscriber never affects the publisher or other subscribers. */
export function createGraphEvents(options: GraphEventsOptions = {}): GraphEventHub {
  const limit = options.replayLimit ?? 500;
  const logger = options.logger ?? createLogger("evidence:events");
  const buffers = new Map<string, GraphEventEntry[]>();
  const seqs = new Map<string, number>();
  const handlers = new Map<string, Set<(event: GraphEvent) => void>>();

  const entries = (takeId: string, sinceSeq = 0) => (buffers.get(takeId) ?? []).filter((e) => e.seq > sinceSeq);
  return {
    publish(takeId, event) {
      const seq = (seqs.get(takeId) ?? 0) + 1;
      seqs.set(takeId, seq);
      const buffer = buffers.get(takeId) ?? [];
      buffer.push({ seq, event });
      if (buffer.length > limit) buffer.splice(0, buffer.length - limit);
      buffers.set(takeId, buffer);
      for (const handler of [...(handlers.get(takeId) ?? [])]) {
        try {
          handler(event);
        } catch (err) {
          logger.warn("graph event handler threw", { takeId, err: String(err) });
        }
      }
    },
    subscribe(takeId, handler) {
      const set = handlers.get(takeId) ?? new Set();
      set.add(handler);
      handlers.set(takeId, set);
      const unsubscribe: Unsubscribe = () => {
        set.delete(handler);
        if (set.size === 0) handlers.delete(takeId);
      };
      return unsubscribe;
    },
    replay: (takeId, sinceSeq) => entries(takeId, sinceSeq).map((e) => e.event),
    replayEntries: entries,
    lastSeq: (takeId) => seqs.get(takeId) ?? 0,
  };
}

// ---------------------------------------------------------------------------
// Postgres LISTEN/NOTIFY bridge
// ---------------------------------------------------------------------------

/** NOTIFY payloads are limited to 8,000 bytes. */
const MAX_PAYLOAD_BYTES = 7_500;
export const GRAPH_EVENTS_CHANNEL = "graph_events";

export interface PgGraphEventsOptions {
  pool: Db;
  channel?: string;
  /** Local hub that receives local and remote events. Default: a new one. */
  hub?: GraphEventHub;
  /** Identifies this process so it ignores its own notifications. */
  instanceId?: string;
  /** Delay before re-establishing a dropped LISTEN connection. Default 2s. */
  reconnectMs?: number;
  logger?: Logger;
}

export interface PgGraphEvents extends GraphEventHub, Stoppable {
  /** Resolves once LISTEN is active. */
  ready(): Promise<void>;
}

interface Wire {
  i: string;
  takeId: string;
  event: unknown;
  /** Node IDs the receiver must load because the payload was too big to carry them. */
  nodeIds?: string[];
}

export function encodeWire(instanceId: string, takeId: string, event: GraphEvent): string {
  let payload = JSON.stringify({ i: instanceId, takeId, event } satisfies Wire);
  if (Buffer.byteLength(payload) <= MAX_PAYLOAD_BYTES || event.kind !== "graph_ops") return payload;
  const slim = { ...event, nodes: [] as GraphNode[] };
  const nodeIds = event.nodes.map((n) => n.id);
  payload = JSON.stringify({ i: instanceId, takeId, event: slim, nodeIds } satisfies Wire);
  if (Buffer.byteLength(payload) <= MAX_PAYLOAD_BYTES) return payload;
  return JSON.stringify({ i: instanceId, takeId, event: { ...slim, ops: [] }, nodeIds } satisfies Wire);
}

/**
 * Publishes locally and via `pg_notify`; delivers other processes' events to local subscribers. Oversized graph_ops events travel
 * without nodes and the receiver reloads them from graph_nodes.
 */
export function createPgGraphEvents(options: PgGraphEventsOptions): PgGraphEvents {
  const { pool, channel = GRAPH_EVENTS_CHANNEL, reconnectMs = 2_000 } = options;
  const logger = options.logger ?? createLogger("evidence:events");
  const hub = options.hub ?? createGraphEvents({ logger });
  const instanceId = options.instanceId ?? randomUUID();
  let stopped = false;
  let listener: DbClient | undefined;
  let retryTimer: NodeJS.Timeout | undefined;
  let readyResolve!: () => void;
  const readyPromise = new Promise<void>((resolve) => (readyResolve = resolve));

  async function deliver(raw: string): Promise<void> {
    let wire: Wire;
    try {
      wire = JSON.parse(raw) as Wire;
    } catch {
      return;
    }
    if (wire.i === instanceId || typeof wire.takeId !== "string") return;
    const parsed = GraphEventSchema.safeParse(wire.event);
    if (!parsed.success) return;
    let event = parsed.data;
    if (wire.nodeIds && event.kind === "graph_ops" && wire.nodeIds.length > 0) {
      try {
        const res = await pool.query(
          "SELECT node_id, type, content, source, status, visible, parents, meta, created_at FROM graph_nodes WHERE take_id = $1 AND node_id = ANY($2::text[])",
          [wire.takeId, wire.nodeIds],
        );
        const nodes = res.rows.map((r) =>
          GraphNodeSchema.parse({
            id: r.node_id,
            takeId: wire.takeId,
            type: r.type,
            content: r.content,
            source: r.source ?? undefined,
            status: r.status,
            visible: r.visible,
            parents: r.parents,
            meta: r.meta ?? {},
            createdAt: (r.created_at as Date).toISOString(),
          }),
        );
        event = { ...event, nodes };
      } catch (err) {
        logger.warn("could not reload nodes for a large graph event", { err: String(err) });
      }
    }
    hub.publish(wire.takeId, event);
  }

  async function connect(): Promise<void> {
    if (stopped) return;
    try {
      const client = await pool.connect();
      if (stopped) {
        client.release();
        return;
      }
      listener = client;
      client.on("notification", (msg) => {
        if (msg.channel === channel && msg.payload) void deliver(msg.payload);
      });
      client.on("error", (err) => {
        logger.warn("graph events listener lost", { err: String(err) });
        drop(true);
      });
      await client.query(`LISTEN ${quoteIdent(channel)}`);
      readyResolve();
    } catch (err) {
      logger.warn("graph events listener failed to start", { err: String(err) });
      drop(true);
    }
  }

  function drop(retry: boolean): void {
    const client = listener;
    listener = undefined;
    if (client) {
      client.removeAllListeners("notification");
      client.removeAllListeners("error");
      client.on("error", () => undefined);
      client.release(true);
    }
    if (retry && !stopped && !retryTimer) {
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        void connect();
      }, reconnectMs);
      retryTimer.unref();
    }
  }

  void connect();

  return {
    ...hub,
    publish(takeId, event) {
      hub.publish(takeId, event);
      pool.query("SELECT pg_notify($1, $2)", [channel, encodeWire(instanceId, takeId, event)]).catch((err: unknown) => {
        logger.warn("graph event notify failed", { err: String(err) });
      });
    },
    ready: () => readyPromise,
    async stop() {
      if (stopped) return;
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      const client = listener;
      if (client) {
        await client.query(`UNLISTEN ${quoteIdent(channel)}`).catch(() => undefined);
      }
      drop(false);
    },
  };
}

function quoteIdent(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(name)) throw new Error(`invalid channel name ${name}`);
  return `"${name}"`;
}
