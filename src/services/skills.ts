// Skills service (N9): the SkillsApi over the runtime. Macro runs go through `executor` (the runtime's, or the evidence-seeding wrapper
// the API uses), which gates every step with the policy engine; they are dry-runs unless LIVE_TX=1.
import { usdValueOf } from "../executor/pricing.js";
import { createLogger } from "../lib/log.js";
import { createSkills, type SkillsApi } from "../skills/index.js";
import type { ExecutorPort } from "../shared/ports.js";
import type { Runtime } from "./runtime.js";

export function buildSkills(rt: Runtime, options: { executor?: ExecutorPort } = {}): SkillsApi {
  return createSkills({
    db: rt.db,
    executor: options.executor ?? rt.executor,
    network: rt.network,
    venues: rt.venues,
    hcs: rt.hcs,
    catalog: rt.catalog,
    fundingAsset: rt.fundingAsset,
    usdOf: (asset, amount) => usdValueOf({ prices: rt.prices, catalog: rt.catalog, nowMs: () => Date.now() }, asset, BigInt(amount)),
    logger: createLogger("skills"),
  });
}
