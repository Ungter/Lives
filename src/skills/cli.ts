// `npm run skills -- list | save ... | run <id> ...`: saved macro skills (N9).
//   skills list                                       the user's macros
//   skills save --take <id> --name <text>             derive a macro from a successful take (settled executions + stored plan)
//   skills save --file <definition.json>              save an explicit step list
//   skills save --example                             save the PROPOSAL example "wrap HBAR -> stake HBARX -> LP HBARX/HBAR"
//   skills run <id> [--param k=v ...] [--dry]         run a macro; --dry (the default) simulates only. --live is honored only with LIVE_TX=1
// Every run goes through the executor and the policy engine; SKILL_SAVED / LEG_EXECUTED are dry-run HCS messages without LIVE_TX=1.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export interface CliArgs {
  command: "list" | "save" | "run";
  user: string;
  id?: string;
  take?: string;
  name?: string;
  file?: string;
  example: boolean;
  params: Record<string, string>;
  dry: boolean;
  live: boolean;
  takeId?: string;
  notionalUsd?: number;
  includeSimulated: boolean;
}

const USAGE = "usage: skills list | save (--take <id> --name <text> | --file <json> | --example) | run <macro id> [--param k=v] [--dry] [--take-id <id>] [--notional-usd <n>]";

export function parseArgs(argv: readonly string[]): CliArgs {
  const [command, ...rest] = argv;
  if (command !== "list" && command !== "save" && command !== "run") throw new Error(USAGE);
  const args: CliArgs = { command, user: "default", example: false, params: {}, dry: false, live: false, includeSimulated: false };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    const value = (name: string): string => {
      if (arg.startsWith(`--${name}=`)) return arg.slice(name.length + 3);
      const next = rest[++i];
      if (next === undefined || next.startsWith("--")) throw new Error(`--${name} needs a value`);
      return next;
    };
    const is = (name: string) => arg === `--${name}` || arg.startsWith(`--${name}=`);
    if (is("user")) args.user = value("user");
    else if (is("take-id")) args.takeId = value("take-id");
    else if (is("take")) args.take = value("take");
    else if (is("name")) args.name = value("name");
    else if (is("file")) args.file = value("file");
    else if (is("notional-usd")) {
      args.notionalUsd = Number(value("notional-usd"));
      if (!Number.isFinite(args.notionalUsd) || args.notionalUsd <= 0) throw new Error("--notional-usd must be a positive number");
    } else if (is("param")) {
      const [k, ...v] = value("param").split("=");
      if (!k || v.length === 0) throw new Error("--param expects name=value");
      args.params[k] = v.join("=");
    } else if (arg === "--example") args.example = true;
    else if (arg === "--dry") args.dry = true;
    else if (arg === "--live") args.live = true;
    else if (arg === "--include-simulated") args.includeSimulated = true;
    else if (!arg.startsWith("--") && command === "run" && args.id === undefined) args.id = arg;
    else throw new Error(`unknown argument "${arg}"\n${USAGE}`);
  }
  if (command === "run" && !args.id) throw new Error(`run needs a macro id\n${USAGE}`);
  if (command === "save") {
    const sources = [args.take !== undefined, args.file !== undefined, args.example].filter(Boolean).length;
    if (sources !== 1) throw new Error(`save needs exactly one of --take, --file, --example\n${USAGE}`);
    if (args.take !== undefined && !args.name) throw new Error("save --take needs --name");
  }
  return args;
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const args = parseArgs(argv);
  // Imported lazily so parseArgs stays importable (and testable) without the runtime graph.
  const { loadEnv } = await import("../config/env.js");
  const { migrate } = await import("../db/migrate.js");
  const { createRuntime } = await import("../services/runtime.js");
  const { buildSkills } = await import("../services/skills.js");
  const { WRAP_STAKE_LP_MACRO } = await import("./example.js");
  const out = (text: string) => process.stdout.write(`${text}\n`);

  const env = loadEnv();
  const rt = await createRuntime({ env, userId: args.user });
  try {
    await migrate(rt.db);
    const skills = buildSkills(rt);
    if (args.command === "list") {
      const macros = await skills.list(args.user);
      if (macros.length === 0) out("no saved macros");
      for (const m of macros) out(`${m.id}  ${m.name}  [${m.definition.steps.map((s) => `${s.venue}:${s.action}`).join(" -> ")}]  params: ${m.definition.parameters.map((p) => p.name).join(", ") || "-"}`);
    } else if (args.command === "save") {
      const macro = await skills.save(
        args.user,
        args.take !== undefined
          ? { takeId: args.take, name: args.name!, includeSimulated: args.includeSimulated }
          : { definition: args.file !== undefined ? (JSON.parse(readFileSync(args.file, "utf8")) as unknown) : WRAP_STAKE_LP_MACRO },
      );
      out(`saved ${macro.id}  ${macro.name}  ${macro.codehash}${macro.hcsSeq !== undefined ? `  SKILL_SAVED seq ${macro.hcsSeq}` : ""}`);
    } else {
      const dry = !(args.live && env.LIVE_TX) || args.dry;
      if (args.live && !env.LIVE_TX) out("LIVE_TX is not 1: running as a dry-run");
      const run = await skills.run(args.user, args.id!, {
        params: args.params,
        dry,
        ...(args.takeId ? { takeId: args.takeId } : {}),
        ...(args.notionalUsd !== undefined ? { notionalUsd: args.notionalUsd } : {}),
      });
      out(`run ${run.invocationId} on take ${run.takeId}: ${run.report.status}${run.report.dryRun ? " (dry-run)" : ""}`);
      for (const s of run.report.steps) out(`  ${s.stepId}  ${s.status}${s.error ? `  ${s.error}` : ""}`);
      if (run.report.steps.some((s) => s.status === "failed" || s.status === "skipped")) process.exitCode = 2;
    }
  } finally {
    await rt.close();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    process.loadEnvFile();
  } catch {
    // no .env: use the process environment
  }
  main().catch((err: unknown) => {
    process.stderr.write(`skills failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
