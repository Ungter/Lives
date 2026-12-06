// HCS audit trail (M6). Entry module: other lanes import from here.
import { agentTopicFor, type Env } from "../config/env.js";
import { createHederaClient } from "../lib/hedera.js";
import type { Db } from "../db/client.js";
import type { Logger } from "../lib/log.js";
import type { HcsPublisher } from "../shared/ports.js";
import type { Network } from "../shared/schemas.js";
import { createHcsPublisher } from "./publisher.js";
import { createSdkTransport } from "./transport.js";

export * from "./envelope.js";
export * from "./reader.js";
export * from "./publisher.js";
export * from "./transport.js";
export * from "./mock.js";

/**
 * Publisher wired from env. Dry-run unless LIVE_TX=1 (then it needs the network's operator credentials).
 * `network` defaults to env.NETWORK.
 */
export function createHcsPublisherFromEnv(env: Env, options: { network?: Network; db?: Db; logger?: Logger } = {}): HcsPublisher {
  const network = options.network ?? env.NETWORK;
  const base = { agentTopicId: agentTopicFor(env, network), db: options.db, logger: options.logger };
  if (!env.LIVE_TX) return createHcsPublisher({ ...base, live: false });
  const ctx = createHederaClient(env, network);
  return createHcsPublisher({ ...base, live: true, transport: createSdkTransport(ctx) });
}
