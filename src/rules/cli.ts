// Rule module CLI (S2).
//   npm run rules -- compile --conditions '[{"kind":"priceCross","pair":"HBAR/USD","op":"<","level":0.05}]'   what goes on-chain (offline)
//   npm run rules -- hashes --factory 0x... [--implementation 0x...] [--verify]   the code hash to approve on a vault, from the forge artifacts
//   npm run rules -- install <takeId> [--dry]      deploy + register the take's module (dry unless LIVE_TX=1; --dry forces a dry run)
//   npm run rules -- check <takeId>                read the module's rule (eth_call)
//   npm run rules -- poke <takeId> [--dry]         poke the module when its rule fired (dry unless LIVE_TX=1)
//   npm run rules -- schedule [<takeId>] [--dry]   S4: re-arm missed HSS schedules / reconcile vault and database / reclaim reserves
// Nothing is sent unless LIVE_TX=1 and --dry is absent. `compile`, `hashes` and `check` only read.
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { KillConditionSchema } from "../shared/schemas.js";
import type { Env } from "../config/env.js";
import type { HederaPublicClient } from "../lib/rpc.js";
import type { Network } from "../shared/schemas.js";
import { approvedRuleHashes, verifyRuleFactory } from "./artifacts.js";
import { compileKillConditions } from "./compile.js";
import { ruleFactoryFromEnv } from "./config.js";
import { buildNodes, describeTree, treeFor } from "./spec.js";
import type { ScheduleKeeper } from "./schedule.js";
import type { RuleService } from "./service.js";

export const USAGE_TEXT = `usage:
  rules compile --conditions '<json array of kill conditions>' [--network testnet|mainnet] [--pool 0x...]
  rules hashes [--factory 0x...] [--implementation 0x...] [--verify]
  rules install <takeId> [--dry]
  rules check <takeId>
  rules poke <takeId> [--dry]
    rules schedule [<takeId>] [--dry]    one HSS schedule keeper pass over every module, or arm one take's module
`;

export interface ParsedArgs {
  command?: string;
  positional: string[];
  flags: Record<string, string | true>;
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const out: ParsedArgs = { positional: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) out.flags[a.slice(2, eq)] = a.slice(eq + 1);
      else if (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith("--")) out.flags[a.slice(2)] = argv[++i]!;
      else out.flags[a.slice(2)] = true;
    } else if (out.command === undefined) out.command = a;
    else out.positional.push(a);
  }
  return out;
}

export interface RulesCliContext {
  env: Env;
  network: Network;
  print(value: unknown): void;
  /** The installer over a runtime (needs a database and RULE_FACTORY / TAKE_VAULT); lazy so `compile` and `hashes` run without them. */
  service(): Promise<RuleService>;
  /** The HSS self-schedule keeper (S4); same lazy runtime as `service`. */
  scheduler?(): Promise<ScheduleKeeper>;
  rpc(): HederaPublicClient;
}

const text = (v: string | true | undefined): string | undefined => (typeof v === "string" ? v : undefined);

