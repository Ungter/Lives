// Rule modules in the running services (S2): the installer over the runtime's collaborators and the keeper job. Built only when a TakeVault
// and a RuleModuleFactory are configured (TAKE_VAULT_<NETWORK>, RULE_FACTORY_<NETWORK>); otherwise nothing changes.
import { createLogger } from "../lib/log.js";
import { getMirrorSchedule } from "../lib/mirror.js";
import { createScheduleKeeper, type ScheduleKeeper } from "../rules/schedule.js";
import { createRuleService, type RuleService } from "../rules/service.js";
import { createPgRuleStore, type RuleStore } from "../rules/store.js";
import { keepRuleModules, type KeeperPass } from "../rules/wire.js";
import type { Runtime } from "./runtime.js";

export interface RuleServices {
  service: RuleService;
  store: RuleStore;
  /** One keeper pass (checks every open module, pokes the ones that fired). */
  keep(): Promise<KeeperPass>;
  /** The HSS self-schedule keeper (S4): re-arms missed schedules, reconciles the vault against the database, reclaims closed modules' reserves. */
  schedule: ScheduleKeeper;
}

export function buildRules(rt: Runtime, overrides: { store?: RuleStore } = {}): RuleServices | undefined {
  if (!rt.vault || !rt.ruleFactory) return undefined;
  const logger = createLogger("rules");
  const store = overrides.store ?? createPgRuleStore(rt.db);
  const schedule = createScheduleKeeper({
    env: rt.env,
    network: rt.network,
    vault: rt.vault.address,
    rpc: rt.rpc,
    store,
    mirror: rt.mirror,
    scheduleLookup: (id) => getMirrorSchedule(rt.mirror.baseUrl, id),
    hcs: rt.hcs,
    logger: createLogger("rule-schedule"),
    ...(rt.policy ? { policy: rt.policy } : {}),
    ...(rt.sender ? { sender: rt.sender } : {}),
    ...(rt.account ? { from: rt.account } : {}),
  });
  const service = createRuleService({
    scheduler: schedule,
    env: rt.env,
    network: rt.network,
    vault: rt.vault.address,
    factory: rt.ruleFactory,
    rpc: rt.rpc,
    store,
    mirror: rt.mirror,
    policy: rt.policy,
    logger,
    ...(rt.sender ? { sender: rt.sender } : {}),
    ...(rt.account ? { from: rt.account } : {}),
  });
  return { service, store, schedule, keep: () => keepRuleModules(service, store, logger) };
}
