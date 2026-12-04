// Runs a command with the Foundry and uv tool bin directories on PATH.
// Usage: node scripts/dev/with-foundry.mjs [--cwd <dir>] <command> [args...]
// Needed because new PATH entries only reach terminals opened after the install.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";

const argv = process.argv.slice(2);
let cwd = process.cwd();
const setEnv = {};
// Leading options, in any order: --cwd <dir>, --env NAME=VALUE (cross-platform replacement for `VAR=x cmd`).
for (;;) {
  if (argv[0] === "--cwd") {
    cwd = resolve(argv[1] ?? ".");
    argv.splice(0, 2);
  } else if (argv[0] === "--env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[1] ?? "")) {
    const [name, ...rest] = argv[1].split("=");
    setEnv[name] = rest.join("=");
    argv.splice(0, 2);
  } else break;
}
const [command, ...args] = argv;
if (!command) {
  console.error("usage: with-foundry.mjs [--cwd <dir>] <command> [args...]");
  process.exit(2);
}
if (!existsSync(cwd)) {
  console.error(`with-foundry: directory not found: ${cwd}`);
  process.exit(2);
}

const home = homedir();
const extra = [join(home, ".foundry", "bin"), join(home, ".local", "bin")].filter(existsSync);
// Windows env keys are case-insensitive but Node keeps their original casing.
const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
const env = { ...process.env, ...setEnv, [pathKey]: [...extra, process.env[pathKey] ?? ""].join(delimiter) };

const child = spawn(command, args, { cwd, env, stdio: "inherit" });
child.on("error", (err) => {
  console.error(`with-foundry: failed to start ${command}: ${err.message}`);
  process.exit(127);
});
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
