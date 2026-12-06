// Wiring of the factory from the environment: real forge/halmos/slither, the Claude Agent SDK subprocess, the local fork simulator and the
// JSON-RPC deployer (live only with LIVE_TX=1). The CLI builds it offline (`--kill`, `--free-form`) or over the runtime (`--take`).
import { getAddress, type Address } from "viem";
import type { Env } from "../config/env.js";
import { liveTxEnabled } from "../config/env.js";
import { toEvmAddress } from "../lib/rpc.js";
import { deleverageFactoryFromEnv, ruleFactoryFromEnv } from "../rules/config.js";
import type { RuleStore } from "../rules/store.js";
import type { HcsPublisher, PolicyEngine } from "../shared/ports.js";
import type { Network } from "../shared/schemas.js";
import { createSubprocessAgent } from "./agent.js";
import { createDryDeployer, createRpcDeployer, createViemWallet } from "./deploy.js";
import { createLocalForkSimulator } from "./fork.js";
import { createFactory, type Factory, type FactoryDeps } from "./pipeline.js";
import type { FactoryStore } from "./store.js";
import { createToolRunner } from "./tools.js";
import type { GateVariant } from "./types.js";

export interface FactoryWiring {
  repoRoot?: string;
  network?: Network;
  rules?: RuleStore;
  store?: FactoryStore;
  hcs?: Pick<HcsPublisher, "publish">;
  policy?: PolicyEngine;
  approvals?: FactoryDeps["approvals"];
  /** Replace any port (tests, the CLI's offline mode). */
  overrides?: Partial<FactoryDeps>;
}

/** The TakeVault and the module factory of `network` from the environment (either may be unset: the ship step then says so). */
export function addressesFromEnv(env: Env, network: Network, variant: GateVariant = "exit"): { vault?: Address; ruleFactory?: Address } {
  const vaultRef = network === "testnet" ? env.TAKE_VAULT_TESTNET : env.TAKE_VAULT_MAINNET;
  const ruleFactory = variant === "deleverage" ? deleverageFactoryFromEnv(env, network) : ruleFactoryFromEnv(env, network);
  return { ...(vaultRef ? { vault: getAddress(toEvmAddress(vaultRef)) } : {}), ...(ruleFactory ? { ruleFactory } : {}) };
}

export function factoryDepsFromEnv(env: Env, wiring: FactoryWiring = {}): FactoryDeps {
  const network = wiring.network ?? env.NETWORK;
  const live = liveTxEnabled(env);
  const sourcifyDeployer = live ? createRpcDeployer({ liveTx: true, wallet: createViemWallet(env, network) }) : createDryDeployer();
  return {
    repoRoot: wiring.repoRoot ?? process.cwd(),
    network,
    liveTx: live,
    maxFixIterations: env.FACTORY_MAX_FIX_ITERATIONS,
    auditDefault: env.FACTORY_AUDIT,
    tools: createToolRunner(),
    agent: createSubprocessAgent({ repoRoot: wiring.repoRoot ?? process.cwd(), model: env.AGENT_MODEL, ...(env.ANTHROPIC_API_KEY ? { apiKey: env.ANTHROPIC_API_KEY } : {}) }),
    fork: createLocalForkSimulator(),
    deployer: sourcifyDeployer,
    ...(wiring.rules ? { rules: wiring.rules } : {}),
    ...(wiring.store ? { store: wiring.store } : {}),
    ...(wiring.hcs ? { hcs: wiring.hcs } : {}),
    ...(wiring.policy ? { policy: wiring.policy } : {}),
    ...(wiring.approvals ? { approvals: wiring.approvals } : {}),
    ...(network === "testnet" && env.BONZO_LENDING_POOL_TESTNET ? { compile: { bonzoPool: env.BONZO_LENDING_POOL_TESTNET } } : {}),
    // a live ship sends the Sourcify verification request (the pipeline passes it on only when the job is not a dry run)
    ...(live ? { fetchImpl: fetch } : {}),
    // scheduled checks: the module's HBAR reserve is capped like the installer's
    reserveMaxHbar: env.RULE_RESERVE_MAX_HBAR,
    ...(wiring.overrides ?? {}),
  };
}

export function createFactoryFromEnv(env: Env, wiring: FactoryWiring = {}): Factory {
  return createFactory(factoryDepsFromEnv(env, wiring));
}
