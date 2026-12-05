// The per-job working directory of the factory: `.factory/<jobId>/` (gitignored). It holds a COPY of the Foundry project, so a job can
// build, generate and (for a free-form job) let an agent edit files without ever touching contracts/, and the reports of the job.
//
//   .factory/<jobId>/project/      foundry.toml, halmos.toml, src/..., test/..., lib/forge-std, lib/halmos-cheatcodes
//   .factory/<jobId>/reports/      build / tests / halmos / slither / audit / fork / ship reports (the hashes in the DB and on HCS)
//   .factory/<jobId>/job.json      the job spec and the step list
//
// Composition jobs copy only the import closure of the generated tests (a few files, a fast build); free-form jobs copy all of src/.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

export interface JobDirs {
  /** `.factory/<jobId>` */
  root: string;
  /** The Foundry project copy (what tools run in, what an agent may edit). */
  project: string;
  reports: string;
}

export const FACTORY_DIR = ".factory";

export function jobDirs(repoRoot: string, jobId: string): JobDirs {
  if (!/^[A-Za-z0-9._-]+$/.test(jobId)) throw new Error(`invalid job id ${JSON.stringify(jobId)}`);
  const root = resolve(repoRoot, FACTORY_DIR, jobId);
  return { root, project: join(root, "project"), reports: join(root, "reports") };
}

const IMPORT_RE = /import\s+(?:[^"';]*?\s+from\s+)?["']([^"']+)["']/g;

/** Relative imports of a Solidity source (remapped ones - forge-std/..., halmos-cheatcodes/... - live in the copied lib/). */
export function relativeImports(source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(IMPORT_RE)) if (m[1]!.startsWith(".")) out.push(m[1]!);
  return out;
}

/** Every file reachable from `entries` through relative imports (paths relative to `contractsDir`, forward slashes). */
export function importClosure(contractsDir: string, entries: readonly string[], extraSources: Readonly<Record<string, string>> = {}): string[] {
  const seen = new Set<string>();
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.pop()!.split(sep).join("/");
    if (seen.has(file)) continue;
    seen.add(file);
    const text = extraSources[file] ?? (existsSync(join(contractsDir, file)) ? readFileSync(join(contractsDir, file), "utf8") : undefined);
    if (text === undefined) {
      // a generated file that is not on disk yet is given through extraSources; anything else missing is a bug in the caller
      throw new Error(`factory workdir: ${file} is neither in contracts/ nor generated`);
    }
    for (const rel of relativeImports(text)) {
      const target = join(dirname(file), rel).split(sep).join("/");
      queue.push(target.replace(/^\.\//, ""));
    }
  }
  return [...seen].sort();
}

function listFiles(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, base));
    else out.push(relative(base, full).split(sep).join("/"));
  }
  return out;
}

/**
 * foundry.toml for the copy: the repo's, VERBATIM. The solc metadata hash at the end of every runtime code includes the remappings and
 * settings, so a copy that built with different ones would produce different bytecode, and the code hash the vault owner approved
 * (`approveRuleTemplate`) would not match the module the factory ships. (The copy carries an empty `lib/hedera-forking/contracts` so the
 * remapping resolves.)
 */
export function projectFoundryToml(repoToml: string): string {
  return repoToml;
}

export interface PrepareOptions {
  repoRoot: string;
  jobId: string;
  /** "closure": only what `entries` import; "full": all of contracts/src plus the shared test mocks. */
  copy: "closure" | "full";
  /** Entry files (relative to contracts/) the closure starts from. Generated files are given through `generated`. */
  entries?: readonly string[];
  /** Files to write into the project (path relative to the project root -> text): the generated tests, a free-form contract. */
  generated?: Readonly<Record<string, string>>;
  /** Wipe an existing project copy first (default true). */
  clean?: boolean;
}

/** Creates `.factory/<jobId>/project` (and `reports/`). Returns the directories. */
export function prepareProject(options: PrepareOptions): JobDirs {
  const dirs = jobDirs(options.repoRoot, options.jobId);
  const contracts = join(options.repoRoot, "contracts");
  if (options.clean !== false) rmSync(dirs.project, { recursive: true, force: true });
  mkdirSync(dirs.project, { recursive: true });
  mkdirSync(dirs.reports, { recursive: true });

  writeFileSync(join(dirs.project, "foundry.toml"), projectFoundryToml(readFileSync(join(contracts, "foundry.toml"), "utf8")));
  if (existsSync(join(contracts, "halmos.toml"))) cpSync(join(contracts, "halmos.toml"), join(dirs.project, "halmos.toml"));
  for (const lib of ["forge-std", "halmos-cheatcodes"]) {
    cpSync(join(contracts, "lib", lib, "src"), join(dirs.project, "lib", lib, "src"), { recursive: true });
  }
  mkdirSync(join(dirs.project, "lib", "hedera-forking", "contracts"), { recursive: true });

  const generated = options.generated ?? {};
  let files: string[];
  if (options.copy === "full") {
    files = [...listFiles(join(contracts, "src")).map((f) => `src/${f}`), ...listFiles(join(contracts, "test", "mocks")).map((f) => `test/mocks/${f}`)];
    for (const f of readdirSync(join(contracts, "test", "halmos"))) if (/Mocks?\.sol$/.test(f) || f === "PerTakeBase.sol") files.push(`test/halmos/${f}`);
  } else {
    files = importClosure(contracts, options.entries ?? [], generated);
  }
  for (const file of files) {
    if (file in generated) continue;
    const from = join(contracts, file);
    if (!existsSync(from) || !statSync(from).isFile()) continue;
    mkdirSync(dirname(join(dirs.project, file)), { recursive: true });
    cpSync(from, join(dirs.project, file));
  }
  for (const [file, text] of Object.entries(generated)) {
    mkdirSync(dirname(join(dirs.project, file)), { recursive: true });
    writeFileSync(join(dirs.project, file), text);
  }
  return dirs;
}

/** Files under `dir` (relative, forward slashes), for reports and the agent's change list. */
export const projectFiles = (dir: string): string[] => (existsSync(dir) ? listFiles(dir) : []);
