// x402 service (N4): the paying client over the runtime (policy engine, db, HCS, oracle prices, operator signer) and the paid-news source
// the market sampler uses. Payments are dry-runs unless LIVE_TX=1; the policy engine's x402 rule (runtime.ts: env caps, allowed origins)
// gates every one.
import { createLogger } from "../lib/log.js";
import { createPaidNewsSource, endpointOrigins, parseEndpoints, type PaidNewsSource } from "../x402/news.js";
import { createX402Client, type X402Client } from "../x402/client.js";
import { createOperatorX402Signer } from "../x402/signer.js";
import type { Runtime } from "./runtime.js";

export interface X402Services {
  client: X402Client;
  /** Present when X402_NEWS_ENDPOINTS is set. */
  news?: PaidNewsSource;
}

export function buildX402(rt: Runtime, options: { fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>; dryRun?: boolean; newsIntervalMs?: number } = {}): X402Services {
  const logger = createLogger("x402");
  let signer;
  try {
    signer = createOperatorX402Signer(rt.env, rt.network);
  } catch (err) {
    logger.warn("x402 signer unavailable; payments stay dry-run", { err: err instanceof Error ? err.message : String(err) });
  }
  const endpoints = parseEndpoints(rt.env.X402_NEWS_ENDPOINTS);
  const client = createX402Client({
    env: rt.env,
    policy: rt.policy,
    db: rt.db,
    hcs: rt.hcs,
    prices: rt.prices,
    network: rt.network,
    ...(signer ? { signer } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.dryRun !== undefined ? { dryRun: options.dryRun } : {}),
    allowedOrigins: endpointOrigins(endpoints),
    logger,
  });
  return {
    client,
    ...(endpoints.length > 0 ? { news: createPaidNewsSource({ client, endpoints, db: rt.db, logger, ...(options.newsIntervalMs !== undefined ? { intervalMs: options.newsIntervalMs } : {}) }) } : {}),
  };
}
