// Fork simulation of a built rule module on a LOCAL anvil chain (src/fork: no network, nothing leaves the machine). The module is
// deployed exactly as it would be (through its factory, or as the generated contract), its feeds, lending pool and vault are the repo's
// mocks, and every condition of the take is driven across its line: the rule stays quiet while the thesis holds, fires when each condition
// is met, and a poke makes exactly one call, `vault.exit` (or `vault.deleverage`), on the vault. Hedera behaviour that anvil cannot show
// (HTS, the Schedule Service, the real oracles) is covered by testnet runs (PROPOSAL 6.20); this is the "does it work as deployed" step.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { decodeFunctionResult, encodeDeployData, encodeFunctionData, getAddress, parseAbi, type Abi, type Address, type Hex } from "viem";
import { createJsonRpc, sendAs, setNativeBalance, type JsonRpc } from "../fork/index.js";
import { scrubbedEnv } from "./tools.js";
import { ruleModuleAbi, ruleModuleFactoryAbi } from "../rules/abis.js";
import { RULE_KIND, type RuleNode } from "../rules/spec.js";
import { nodeArg } from "../rules/encode.js";
import { FREE_FORM_CONTRACT } from "./templates.js";
import type { ForkReport, ForkSimulationInput, ForkSimulator } from "./types.js";

const OPERATOR = getAddress("0x3333333333333333333333333333333333333333");
const TAKE = `0x${"01".padStart(64, "0")}` as Hex;
const spyAbi = parseAbi([
  "function exitCalls() view returns (uint256)",
  "function deleverageCalls() view returns (uint256)",
  "function otherCalls() view returns (uint256)",
  "function lastTakeId() view returns (bytes32)",
  "function lastReason() view returns (uint8)",
  "function setNav(uint8 status, uint256 entryValue, bool entryComplete, uint256 value, bool complete)",
]);
const feedAbi = parseAbi(["function push(int256 answer)"]);
const marketAbi = parseAbi(["function set(uint256 collateral, uint256 debt, uint256 healthFactor)"]);

interface Artifact {
  abi: Abi;
  bytecode: { object: Hex };
}

