// Rule modules in the running services (S2): the installer over the runtime's collaborators and the keeper job. Built only when a TakeVault
// and a RuleModuleFactory are configured (TAKE_VAULT_<NETWORK>, RULE_FACTORY_<NETWORK>); otherwise nothing changes.
import { createLogger } from "../lib/log.js";
import { createRuleService, type RuleService } from "../rules/service.js";
import { createPgRuleStore, type RuleStore } from "../rules/store.js";
import { keepRuleModules, type KeeperPass } from "../rules/wire.js";
import type { Runtime } from "./runtime.js";

export interface RuleServices {
  service: RuleService;
  store: RuleStore;
  /** One keeper pass (checks every open module, pokes the ones that fired). */
  keep(): Promise<KeeperPass>;
}

export function buildRules(rt: Runtime, overrides: { store?: RuleStore } = {}): RuleServices | undefined {
  if (!rt.vault || !rt.ruleFactory) return undefined;
  const logger = createLogger("rules");
  const store = overrides.store ?? createPgRuleStore(rt.db);
  const service = createRuleService({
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
  return { service, store, keep: () => keepRuleModules(service, store, logger) };
}
