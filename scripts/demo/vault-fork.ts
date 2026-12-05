// `npm run demo:vault [-- --port=8546] [--keep]`
// S1 on a local fork of Hedera testnet (PROPOSAL 6.7): deploys the real TakeVault and SaucerSwapV1Adapter on the fork, sets limits, the
// adapter allowlist and Chainlink-style feeds, opens a take with its committed exit route, runs a WHBAR -> USDC swap leg through
// `vault.execute`, shows over-cap, unlisted-adapter and non-owner calls denied on-chain, then exits through the committed route.
// Nothing is sent to Hedera: every transaction goes to anvil on localhost (the forwarder only reads the relay and the mirror node).
// The SaucerSwap WHBAR/USDC pool is aligned with the Chainlink price (testnet pools trade far from the market). Needs Foundry (anvil, forge).
import { spawnSync } from "node:child_process";
import {
  createPublicClient,
  decodeErrorResult,
  defineChain,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  getAddress,
  http,
  keccak256,
  parseAbi,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { hederaTestnet } from "viem/chains";
import { loadEnv } from "../../src/config/env.js";
import { resolveNetwork } from "../../src/config/networks.js";
import { routerAddress } from "../../src/flash/quote.js";
import {
  FORK_USDC,
  FORK_WHBAR,
  JsonRpcError,
  accountNumFor,
  createJsonRpc,
  dealHts,
  deployArtifact,
  readArtifact,
  sendAs,
  setNativeBalance,
  setPairReserves,
  startAnvil,
  startHtsForwarder,
} from "../../src/fork/index.js";
import { createLogger } from "../../src/lib/log.js";
import type { HederaPublicClient } from "../../src/lib/rpc.js";
import { createTakeVaultDecoder } from "../../src/services/decoders.js";
import { takeVaultAbi } from "../../src/vault/abis.js";
import { createVaultClient } from "../../src/vault/client.js";
import {
  VAULT_EXIT_REASON,
  encodeExecute,
  encodeOpenTake,
  encodeSetAdapter,
  encodeSetFeed,
  encodeSetLimits,
  encodeV1Swap,
  encodeWithdraw,
  packV1Path,
} from "../../src/vault/encode.js";
import { createChainlinkPriceSource } from "../../src/watcher/chainlink.js";

try {
  process.loadEnvFile();
} catch {
  // no .env: the process environment is used
}

function arg(name: string): string | undefined {
  const hit = process.argv.slice(2).find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (hit === undefined) return undefined;
  return hit.includes("=") ? hit.slice(hit.indexOf("=") + 1) : "true";
}

const PORT = Number(arg("port") ?? "8546");
const KEEP = arg("keep") !== undefined;
const ROOT = process.cwd();
/** Fork-only accounts (addresses the network has never seen). */
const OWNER = getAddress("0x2222222222222222222222222222222222222222");
const OPERATOR = getAddress("0x3333333333333333333333333333333333333333");
const LP = getAddress("0x1111111111111111111111111111111111111111");
const STRANGER = getAddress("0x4444444444444444444444444444444444444444");
const TAKE = keccak256(toHex("vault-fork-demo"));
const POOL_DEPTH_USD = 50_000;
const WHBAR = 10n ** 8n;

const line = (s = "") => process.stdout.write(`${s}\n`);
const section = (title: string) => line(`\n=== ${title} ${"=".repeat(Math.max(3, 74 - title.length))}`);
const quiet = (scope: string) => createLogger(scope, { level: "warn" });
const whbarFmt = (v: bigint) => `${Number(formatUnits(v, 8)).toLocaleString("en-US", { maximumFractionDigits: 4 })} WHBAR`;
const usdcFmt = (v: bigint) => `${Number(formatUnits(v, 6)).toLocaleString("en-US", { maximumFractionDigits: 4 })} USDC`;

const routerAbi = parseAbi(["function factory() view returns (address)"]);
const factoryAbi = parseAbi(["function getPair(address, address) view returns (address)"]);

function ensureArtifacts(): void {
  try {
    readArtifact(ROOT, "TakeVault.sol", "TakeVault");
    readArtifact(ROOT, "SaucerSwapV1Adapter.sol", "SaucerSwapV1Adapter");
    readArtifact(ROOT, "MockAggregator.sol", "MockAggregator");
  } catch {
    line("building contracts (forge build)…");
    const r = spawnSync(process.execPath, ["scripts/dev/with-foundry.mjs", "--cwd", "contracts", "forge", "build"], { stdio: "inherit" });
    if (r.status !== 0) throw new Error("forge build failed");
  }
}

async function main(): Promise<void> {
  const env = loadEnv();
  const resolved = resolveNetwork(env, "testnet");
  ensureArtifacts();

  section("Fork");
  const forwarder = await startHtsForwarder({ forkUrl: resolved.rpcUrl, mirrorUrl: resolved.mirrorUrl, chainId: 296, logger: quiet("fork:forwarder") });
  const anvil = await startAnvil({ forkUrl: forwarder.url, chainId: 296, port: PORT, logger: quiet("fork:anvil") });
  const cleanups: (() => Promise<unknown>)[] = [() => forwarder.close(), () => anvil.stop()];
  try {
    const rpc = createJsonRpc(anvil.url);
    const client = createPublicClient({ chain: defineChain({ ...hederaTestnet, rpcUrls: { default: { http: [anvil.url] } } }), transport: http(anvil.url) }) as HederaPublicClient;
    line(`anvil ${anvil.url} forked Hedera testnet at block ${await client.getBlockNumber()} through the HTS forwarder ${forwarder.url}`);
    for (const who of [OWNER, OPERATOR, LP, STRANGER]) await setNativeBalance(rpc, who, 10n ** 21n);
    line(`fork-only accounts: owner ${OWNER}, operator (the agent) ${OPERATOR}, stranger ${STRANGER}`);

    section("World: a WHBAR/USDC pool and feeds at the Chainlink price");
    const chainlink = createChainlinkPriceSource({ network: "testnet", rpc: client });
    const hbarUsd = (await chainlink.latest("HBAR/USD")).price;
    const aggregator = readArtifact(ROOT, "MockAggregator.sol", "MockAggregator");
    const answer = (usd: number) => BigInt(Math.round(usd * 1e8));
    const hbarFeed = await deployArtifact(rpc, OWNER, aggregator, [8, "HBAR / USD (fork, seeded from Chainlink)", answer(hbarUsd)]);
    const usdcFeed = await deployArtifact(rpc, OWNER, aggregator, [8, "USDC / USD (fork)", answer(1)]);
    const router = routerAddress(env);
    const read = async <T>(to: Address, abi: typeof routerAbi | typeof factoryAbi, fn: string, args: readonly unknown[] = []): Promise<T> =>
      (await client.readContract({ address: to, abi, functionName: fn, args } as never)) as T;
    const factory = await read<Address>(router, routerAbi, "factory");
    const pair = getAddress(await read<Address>(factory, factoryAbi, "getPair", [FORK_WHBAR, FORK_USDC]));
    await setPairReserves(
      rpc,
      resolved.mirrorUrl,
      pair,
      { [FORK_USDC.toLowerCase()]: BigInt(POOL_DEPTH_USD) * 10n ** 6n, [FORK_WHBAR.toLowerCase()]: BigInt(Math.round((POOL_DEPTH_USD / hbarUsd) * 1e8)) },
      LP,
    );
    line(`HBAR/USD ${hbarUsd} (Chainlink, read from the fork); SaucerSwap pair ${pair} aligned to it, $${POOL_DEPTH_USD.toLocaleString()} per side`);
    line(`feeds: WHBAR <- ${hbarFeed}, USDC <- ${usdcFeed}; V1 router ${router}`);

    section("Deploy and configure (owner)");
    const vaultArtifact = readArtifact(ROOT, "TakeVault.sol", "TakeVault");
    const adapterArtifact = readArtifact(ROOT, "SaucerSwapV1Adapter.sol", "SaucerSwapV1Adapter");
    const vault = await deployArtifact(rpc, OWNER, vaultArtifact, [OWNER, OPERATOR]);
    const adapter = await deployArtifact(rpc, OWNER, adapterArtifact, [router, FORK_WHBAR]);
    line(`TakeVault ${vault} (owner ${OWNER}, operator ${OPERATOR})`);
    line(`SaucerSwapV1Adapter ${adapter}`);
    const asOwner = (data: Hex) => sendAs(rpc, OWNER, { to: vault, data });
    await asOwner(encodeSetAdapter(adapter, true));
    await asOwner(encodeSetLimits(FORK_WHBAR, 1_000n * WHBAR, 1_500n * WHBAR));
    await asOwner(encodeSetLimits(FORK_USDC, 1_000n * 10n ** 6n, 2_000n * 10n ** 6n));
    await asOwner(encodeSetFeed(FORK_WHBAR, hbarFeed, 3_600));
    await asOwner(encodeSetFeed(FORK_USDC, usdcFeed, 3_600));
    const vc = createVaultClient({ env, network: "testnet", rpc: client, address: vault });
    const lim = await vc.limits(FORK_WHBAR);
    line(`adapter allowed: ${await vc.adapterAllowed(adapter)}; WHBAR limits perTx ${whbarFmt(lim.perTx)}, perDay ${whbarFmt(lim.perDay)} (UTC day); feeds set for WHBAR and USDC`);

    const vaultNum = await accountNumFor(resolved.mirrorUrl, vault);
    await dealHts(rpc, FORK_WHBAR, vault, vaultNum, 5_000n * WHBAR);
    const balance = (token: Address, who: Address = vault) => client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [who] }) as Promise<bigint>;
    line(`vault funded (fork balance): ${whbarFmt(await balance(FORK_WHBAR))}`);

    section("Open the take with its committed exit route (operator)");
    const exitPath = packV1Path([FORK_USDC, FORK_WHBAR]);
    await sendAs(rpc, OPERATOR, { to: vault, data: encodeOpenTake(TAKE, [{ adapter, path: exitPath, maxSlippageBps: 300 }]) });
    const opened = await vc.take(TAKE);
    line(`take ${TAKE.slice(0, 18)}…: ${opened.state}, entry value $${Number(formatUnits(opened.entryValue, 18)).toFixed(2)} (complete: ${opened.entryComplete})`);
    for (const r of await vc.routes(TAKE)) line(`committed exit route: adapter ${r.adapter === adapter ? "SaucerSwapV1Adapter" : r.adapter}, path USDC -> WHBAR, maxSlippage ${r.maxSlippageBps} bps`);

    const asOperator = (data: Hex) => sendAs(rpc, OPERATOR, { to: vault, data });
    const swapData = async (amount: bigint) => {
      const minOut = await vc.previewMinOut(FORK_WHBAR, FORK_USDC, amount, 300);
      const deadline = (await client.getBlock()).timestamp + 600n;
      return { minOut, data: encodeV1Swap({ tokenIn: FORK_WHBAR, amountIn: amount, tokenOut: FORK_USDC, minOut, path: packV1Path([FORK_WHBAR, FORK_USDC]), deadline }) };
    };
    const decoder = createTakeVaultDecoder(vault, FORK_WHBAR);
    const denied = async (label: string, from: Address, data: Hex) => {
      try {
        await rpc.call("eth_call", [{ from, to: vault, data }, "latest"]);
        line(`  ${label}: NOT DENIED (unexpected)`);
        process.exitCode = 1;
      } catch (err) {
        let reason = err instanceof Error ? err.message : String(err);
        if (err instanceof JsonRpcError && err.data) {
          try {
            const d = decodeErrorResult({ abi: takeVaultAbi, data: err.data as Hex });
            reason = `${d.errorName}(${(d.args ?? []).map(String).join(", ")})`;
          } catch {
            reason = `revert ${err.data}`;
          }
        }
        line(`  ${label}: DENIED on-chain -> ${reason}`);
      }
    };

    section("Execute swap legs through the vault (operator)");
    const first = await swapData(100n * WHBAR);
    const call1 = encodeExecute(TAKE, adapter, first.data);
    const decoded = decoder(vault, call1);
    line(`policy decoder sees: ${decoded?.functionName} adapter ${decoded?.contracts[0] === adapter.toLowerCase() ? "SaucerSwapV1Adapter" : "?"}, spends ${decoded?.amountsIn.map((a) => whbarFmt(a.amount)).join(", ")}, minOut ${decoded?.minOut}`);
    await asOperator(call1);
    line(`leg 1: 100 WHBAR -> USDC (minOut ${usdcFmt(first.minOut)}); vault now ${whbarFmt(await balance(FORK_WHBAR))} + ${usdcFmt(await balance(FORK_USDC))}; take holds ${usdcFmt(await vc.held(TAKE, FORK_USDC))}`);

    line("over-cap and unauthorized attempts:");
    const big = await swapData(2_000n * WHBAR);
    await denied("execute 2,000 WHBAR (perTx 1,000)", OPERATOR, encodeExecute(TAKE, adapter, big.data));
    const second = await swapData(1_000n * WHBAR);
    await asOperator(encodeExecute(TAKE, adapter, second.data));
    line(`leg 2: 1,000 WHBAR -> USDC ok (spent today ${whbarFmt(await vc.spentToday(FORK_WHBAR))} of ${whbarFmt(lim.perDay)})`);
    await denied("execute 1,000 WHBAR (perDay 1,500, 1,100 spent)", OPERATOR, encodeExecute(TAKE, adapter, (await swapData(1_000n * WHBAR)).data));
    await denied("execute through an adapter the owner never allowed", OPERATOR, encodeExecute(TAKE, STRANGER, first.data));
    await denied("operator calls withdraw (funds only go to the owner)", OPERATOR, encodeWithdraw(FORK_WHBAR, 1n));
    await denied("stranger calls exit", STRANGER, encodeFunctionData({ abi: takeVaultAbi, functionName: "exit", args: [TAKE, VAULT_EXIT_REASON.manual] }));

    section("Exit through the committed route");
    const held = await vc.held(TAKE, FORK_USDC);
    const exitMin = await vc.previewMinOut(FORK_USDC, FORK_WHBAR, held, 300);
    line(`take holds ${usdcFmt(held)}; on-chain minOut from the feeds minus 300 bps: ${whbarFmt(exitMin)}`);
    const before = await balance(FORK_WHBAR);
    await sendAs(rpc, OWNER, { to: vault, data: encodeFunctionData({ abi: takeVaultAbi, functionName: "exit", args: [TAKE, VAULT_EXIT_REASON.owner] }) });
    const after = await vc.take(TAKE);
    line(`exit(owner): take ${after.state}; vault ${whbarFmt(await balance(FORK_WHBAR))} + ${usdcFmt(await balance(FORK_USDC))}; WHBAR received ${whbarFmt((await balance(FORK_WHBAR)) - before)} (>= minOut: ${(await balance(FORK_WHBAR)) - before >= exitMin})`);
    await denied("a second exit", OWNER, encodeFunctionData({ abi: takeVaultAbi, functionName: "exit", args: [TAKE, VAULT_EXIT_REASON.owner] }));

    section("Summary");
    line(`take ${after.state}; vault ${whbarFmt(await balance(FORK_WHBAR))} (started with 5,000 WHBAR; the difference is pool fees and slippage)`);
    line(`forwarder served ${forwarder.requests()} JSON-RPC requests; no transaction left this machine`);

    if (KEEP) {
      line(`\n--keep: anvil stays up at ${anvil.url} (chain 296). Ctrl+C to stop.`);
      await new Promise<void>((resolve) => process.once("SIGINT", () => resolve()));
    }
  } finally {
    for (const cleanup of cleanups) await cleanup().catch(() => undefined);
  }
}

main().then(
  () => process.exit(process.exitCode ?? 0),
  (err: unknown) => {
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    process.exit(1);
  },
);