function artifact(project: string, file: string, name: string): Artifact {
  return JSON.parse(readFileSync(join(project, "out", file, `${name}.json`), "utf8")) as Artifact;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

async function deploy(rpc: JsonRpc, a: Artifact, args: readonly unknown[]): Promise<Address> {
  const receipt = await sendAs(rpc, OPERATOR, { data: encodeDeployData({ abi: a.abi, bytecode: a.bytecode.object, args: args as never }) });
  if (!receipt.contractAddress) throw new Error("deployment returned no contract address");
  return getAddress(receipt.contractAddress);
}

const call = async (rpc: JsonRpc, to: Address, abi: Abi, functionName: string, args: readonly unknown[] = []): Promise<unknown> =>
  decodeFunctionResult({ abi, functionName, data: await rpc.call<Hex>("eth_call", [{ to, data: encodeFunctionData({ abi, functionName, args: args as never }) }, "latest"]) } as never);
const send = (rpc: JsonRpc, to: Address, abi: Abi, functionName: string, args: readonly unknown[] = []) => sendAs(rpc, OPERATOR, { to, data: encodeFunctionData({ abi, functionName, args: args as never }) });

export interface LocalSimulatorOptions {
  /** Where the anvil binary is looked up (default: PATH with the Foundry bin directory). */
  anvil?: string;
}

/** The simulator the factory uses by default: anvil on a free local port, no upstream. */
export function createLocalForkSimulator(options: LocalSimulatorOptions = {}): ForkSimulator {
  const bin = options.anvil ?? "anvil";
  return {
    async available() {
      const probe = spawnSync(bin, ["--version"], { env: scrubbedEnv(), stdio: "ignore" });
      return probe.status === 0 ? { available: true } : { available: false, reason: "anvil is not installed (foundryup): the fork simulation is skipped" };
    },
    async simulate(input: ForkSimulationInput): Promise<ForkReport> {
      const steps: string[] = [];
      let child: ChildProcess | undefined;
      try {
        const port = await freePort();
        child = spawn(bin, ["--port", String(port), "--chain-id", "296", "--hardfork", "cancun", "--block-base-fee-per-gas", "0", "--gas-price", "0", "--code-size-limit", "100000", "--silent"], { env: scrubbedEnv(), stdio: "ignore" });
        const url = `http://127.0.0.1:${port}`;
        for (let i = 0; i < 100; i++) {
          const up = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) }).then((r) => r.ok).catch(() => false);
          if (up) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        const rpc = createJsonRpc(url);
        await setNativeBalance(rpc, OPERATOR, 10n ** 21n);
        const project = input.project;
        const spyArtifact = artifact(project, "PerTakeBase.sol", "DeleverageSpyVault");
        const feedArtifact = artifact(project, "MockFeed.sol", "MockFeed");
        const marketArtifact = artifact(project, "RuleMocks.sol", "MockMarket");

        const spy = await deploy(rpc, spyArtifact, []);
        await send(rpc, spy, spyAbi, "setNav", [1, 1_000_000n, true, 1_000_000n, true]);

        // every feed and pool of the rule becomes a mock at its neutral value (exactly at its level: nothing fires)
        const nodes: RuleNode[] = [];
        const price: { index: number; feed: Address; level: bigint; gt: boolean }[] = [];
        const pools: { index: number; pool: Address; level: bigint }[] = [];
        for (const [index, node] of input.nodes.entries()) {
          const local: RuleNode = { ...node };
          if (node.kind === RULE_KIND.priceCross) {
            local.source = await deploy(rpc, feedArtifact, [node.feedDecimals, node.level]);
            if (node.secondary !== "0x0000000000000000000000000000000000000000") local.secondary = await deploy(rpc, feedArtifact, [node.secondaryDecimals, node.level * 10n ** BigInt(node.secondaryDecimals - node.feedDecimals)]);
            price.push({ index, feed: local.source, level: node.level, gt: node.op === 1 });
          } else if (node.kind === RULE_KIND.healthFactorBelow) {
            local.source = await deploy(rpc, marketArtifact, []);
            await send(rpc, local.source, marketAbi, "set", [1n, 1n, node.level]);
            pools.push({ index, pool: local.source, level: node.level });
          }
          nodes.push(local);
        }
        steps.push(`deployed the vault spy and ${price.length} feed(s), ${pools.length} pool(s) on a local chain`);

        let module: Address;
        if (input.freeForm) {
          const generated = JSON.parse(readFileSync(input.freeForm.artifact, "utf8")) as Artifact;
          const feeds = price.map((p) => p.feed);
          module = await deploy(rpc, generated, [spy, TAKE, feeds, pools[0]?.pool ?? "0x0000000000000000000000000000000000000000"]);
          steps.push(`deployed ${FREE_FORM_CONTRACT} directly`);
        } else {
          const factoryFile = input.variant === "deleverage" ? "DeleverageRuleModuleFactory" : "RuleModuleFactory";
          const factory = await deploy(rpc, artifact(project, `${factoryFile}.sol`, factoryFile), []);
          const args = [spy, TAKE, nodes.map(nodeArg), input.checkIntervalSec] as const;
          module = getAddress((await call(rpc, factory, ruleModuleFactoryAbi, "predict", args)) as string);
          await send(rpc, factory, ruleModuleFactoryAbi, "create", args);
          const interval = Number(await call(rpc, module, ruleModuleAbi, "pokeInterval"));
          if (interval !== input.checkIntervalSec) throw new Error(`simulation: the module checks every ${interval}s, the take asked for ${input.checkIntervalSec}s`);
          steps.push(`created the module through ${factoryFile} at ${module} (a check every ${interval}s)`);
        }

        const check = async (): Promise<{ triggered: boolean; reason: number }> => {
          const [triggered, reason] = (await call(rpc, module, ruleModuleAbi, "check")) as [boolean, number];
          return { triggered, reason };
        };
        const spyCount = async (fn: "exitCalls" | "deleverageCalls" | "otherCalls"): Promise<bigint> => (await call(rpc, spy, spyAbi, fn)) as bigint;
        const expect = (ok: boolean, what: string): void => {
          if (!ok) throw new Error(`simulation: ${what}`);
          steps.push(what);
        };

        // 1. the thesis holds: quiet, and a poke calls nothing on the vault
        const quiet = await check();
        expect(!quiet.triggered, "quiet while the thesis holds (check() is false)");
        await send(rpc, module, ruleModuleAbi, "poke");
        expect((await spyCount("exitCalls")) === 0n && (await spyCount("deleverageCalls")) === 0n && (await spyCount("otherCalls")) === 0n, "a poke while quiet made no call on the vault");

        // 2. each condition fires on its own and a poke makes exactly one vault call
        const fired = async (what: string, drive: () => Promise<void>, restore: () => Promise<void>): Promise<void> => {
          await drive();
          const state = await check();
          expect(state.triggered && state.reason !== 0, `${what}: check() fires`);
          const before = (await spyCount("exitCalls")) + (await spyCount("deleverageCalls"));
          await send(rpc, module, ruleModuleAbi, "poke");
          const after = (await spyCount("exitCalls")) + (await spyCount("deleverageCalls"));
          expect(after === before + 1n && (await spyCount("otherCalls")) === 0n, `${what}: a poke made exactly one vault call (exit or deleverage), nothing else`);
          await restore();
          expect(!(await check()).triggered, `${what}: quiet again once it is undone`);
        };
        for (const p of price) {
          const fire = p.gt ? p.level + 1n : p.level - 1n;
          await fired(`price ${p.gt ? ">" : "<"} ${p.level}`, async () => void (await send(rpc, p.feed, feedAbi, "push", [fire])), async () => void (await send(rpc, p.feed, feedAbi, "push", [p.level])));
        }
        for (const h of pools) {
          await fired(`health factor < ${h.level}`, async () => void (await send(rpc, h.pool, marketAbi, "set", [0n, 1n, h.level - 1n])), async () => void (await send(rpc, h.pool, marketAbi, "set", [1n, 1n, h.level])));
        }
        for (const [index, node] of input.nodes.entries()) {
          if (node.kind !== RULE_KIND.drawdownBelow) continue;
          const current = 10_000n - node.level;
          await fired(`drawdown ${node.level} bps (node ${index})`, async () => void (await send(rpc, spy, spyAbi, "setNav", [1, 10_000n, true, current, true])), async () => void (await send(rpc, spy, spyAbi, "setNav", [1, 1_000_000n, true, 1_000_000n, true])));
        }
        // time last: it cannot be undone
        for (const node of input.nodes) {
          if (node.kind !== RULE_KIND.timeAfter) continue;
          const now = BigInt((await rpc.call<{ timestamp: Hex }>("eth_getBlockByNumber", ["latest", false])).timestamp);
          if (node.level > now) {
            await rpc.call("evm_setNextBlockTimestamp", [Number(node.level) - 1]);
            await rpc.call("evm_mine", []);
            expect(!(await check()).triggered, `time: quiet one second before ${node.level}`);
            await rpc.call("evm_setNextBlockTimestamp", [Number(node.level)]);
            await rpc.call("evm_mine", []);
            const state = await check();
            expect(state.triggered, `time: check() fires at ${node.level}`);
          }
          break;
        }
        return { steps, passed: true };
      } catch (err) {
        return { steps, passed: false, error: err instanceof Error ? err.message : String(err) };
      } finally {
        child?.kill();
      }
    },
  };
}

export const forkArtifactsPresent = (project: string): boolean => existsSync(join(project, "out", "MockFeed.sol", "MockFeed.json"));
