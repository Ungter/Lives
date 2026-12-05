// Contract factory CLI (S3).
//   npm run factory -- --take <takeId> [--audit] [--dry] [--variant deleverage]     build the rule module of a stored take (needs the database)
//   npm run factory -- --kill '<json array of kill conditions>' [--take-id 0x..]     the same for conditions given inline (no database)
//   npm run factory -- --free-form '<what the module has to do>' [--kill '<json>']   the free-form path: the Claude Agent SDK writes the module
//   npm run factory -- strength [--only <Variant>[,<Variant>]] [--list] [--kill '<json>']   template strength check (broken modules must fail)
// Flags: --audit runs the paid pashov solidity-auditor (free-form code only; FACTORY_AUDIT=1 does the same), --dry forces a dry run. Nothing is
// deployed, registered, published or stored unless LIVE_TX=1 and --dry is absent: the default is a dry run that does everything else.
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { makeTakeId } from "../shared/ids.js";
import { KillConditionSchema, type KillCondition, type Network } from "../shared/schemas.js";
import { hashJson } from "../lib/hash.js";
import type { Env } from "../config/env.js";
import { compileKillConditions } from "../rules/compile.js";
import { treeFor } from "../rules/spec.js";
import { parseArgs, type ParsedArgs } from "../rules/cli.js";
import { SAMPLE_CONDITIONS } from "./fixtures.js";
import type { Factory } from "./pipeline.js";
import { PER_TAKE_VARIANTS, applicableVariants, runStrengthCheck, type StrengthOutcome } from "./strength.js";
import { renderGate } from "./templates.js";
import { createToolRunner } from "./tools.js";
import type { FactoryJobResult, FactoryJobSpec, GateVariant, ToolRunner } from "./types.js";
import { addressesFromEnv } from "./wire.js";

export const USAGE_TEXT = `usage:
  factory --take <takeId> [--audit] [--dry] [--variant exit|deleverage]
  factory --kill '<json array>' [--take-id 0x..] [--audit] [--dry]
  factory --free-form '<spec>' [--kill '<json array>'] [--take-id 0x..] [--audit] [--dry]
  factory strength [--only <Variant>[,<Variant>]] [--list] [--kill '<json array>']
`;

export interface FactoryCliContext {
  env: Env;
  network: Network;
  print(value: unknown): void;
  /** The pipeline; lazy so `strength` and usage errors need no wiring. `--take` needs the database-backed one. */
  factory(options: { needsDatabase: boolean }): Promise<Factory>;
  /** Conditions of a stored take, with their row ids. */
  loadTake(takeId: string): Promise<{ conditions: KillCondition[]; ids: string[] }>;
  tools?: ToolRunner;
}

const text = (v: string | true | undefined): string | undefined => (typeof v === "string" ? v : undefined);

