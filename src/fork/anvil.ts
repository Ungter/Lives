// Spawns Foundry's anvil as a local fork and waits until it answers JSON-RPC.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { createLogger, type Logger } from "../lib/log.js";

export interface AnvilOptions {
  /** Upstream to fork (the HTS forwarder for Hedera). */
  forkUrl: string;
  chainId: number;
  port?: number;
  /** Seconds to wait for anvil to answer. Default 60. */
  startupTimeoutSec?: number;
  logger?: Logger;
}

export interface AnvilHandle {
  url: string;
  process: ChildProcess;
  stop(): Promise<void>;
}

/**
 * Flags for a Hedera fork. Zero base fee and gas price: Hedera gas is paid in HBAR at a fixed price and the relay reports no EIP-1559
 * fee market. `--no-storage-caching` keeps anvil asking the forwarder (token state is emulated per request). Cancun matches Hedera's EVM
 * (the contracts use MCOPY/TSTORE).
 */
export function anvilArgs(options: Pick<AnvilOptions, "forkUrl" | "chainId" | "port">): string[] {
  return [
    "--fork-url",
    options.forkUrl,
    "--chain-id",
    String(options.chainId),
    "--port",
    String(options.port ?? 8545),
    "--hardfork",
    "cancun",
    "--no-storage-caching",
    "--block-base-fee-per-gas",
    "0",
    "--gas-price",
    "0",
    "--code-size-limit",
    "100000",
    "--silent",
  ];
}

/** PATH with the Foundry bin dir in front (new PATH entries only reach terminals opened after the install). */
function foundryEnv(): NodeJS.ProcessEnv {
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  const extra = [join(homedir(), ".foundry", "bin")].filter(existsSync);
  return { ...process.env, [pathKey]: [...extra, process.env[pathKey] ?? ""].join(delimiter) };
}

export async function startAnvil(options: AnvilOptions): Promise<AnvilHandle> {
  const logger = options.logger ?? createLogger("fork:anvil");
  const port = options.port ?? 8545;
  const url = `http://127.0.0.1:${port}`;
  const child = spawn("anvil", anvilArgs({ ...options, port }), { env: foundryEnv(), stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => (stderr = (stderr + chunk.toString("utf8")).slice(-4_000)));
  const exited = new Promise<never>((_, reject) => {
    child.once("error", (err) => reject(new Error(`anvil failed to start: ${err.message} (install Foundry: foundryup)`)));
    child.once("exit", (code) => reject(new Error(`anvil exited with code ${code}: ${stderr.trim()}`)));
  });
  exited.catch(() => undefined);

  const deadline = Date.now() + (options.startupTimeoutSec ?? 60) * 1000;
  for (;;) {
    const ready = await Promise.race([
      fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) })
        .then((r) => r.ok)
        .catch(() => false),
      exited,
    ]);
    if (ready) break;
    if (Date.now() > deadline) {
      child.kill();
      throw new Error(`anvil did not answer on ${url}: ${stderr.trim()}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  logger.info("anvil fork ready", { url, chainId: options.chainId });
  return {
    url,
    process: child,
    async stop() {
      if (child.exitCode !== null) return;
      const done = new Promise<void>((r) => child.once("exit", () => r()));
      child.kill();
      await Promise.race([done, new Promise((r) => setTimeout(r, 5_000))]);
    },
  };
}
