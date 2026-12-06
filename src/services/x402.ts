// x402 service (N4): the paying client over the runtime (policy engine, db, HCS, oracle prices, operator signer) and the paid-news source
// the market sampler uses. Payments are dry-runs unless LIVE_TX=1; the policy engine's x402 rule (runtime.ts: env caps, allowed origins)
// gates every one.
//
// One instance per runtime (memoized when built without options): the API's buy_news tool and the watcher's sampler share the client.
import { operatorFor } from "../config/env.js";
import { HBAR_ASSET_ID } from "@x402/hedera";
import { createLogger } from "../lib/log.js";
import { createPaidNewsSource, endpointOrigins, parseEndpoints, type PaidNewsSource } from "../x402/news.js";
import { createX402Client, type X402Client } from "../x402/client.js";
import { createOperatorX402Signer } from "../x402/signer.js";
import type { Runtime } from "./runtime.js";

export interface X402Services {
  client: X402Client;
  /** X402_NEWS_ENDPOINTS, parsed (empty when unset). */
  endpoints: string[];
  /** Present when X402_NEWS_ENDPOINTS is set. */
  news?: PaidNewsSource;
}

export interface BuildX402Options {
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  dryRun?: boolean;
  newsIntervalMs?: number;
}

const shared = new WeakMap<object, X402Services>();

/**
 * The operator's balance of an x402 payment asset from the mirror node ("0.0.0" = HBAR in tinybars), or undefined when it cannot be read:
 * the client then skips offers the operator cannot cover (a seller asking USDC or HBAR is paid in HBAR when no USDC is held).
 */
export function operatorBalanceOf(rt: Pick<Runtime, "env" | "network" | "mirror">): ((assetId: string) => Promise<bigint | undefined>) | undefined {
  const operator = operatorFor(rt.env, rt.network);
  if (!operator) return undefined;
  return async (assetId) => {
    try {
      if (assetId === HBAR_ASSET_ID) return BigInt((await rt.mirror.getAccount(operator.accountId)).balance.balance);
      return await rt.mirror.getTokenBalance(operator.accountId, assetId);
    } catch {
      return undefined;
    }
  };
}

export function buildX402(rt: Runtime, options: BuildX402Options = {}): X402Services {
  const memo = Object.keys(options).length === 0;
  const existing = memo ? shared.get(rt) : undefined;
  if (existing) return existing;
  const built = createX402Services(rt, options);
  if (memo) shared.set(rt, built);
  return built;
}

function createX402Services(rt: Runtime, options: BuildX402Options): X402Services {
  const logger = createLogger("x402");
  let signer;
  try {
    signer = createOperatorX402Signer(rt.env, rt.network);
  } catch (err) {
    logger.warn("x402 signer unavailable; payments stay dry-run", { err: err instanceof Error ? err.message : String(err) });
  }
  const endpoints = parseEndpoints(rt.env.X402_NEWS_ENDPOINTS);
  const balanceOf = operatorBalanceOf(rt);
  const client = createX402Client({
    env: rt.env,
    policy: rt.policy,
    db: rt.db,
    hcs: rt.hcs,
    prices: rt.prices,
    network: rt.network,
    ...(signer ? { signer } : {}),
    ...(balanceOf ? { balanceOf } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.dryRun !== undefined ? { dryRun: options.dryRun } : {}),
    allowedOrigins: endpointOrigins(endpoints),
    logger,
  });
  return {
    client,
    endpoints,
    ...(endpoints.length > 0 ? { news: createPaidNewsSource({ client, endpoints, db: rt.db, logger, ...(options.newsIntervalMs !== undefined ? { intervalMs: options.newsIntervalMs } : {}) }) } : {}),
  };
}