/** One screen of what a job did (also what the CLI prints as JSON): outcome, steps, hashes, the ship plan. */
export function summarize(result: FactoryJobResult): Record<string, unknown> {
  return {
    jobId: result.jobId,
    takeId: result.takeId,
    path: result.path,
    variant: result.variant,
    outcome: result.outcome,
    ...(result.reason ? { reason: result.reason } : {}),
    ...(result.fallback ? { fallback: "off-chain monitoring (kill_conditions.enforcement = 'offchain')" } : {}),
    dryRun: result.dryRun,
    iterations: result.iterations,
    dir: result.dir,
    steps: result.steps.map((s) => `${s.name}${s.iteration > 0 ? `#${s.iteration}` : ""}: ${s.status}${s.detail ? ` - ${s.detail}` : ""}`),
    hashes: Object.fromEntries(Object.entries(result.reports).map(([k, v]) => [k, v?.hash])),
    ...(result.ship
      ? {
          ship: {
            module: result.ship.module,
            codehash: result.ship.codehash,
            codeHash: result.ship.codeHash,
            registerRule: result.ship.registerRule ? { target: result.ship.registerRule.tx.target, dryRun: result.ship.registerRule.dryRun, ...(result.ship.registerRule.error ? { error: result.ship.registerRule.error } : {}) } : undefined,
            verification: result.ship.verification ? { url: result.ship.verification.url, submitted: result.ship.verification.submitted, files: Object.keys(result.ship.verification.body.files).length } : undefined,
            rows: result.ship.rows,
            skillId: result.ship.skillId,
            notes: result.ship.notes,
          },
        }
      : {}),
  };
}

function parseConditions(raw: string): KillCondition[] {
  return z.array(KillConditionSchema).parse(JSON.parse(raw));
}

export async function runFactoryCommand(args: ParsedArgs, ctx: FactoryCliContext): Promise<number> {
  const flags = args.flags;
  if (args.command === "strength") {
    if (flags.list) {
      for (const v of PER_TAKE_VARIANTS) ctx.print(`${v.contract.padEnd(36)} ${v.expect.padEnd(5)} ${v.defect}`);
      return 0;
    }
    const conditions = text(flags.kill) ? parseConditions(text(flags.kill)!) : SAMPLE_CONDITIONS;
    const compiled = compileKillConditions(conditions, { network: ctx.network, ...(ctx.network === "testnet" && ctx.env.BONZO_LENDING_POOL_TESTNET ? { bonzoPool: ctx.env.BONZO_LENDING_POOL_TESTNET } : {}) });
    if (compiled.onchain.length === 0) throw new Error("none of the conditions is enforced on-chain: nothing to check");
    const tree = treeFor(compiled.onchain);
    const only = text(flags.only)?.split(",").filter(Boolean);
    const report = await runStrengthCheck({
      repoRoot: process.cwd(),
      tools: ctx.tools ?? createToolRunner(),
      tree,
      ...(only ? { only } : {}),
      onResult: (o: StrengthOutcome) => ctx.print(`${o.ok ? "OK   " : "FAIL "} ${o.variant} [${o.expect === "fail" ? "must fail" : "must pass"}, ${(o.durationMs / 1000).toFixed(0)}s] ${o.message}`),
    });
    ctx.print(report.ok ? `strength check passed: ${report.results.length} variants behaved as required` : `strength check FAILED: ${report.results.filter((r) => !r.ok).length} of ${report.results.length} variants did not behave as required`);
    void applicableVariants;
    void renderGate;
    return report.ok ? 0 : 1;
  }

  const takeFlag = text(flags.take);
  const killFlag = text(flags.kill);
  const freeForm = text(flags["free-form"]);
  if (!takeFlag && !killFlag && !freeForm) {
    process.stderr.write(USAGE_TEXT);
    return 2;
  }
  const variant: GateVariant = text(flags.variant) === "deleverage" ? "deleverage" : "exit";
  // dry unless LIVE_TX=1 and --dry is absent (the pipeline also refuses to send without LIVE_TX)
  const dryRun = flags.dry === true || !ctx.env.LIVE_TX;

  let takeId: string;
  let conditions: KillCondition[] = [];
  let conditionIds: string[] | undefined;
  if (takeFlag && !killFlag) {
    const loaded = await ctx.loadTake(takeFlag);
    takeId = takeFlag;
    conditions = loaded.conditions;
    conditionIds = loaded.ids;
  } else {
    conditions = killFlag ? parseConditions(killFlag) : [];
    takeId = takeFlag ?? text(flags["take-id"]) ?? makeTakeId(hashJson({ kill: conditions, freeForm: freeForm ?? null }));
  }
  const factory = await ctx.factory({ needsDatabase: takeFlag !== undefined && killFlag === undefined });
  const spec: FactoryJobSpec = {
    takeId,
    conditions,
    ...(conditionIds ? { conditionIds } : {}),
    path: freeForm ? "free_form" : "composition",
    ...(freeForm ? { freeForm } : {}),
    variant,
    audit: flags.audit === true,
    dryRun,
    network: ctx.network,
    ...addressesFromEnv(ctx.env, ctx.network, variant),
  };
  const result = await factory.run(spec);
  ctx.print(summarize(result));
  return result.outcome === "rejected" ? 1 : result.outcome === "error" ? 2 : 0;
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const args = parseArgs(argv);
  if (!args.command && Object.keys(args.flags).length === 0) {
    process.stderr.write(USAGE_TEXT);
    return 2;
  }
  const { loadEnv } = await import("../config/env.js");
  const env = loadEnv();
  let opened: Promise<Awaited<ReturnType<typeof import("../services/runtime.js")["createRuntime"]>>> | undefined;
  /** One runtime (database, mirror, HCS, policy) per CLI run, migrated on first use. */
  const runtime = (): NonNullable<typeof opened> =>
    (opened ??= (async () => {
      const { migrate } = await import("../db/migrate.js");
      const { createRuntime } = await import("../services/runtime.js");
      const rt = await createRuntime({ env });
      await migrate(rt.db);
      return rt;
    })());
  const close = async (): Promise<void> => {
    if (opened) await (await opened).close();
  };
  const print = (v: unknown): void => void process.stdout.write(`${typeof v === "string" ? v : JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x), 2)}\n`);
  const ctx: FactoryCliContext = {
    env,
    network: env.NETWORK,
    print,
    async factory({ needsDatabase }) {
      const { createFactoryFromEnv } = await import("./wire.js");
      if (!needsDatabase) return createFactoryFromEnv(env);
      const { createPgRuleStore } = await import("../rules/store.js");
      const { createPgFactoryStore } = await import("./store.js");
      const { createVaultClient } = await import("../vault/client.js");
      const rt = await runtime();
      const vault = rt.vault ? createVaultClient({ env, network: rt.network, rpc: rt.rpc, address: rt.vault.address }) : undefined;
      return createFactoryFromEnv(env, {
        rules: createPgRuleStore(rt.db),
        store: createPgFactoryStore(rt.db),
        hcs: rt.hcs,
        policy: rt.policy,
        ...(vault ? { approvals: { ruleTemplateApproved: (codehash) => vault.ruleTemplateApproved(codehash) } } : {}),
      });
    },
    async loadTake(takeId) {
      const { createPgRuleStore } = await import("../rules/store.js");
      const rt = await runtime();
      const rows = (await createPgRuleStore(rt.db).conditions(takeId)).filter((c) => c.status === "active");
      if (rows.length === 0) throw new Error(`take ${takeId} has no active kill conditions in the database`);
      return { conditions: rows.map((r) => r.condition), ids: rows.map((r) => r.id) };
    },
  };
  try {
    return await runFactoryCommand(args, ctx);
  } finally {
    await close();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`factory failed: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
}