export async function runCommand(args: ParsedArgs, ctx: RulesCliContext): Promise<number> {
  switch (args.command) {
    case "compile": {
      const raw = text(args.flags.conditions);
      if (!raw) throw new Error("compile needs --conditions '<json array>'");
      const conditions = z.array(KillConditionSchema).parse(JSON.parse(raw));
      const network = (text(args.flags.network) as Network | undefined) ?? ctx.network;
      const pool = text(args.flags.pool) ?? (network === "testnet" ? ctx.env.BONZO_LENDING_POOL_TESTNET : undefined);
      const out = compileKillConditions(conditions, { network, ...(pool ? { bonzoPool: pool } : {}) });
      const tree = out.onchain.length > 0 ? treeFor(out.onchain) : undefined;
      ctx.print({
        network,
        onchain: out.onchain.map((s) => describeTree(s)),
        offchain: out.placements.filter((p) => p.enforcement === "offchain").map((p) => ({ condition: p.condition, why: p.reason })),
        ...(tree ? { rule: describeTree(tree), nodes: buildNodes(tree) } : {}),
      });
      return 0;
    }
    case "hashes": {
      const factory = text(args.flags.factory) ?? ruleFactoryFromEnv(ctx.env, ctx.network);
      if (!factory) throw new Error("hashes needs --factory or RULE_FACTORY_<NETWORK>");
      const implementation = text(args.flags.implementation);
      if (args.flags.verify) {
        const result = await verifyRuleFactory(ctx.rpc(), factory);
        ctx.print(result);
        return result.ok ? 0 : 1;
      }
      ctx.print({ ...approvedRuleHashes({ factory, ...(implementation ? { implementation } : {}) }), note: "approve moduleCodehash on the vault: approveRuleTemplate(moduleCodehash, true); run with --verify to check a deployed factory" });
      return 0;
    }
    case "schedule": {
        // S4: one keeper pass over every module (re-arm missed HSS schedules, reconcile the vault, reclaim reserves), or arm one take's module.
        if (!ctx.scheduler) throw new Error("this context has no schedule keeper");
      const keeper = await ctx.scheduler();
      const dryRun = args.flags.dry === true ? true : undefined;
      const takeId = args.positional[0];
      ctx.print(takeId ? await keeper.arm(takeId, { dryRun }) : await keeper.pass({ dryRun }));
      return 0;
    }
    case "install":
    case "check":
    case "poke": {
      const takeId = args.positional[0];
      if (!takeId) throw new Error(`${args.command} needs a take id`);
      const service = await ctx.service();
      const dryRun = args.flags.dry === true ? true : undefined;
      if (args.command === "install") ctx.print(await service.install(takeId, { dryRun }));
      else if (args.command === "poke") ctx.print(await service.poke(takeId, { dryRun }));
      else ctx.print(await service.inspect(takeId));
      return 0;
    }
    default:
      process.stderr.write(USAGE_TEXT);
      return 2;
  }
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const args = parseArgs(argv);
  if (!args.command) {
    process.stderr.write(USAGE_TEXT);
    return 2;
  }
  const { loadEnv } = await import("../config/env.js");
  const env = loadEnv();
  let close: (() => Promise<void>) | undefined;
  const ctx: RulesCliContext = {
    env,
    network: env.NETWORK,
    print: (v) => process.stdout.write(`${JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x), 2)}\n`),
    rpc: () => {
      throw new Error("this command has no RPC client (only `hashes --verify` reads the chain without a runtime)");
    },
    service: async () => {
      const { migrate } = await import("../db/migrate.js");
      const { createRuntime } = await import("../services/runtime.js");
      const { buildRules } = await import("../services/rules.js");
      const rt = await createRuntime({ env });
      close = () => rt.close();
      await migrate(rt.db);
      const rules = buildRules(rt);
      if (!rules) throw new Error("rule modules are not configured: set TAKE_VAULT_<NETWORK> and RULE_FACTORY_<NETWORK>");
      return rules.service;
    },
      scheduler: async () => {
      const { migrate } = await import("../db/migrate.js");
      const { createRuntime } = await import("../services/runtime.js");
      const { buildRules } = await import("../services/rules.js");
      const rt = await createRuntime({ env });
      close = () => rt.close();
      await migrate(rt.db);
      const rules = buildRules(rt);
      if (!rules) throw new Error("rule modules are not configured: set TAKE_VAULT_<NETWORK> and RULE_FACTORY_<NETWORK>");
      return rules.schedule;
    },
  };
  // `hashes --verify` reads the chain only: build the read client without a database.
  if (args.command === "hashes" && args.flags.verify) {
    const { createRpcClient } = await import("../lib/rpc.js");
    const client = createRpcClient(env, env.NETWORK);
    ctx.rpc = () => client;
  }
  try {
    return await runCommand(args, ctx);
  } finally {
    await close?.();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`rules failed: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
}
