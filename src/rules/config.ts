// Where the rule module factory lives (RULE_FACTORY_<NETWORK>).
import { getAddress, type Address } from "viem";
import type { Env } from "../config/env.js";
import { toEvmAddress } from "../lib/rpc.js";
import type { Network } from "../shared/schemas.js";

/** S7: the configured DeleverageRuleModuleFactory for a network, or undefined. */
export function deleverageFactoryFromEnv(env: Env, network: Network): Address | undefined {
  const ref = network === "testnet" ? env.DELEVERAGE_RULE_FACTORY_TESTNET : env.DELEVERAGE_RULE_FACTORY_MAINNET;
  return ref ? getAddress(toEvmAddress(ref)) : undefined;
}

/** The configured RuleModuleFactory for a network (a 0x address or Hedera contract ID in the env), or undefined. */
export function ruleFactoryFromEnv(env: Env, network: Network): Address | undefined {
  const ref = network === "testnet" ? env.RULE_FACTORY_TESTNET : env.RULE_FACTORY_MAINNET;
  return ref ? getAddress(toEvmAddress(ref)) : undefined;
}
