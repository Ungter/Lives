import { describe, expect, it } from "vitest";
import type { GraphEvent } from "../shared/schemas.js";
import { createTestApi } from "./testing.js";
import { makeTakeId } from "../shared/ids.js";

interface SseFrame {
  id?: string;
  event?: string;
  data?: string;
}

/** Minimal SSE reader over a fetch Response body. */
function sseReader(res: Response) {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return {
    async next(timeoutMs = 2_000): Promise<SseFrame> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const sep = buffer.indexOf("\n\n");
        if (sep >= 0) {
          const raw = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          const frame: SseFrame = {};
          for (const line of raw.split("\n")) {
            const i = line.indexOf(":");
            if (i <= 0) continue;
            const key = line.slice(0, i) as keyof SseFrame;
            if (key === "id" || key === "event" || key === "data") frame[key] = line.slice(i + 1).trim();
          }
          if (frame.event || frame.data) return frame;
          continue;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error("timed out waiting for an SSE frame");
        const chunk = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out waiting for an SSE frame")), remaining)),
        ]);
        if (chunk.done) throw new Error("stream ended");
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    },
    cancel: () => reader.cancel(),
  };
}

const ts = "2026-01-01T00:00:00.000Z";

/** A stored take with no agent run (a compose run would put its agent_step events on the bus before the test's own). */
async function newTake(t: ReturnType<typeof createTestApi>): Promise<string> {
  const id = makeTakeId();
  await t.repo.ensureUser("default");
  await t.repo.insertTake({ id, userId: "default", text: "HBAR outperforms", network: "testnet", amountUsd: 10, intake: { questions: [], clarifications: [], approval: "none" } });
  return id;
}

describe("GET /takes/:id/events (SSE)", () => {
  it("streams GraphEvents published after the connection, tagged by kind with incrementing ids", async () => {
    const t = createTestApi();
    const id = await newTake(t);
    const res = await t.app.request(`/takes/${id}/events`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const sse = sseReader(res);
    expect((await sse.next()).event).toBe("ready");

    const added: GraphEvent = {
      kind: "graph_ops",
      takeId: id,
      ts,
      ops: [{ op: "add", node: { id: "f1", type: "finding", content: "HBAR +4% on ETF inflow" } }],
      nodes: [{ id: "f1", takeId: id, type: "finding", content: "HBAR +4% on ETF inflow", status: "active", visible: true, parents: [], meta: {} }],
    };
    t.events.publish(id, added);
    t.events.publish(id, { kind: "conviction", takeId: id, ts, value: 0.62, delta: 0.12, findingId: "f1" });
    t.events.publish(id, { kind: "take_status", takeId: id, ts, status: "partial" });

    const f1 = await sse.next();
    const f2 = await sse.next();
    const f3 = await sse.next();
    expect([f1.event, f2.event, f3.event]).toEqual(["graph_ops", "conviction", "take_status"]);
    expect([f1.id, f2.id, f3.id]).toEqual(["1", "2", "3"]);
    expect(JSON.parse(f1.data!)).toEqual(added);
    expect(JSON.parse(f2.data!)).toMatchObject({ value: 0.62, findingId: "f1" });
    await sse.cancel();
  });

  it("does not leak other takes' events, and unsubscribes when the client disconnects", async () => {
    const t = createTestApi();
    const id = await newTake(t);
    const other = `0x${"cd".repeat(32)}`;
    const res = await t.app.request(`/takes/${id}/events`);
    const sse = sseReader(res);
    await sse.next();
    t.events.publish(other, { kind: "take_status", takeId: other, ts, status: "closed" });
    t.events.publish(id, { kind: "hcs", takeId: id, ts, type: "EVIDENCE", topicId: "0.0.1", seq: 4 });
    const frame = await sse.next();
    expect(frame.event).toBe("hcs");
    expect(JSON.parse(frame.data!)).toMatchObject({ takeId: id, seq: 4 });

    let live = 0;
    const subscribe = t.events.subscribe.bind(t.events);
    t.events.subscribe = (takeId, handler) => {
      live += 1;
      const off = subscribe(takeId, handler);
      return () => {
        live -= 1;
        off();
      };
    };
    const res2 = await t.app.request(`/takes/${id}/events`);
    const sse2 = sseReader(res2);
    await sse2.next();
    expect(live).toBe(1);
    await sse2.cancel();
    await new Promise((r) => setTimeout(r, 50));
    expect(live).toBe(0);
    await sse.cancel();
  });

  it("replays events from Last-Event-ID so a reconnecting client resumes without gaps", async () => {
    const t = createTestApi();
    const id = await newTake(t);
    for (const value of [0.5, 0.55, 0.6]) {
      t.events.publish(id, { kind: "conviction", takeId: id, ts, value, delta: 0.05 });
    }
    const res = await t.app.request(`/takes/${id}/events`, { headers: { "last-event-id": "1" } });
    const sse = sseReader(res);
    const ready = await sse.next();
    expect(JSON.parse(ready.data!)).toMatchObject({ since: 1, replayed: 2 });
    const a = await sse.next();
    const b = await sse.next();
    expect([a.id, b.id]).toEqual(["2", "3"]);
    expect([JSON.parse(a.data!).value, JSON.parse(b.data!).value]).toEqual([0.55, 0.6]);
    t.events.publish(id, { kind: "conviction", takeId: id, ts, value: 0.7, delta: 0.1 });
    const c = await sse.next();
    expect(c.id).toBe("4");
    await sse.cancel();
  });

  it("?live=1 starts at the current head: no replay of events a snapshot already contains", async () => {
    const t = createTestApi();
    const id = await newTake(t);
    t.events.publish(id, { kind: "conviction", takeId: id, ts, value: 0.5, delta: 0 });
    t.events.publish(id, { kind: "conviction", takeId: id, ts, value: 0.45, delta: -0.05 });
    const sse = sseReader(await t.app.request(`/takes/${id}/events?live=1`));
    const ready = await sse.next();
    expect(JSON.parse(ready.data!)).toMatchObject({ since: 2, replayed: 0 });
    t.events.publish(id, { kind: "conviction", takeId: id, ts, value: 0.4, delta: -0.05 });
    const next = await sse.next();
    expect(next.id).toBe("3");
    expect(JSON.parse(next.data!).value).toBe(0.4);
    await sse.cancel();
  });

  it("answers 404 for unknown takes and 400 for malformed ids before opening a stream", async () => {
    const t = createTestApi();
    expect((await t.app.request(`/takes/0x${"ab".repeat(32)}/events`)).status).toBe(404);
    expect((await t.app.request("/takes/zzz/events")).status).toBe(400);
  });

  it("sends heartbeats", async () => {
    const t = createTestApi({ overrides: { heartbeatMs: 20 } });
    const id = await newTake(t);
    const sse = sseReader(await t.app.request(`/takes/${id}/events`));
    await sse.next();
    expect((await sse.next()).event).toBe("ping");
    await sse.cancel();
  });
});
