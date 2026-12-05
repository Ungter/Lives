import { describe, expect, it, vi } from "vitest";
import { parseEnv } from "../config/env.js";
import { ruleArtifactsAvailable } from "./artifacts.js";
import { parseArgs, runCommand, type RulesCliContext } from "./cli.js";

function context(over: Partial<RulesCliContext> = {}) {
  const printed: unknown[] = [];
  const ctx: RulesCliContext = {
    env: parseEnv({}),
    network: "testnet",
    print: (v) => printed.push(JSON.parse(JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x)))),
    service: async () => {
      throw new Error("no service");
    },
    rpc: () => {
      throw new Error("no rpc");
    },
    ...over,
  };
  return { ctx, printed };
}

describe("rules CLI", () => {
  it("parses commands, positionals and flags", () => {
    expect(parseArgs(["install", "0xabc", "--dry"])).toEqual({ command: "install", positional: ["0xabc"], flags: { dry: true } });
    expect(parseArgs(["compile", "--conditions", "[]", "--network=mainnet"])).toEqual({ command: "compile", positional: [], flags: { conditions: "[]", network: "mainnet" } });
  });

  it("compile shows what goes on-chain, what stays off, and the nodes (offline)", async () => {
    const { ctx, printed } = context();
    const conditions = JSON.stringify([
      { kind: "priceCross", pair: "HBAR/USD", op: "<", level: 0.05 },
      { kind: "evidence", convictionBelow: 0.3 },
      { kind: "timeAfter", unix: 1_900_000_000 },
    ]);
    expect(await runCommand(parseArgs(["compile", "--conditions", conditions]), ctx)).toBe(0);
    const out = printed[0] as { onchain: string[]; offchain: { why: string }[]; rule: string; nodes: unknown[] };
    expect(out.onchain).toHaveLength(2);
    expect(out.offchain).toHaveLength(1);
    expect(out.offchain[0]!.why).toContain("evidence");
    expect(out.rule).toMatch(/^anyOf\(/);
    expect(out.nodes).toHaveLength(3);
  });

  it("compile rejects a malformed condition list", async () => {
    await expect(runCommand(parseArgs(["compile", "--conditions", '[{"kind":"nope"}]']), context().ctx)).rejects.toThrow();
    await expect(runCommand(parseArgs(["compile"]), context().ctx)).rejects.toThrow(/--conditions/);
  });

  it.skipIf(!ruleArtifactsAvailable())("hashes prints the code hash to approve, computed from the forge artifacts", async () => {
    const { ctx, printed } = context();
    expect(await runCommand(parseArgs(["hashes", "--factory", "0x00000000000000000000000000000000000fac70"]), ctx)).toBe(0);
    expect(printed[0]).toMatchObject({ moduleCodehash: expect.stringMatching(/^0x[0-9a-f]{64}$/), implementationCodehash: expect.any(String), factoryCodehash: expect.any(String) });
    await expect(runCommand(parseArgs(["hashes"]), context().ctx)).rejects.toThrow(/--factory/);
  });

  it("install, check and poke go through the service; a dry flag is passed on", async () => {
    const install = vi.fn(async () => ({ status: "dry_run" }));
    const poke = vi.fn(async () => ({ status: "idle" }));
    const inspect = vi.fn(async () => ({ triggered: false }));
    const { ctx, printed } = context({ service: async () => ({ install, poke, inspect }) as never });
    expect(await runCommand(parseArgs(["install", "0xabc", "--dry"]), ctx)).toBe(0);
    expect(install).toHaveBeenCalledWith("0xabc", { dryRun: true });
    await runCommand(parseArgs(["poke", "0xabc"]), ctx);
    expect(poke).toHaveBeenCalledWith("0xabc", { dryRun: undefined });
    await runCommand(parseArgs(["check", "0xabc"]), ctx);
    expect(printed).toEqual([{ status: "dry_run" }, { status: "idle" }, { triggered: false }]);
    await expect(runCommand(parseArgs(["install"]), ctx)).rejects.toThrow(/take id/);
  });

  it("an unknown command prints the usage and exits 2", async () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(await runCommand(parseArgs(["frobnicate"]), context().ctx)).toBe(2);
    expect(write).toHaveBeenCalled();
    write.mockRestore();
  });
});
