"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, GRAPH_EVENT_KINDS, isDemo, type GraphEvent, type HcsResponse, type TakeView } from "./api";
import { applyEvent, emptyGraph, fromSnapshot, type GraphState } from "./graphState";

export type Connection = "connecting" | "live" | "reconnecting" | "closed" | "demo";

export interface TakeLive {
  take: TakeView | null;
  graph: GraphState;
  thresholds: { tauTrim: number; tauExit: number };
  hcs: HcsResponse | null;
  connection: Connection;
  error: unknown;
  reload(): Promise<void>;
}

/**
 * Loads a take, its graph snapshot and HCS timeline, then keeps them live over EventSource (GET /takes/:id/events?live=1).
 * Events that arrive while the snapshot is loading are buffered and applied after it; application is idempotent.
 */
export function useTakeLive(id: string): TakeLive {
  const [take, setTake] = useState<TakeView | null>(null);
  const [graph, setGraph] = useState<GraphState>(emptyGraph);
  const [thresholds, setThresholds] = useState({ tauTrim: 0.4, tauExit: 0.2 });
  const [hcs, setHcs] = useState<HcsResponse | null>(null);
  const [connection, setConnection] = useState<Connection>("connecting");
  const [error, setError] = useState<unknown>(null);
  const hcsTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const loadTake = useCallback(async () => {
    try {
      setTake(await api.getTake(id));
      setError(null);
    } catch (err) {
      setError(err);
    }
  }, [id]);

  const loadHcs = useCallback(async () => {
    try {
      setHcs(await api.getHcs(id));
    } catch {
      // the timeline is secondary; the take page still works without it
    }
  }, [id]);

  const reload = useCallback(async () => {
    await Promise.all([loadTake(), loadHcs()]);
  }, [loadTake, loadHcs]);

  useEffect(() => {
    let alive = true;
    let snapshotReady = false;
    const buffer: GraphEvent[] = [];

    const scheduleHcs = () => {
      clearTimeout(hcsTimer.current);
      hcsTimer.current = setTimeout(() => void loadHcs(), 400);
    };

    const dispatch = (event: GraphEvent) => {
      if (event.kind === "graph_ops" || event.kind === "conviction") setGraph((g) => applyEvent(g, event));
      else if (event.kind === "take_status") {
        void loadTake();
        scheduleHcs();
      } else if (event.kind === "hcs") scheduleHcs();
    };

    // Connect first, then snapshot: nothing can fall between them.
    const source = new EventSource(`${api.eventsUrl(id)}?live=1`);
    const onMessage = (msg: MessageEvent<string>) => {
      let event: GraphEvent;
      try {
        event = JSON.parse(msg.data) as GraphEvent;
      } catch {
        return;
      }
      if (!snapshotReady) buffer.push(event);
      else dispatch(event);
    };
    for (const kind of GRAPH_EVENT_KINDS) source.addEventListener(kind, onMessage as EventListener);
    source.addEventListener("ready", () => alive && setConnection("live"));
    source.onopen = () => alive && setConnection("live");
    source.onerror = () => alive && setConnection(source.readyState === EventSource.CLOSED ? "closed" : "reconnecting");

    api
      .getTake(id)
      .then((t) => {
        if (!alive) return;
        setTake(t);
        // demo data has no event stream: stop retrying it
        if (isDemo()) {
          source.close();
          setConnection("demo");
        }
      })
      .catch((err) => alive && setError(err));
    api
      .getHcs(id)
      .then((h) => alive && setHcs(h))
      .catch(() => undefined);

    api
      .getGraph(id)
      .then((snap) => {
        if (!alive) return;
        let state = fromSnapshot(snap);
        for (const event of buffer) {
          if (event.kind === "graph_ops" || event.kind === "conviction") state = applyEvent(state, event);
          else dispatch(event);
        }
        buffer.length = 0;
        snapshotReady = true;
        setGraph(state);
        setThresholds(snap.thresholds);
      })
      .catch((err) => alive && setError(err));

    return () => {
      alive = false;
      source.close();
      clearTimeout(hcsTimer.current);
    };
  }, [id, loadTake, loadHcs]);

  return { take, graph, thresholds, hcs, connection, error, reload };
}
