// Rule modules in the running services (S2): the installer over the runtime's collaborators and the keeper job. Built only when a TakeVault
// and a RuleModuleFactory are configured (TAKE_VAULT_<NETWORK>, RULE_FACTORY_<NETWORK>); otherwise nothing changes.
import { createPgTakeRepo } from "../api/repo.pg.js";
import { createLogger } from "../lib/log.js";
import { getProfile } from "../memory/index.js";
import { deleverageFactoryFromEnv } from "../rules/config.js";
import { createDeleverageConfig } from "../rules/deleverage.js";
import { checkIntervalResolver, horizonDaysResolver } from "../rules/interval.js";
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
    ...(rt.ruleModules ? { knownModules: rt.ruleModules } : {}),
    ...(rt.sender ? { sender: rt.sender } : {}),
    ...(rt.account ? { from: rt.account } : {}),
  });
  // S7: with a DeleverageRuleModuleFactory and a flash client (testnet Bonzo), a take with a Bonzo leg at risk dial 3 gets the deleverage variant.
  const deleverageFactory = deleverageFactoryFromEnv(rt.env, rt.network);
  const repo = createPgTakeRepo(rt.db);
  const loadTake = (takeId: string) => repo.getTake(takeId);
  const profileFor = (userId: string) => (userId === rt.userId ? rt.getProfile() : getProfile(rt.db, userId));
  const deleverage =
    deleverageFactory && rt.flashDeps
      ? createDeleverageConfig({
          factory: deleverageFactory,
          vault: rt.vault.address,
          flash: rt.flashDeps,
          targetHealthFactor: rt.env.DELEVERAGE_TARGET_HF,
          slippageBps: rt.env.DELEVERAGE_SLIPPAGE_BPS,
          loadTake,
          profileFor,
        })
      : undefined;
  const service = createRuleService({
    ...(deleverage ? { deleverage } : {}),
    hcs: rt.hcs,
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
    // the module's check interval: the take's intake choice, else the profile's, else 3600 s; the reserve covers the thesis horizon
    checkIntervalFor: checkIntervalResolver({ loadTake, profileFor }),
    horizonDaysFor: horizonDaysResolver(loadTake),
    ...(rt.ruleModules ? { knownModules: rt.ruleModules } : {}),
    ...(rt.sender ? { sender: rt.sender } : {}),
    ...(rt.account ? { from: rt.account } : {}),
  });
  return { service, store, schedule, keep: () => keepRuleModules(service, store, logger) };
}
