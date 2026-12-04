// STUB (lane B, M5): replaced by the policy layer (HAK v4 hooks/policies + deterministic engine).
import type { AbstractHook } from "@hashgraph/hedera-agent-kit";
import type { Db } from "../db/client.js";
import type { Clock, PolicyEngine, PriceSource } from "../shared/ports.js";
import type { Catalog, Network, PolicyParams, Profile } from "../shared/schemas.js";

export interface PolicyEngineDeps {
  network: Network;
  /** Current profile, or a loader called per evaluation so profile changes apply immediately. */
  profile: Profile | (() => Promise<Profile>);
  db?: Db;
  /** USD normalization of tool amounts (Pyth). */
  prices?: PriceSource;
  catalog?: Catalog;
  clock?: Clock;
}

export interface HakHooksOptions {
  /** Tool names the hooks apply to; default: every tool. */
  relevantTools?: string[];
  /** HCS agent/take topic for HcsAuditTrailHook; omit to skip the audit hook. */
  hcsTopicId?: string;
}

/** Four-stage engine of section 6.5: preTool, postNormalize, postCore, postTool. Violations return deny / needs_approval. */
export function createPolicyEngine(deps: PolicyEngineDeps): PolicyEngine {
  throw new Error(`not implemented: lane B (policy) createPolicyEngine(${deps.network})`);
}

/** Adapts the engine to HAK v4: returns hook instances to put in `Context.hooks` (see docs/modules.md HAK notes). */
export function createHakHooks(engine: PolicyEngine, options: HakHooksOptions = {}): AbstractHook[] {
  throw new Error(`not implemented: lane B (policy) createHakHooks(${Object.keys(options).length} options)`);
}

/** Hard profile rules -> policy parameters (and the vault limits that mirror them). Pure; the result hash is published as POLICY_SET. */
export function compileProfileToPolicy(profile: Profile, network: Network): PolicyParams {
  throw new Error(`not implemented: lane B (policy) compileProfileToPolicy(${profile.userId}, ${network})`);
}
