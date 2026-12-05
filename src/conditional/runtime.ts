// Composition of the conditional-takes controller over the runtime (shared by the API service and the watcher service).
import { createPgTakeRepo } from "../api/repo.pg.js";
import type { Runtime } from "../services/runtime.js";
import type { EvmAddress } from "../shared/schemas.js";
import { createConditionalTakes, type ConditionalTakes } from "./controller.js";
import { createSodaxLimitOrders } from "./limit-order.js";
import { createPgConditionalStore } from "./store.js";

export function buildConditionalTakes(rt: Runtime): ConditionalTakes {
  const sodax = rt.network === "mainnet" ? rt.venues.find((v) => v.id === "sodax") : undefined;
  return createConditionalTakes({
    repo: createPgTakeRepo(rt.db),
    store: createPgConditionalStore(rt.db),
    network: rt.network,
    catalog: rt.catalog,
    events: rt.events,
    fundingAsset: rt.fundingAsset,
    logger: rt.logger,
    ...(sodax
      ? { limit: createSodaxLimitOrders({ adapter: sodax, catalog: rt.catalog, liveTx: rt.env.LIVE_TX, fundingAsset: rt.fundingAsset, ...(rt.account ? { account: rt.account as EvmAddress } : {}) }) }
      : {}),
  });
}
