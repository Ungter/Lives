// STUB (lane E, M1/M8 UI backend): replaced by the Hono HTTP API (take intake, graph SSE, timeline, profile).
import type { Hono } from "hono";
import type { Env } from "../config/env.js";
import type { Db } from "../db/client.js";
import type { Logger } from "../lib/log.js";
import type { MirrorClient } from "../lib/mirror.js";
import type { ExecutorPort, GraphEvents, HcsPublisher, LlmClient, Stoppable } from "../shared/ports.js";

export interface ApiDeps {
  env: Env;
  db: Db;
  executor: ExecutorPort;
  events: GraphEvents;
  hcs: HcsPublisher;
  llm: LlmClient;
  mirror: MirrorClient;
  logger?: Logger;
  /** Further collaborators (thesis/planner/memory entry points) are added by lane E and wired by src/services. */
}

export interface ApiServer extends Stoppable {
  port: number;
}

/** Builds the Hono app (no listening). */
export function createApi(deps: ApiDeps): Hono {
  throw new Error(`not implemented: lane E (api) createApi(${Object.keys(deps).length} deps)`);
}

/** Listens on options.port (default 8787) via @hono/node-server. */
export function startApi(deps: ApiDeps, options: { port?: number } = {}): Promise<ApiServer> {
  throw new Error(`not implemented: lane E (api) startApi(${Object.keys(deps).length} deps, ${options.port})`);
}
