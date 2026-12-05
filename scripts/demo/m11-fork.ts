// `npm run demo:fork [-- --drop=12] [--port=8545] [--keep]`
// M11 on a local fork of Hedera testnet: the real Bonzo LendingPool, SaucerSwap router and HTS tokens, driven by the agent's own flash
// planner, executor, policy engine and liquidation monitor. Bonzo testnet cannot price assets and its incentives controller rejects
// deposits (README, Known gaps), so the fork supplies prices (feeds seeded from Chainlink's Hedera testnet answers), a no-op incentives
// controller and a SaucerSwap WHBAR/USDC pool at the oracle price.
// Nothing is sent to Hedera: every transaction goes to anvil on localhost (the forwarder only reads the relay and the mirror node), and
// Postgres state lives in a throwaway schema. Needs Foundry (anvil, forge) and the local Postgres.
import { spawnSync } from "node:child_process";
import { createPublicClient, defineChain, encodeFunctionData, erc20Abi, formatUnits, getAddress, http, maxUint256, parseAbi, type Address } from "viem";
import { hederaTestnet } from "viem/chains";
import { getCatalog } from "../../src/catalog/index.js";
import { borrowerFor, loadEnv, requireOperator, type Env } from "../../src/config/env.js";
import { resolveNetwork } from "../../src/config/networks.js";
import { createTestDb } from "../../src/db/testing.js";
import { executeFlash, planFlash, readAssetPrices, readBonzoMarket, readUserAccountData, findReserve, type FlashDeps, type FlashPlanRequest } from "../../src/flash/index.js";
import {
  FORK_USDC,
  FORK_WHBAR,
  accountNumFor,
  createForkMirror,
  createForkSender,
  createJsonRpc,
  dealHts,
  deployArtifact,
  prepareBonzoFork,
  readArtifact,
  sendAs,
  startAnvil,
  startHtsForwarder,
} from "../../src/fork/index.js";
import { createMockHcsPublisher } from "../../src/hcs/index.js";
import { createLogger } from "../../src/lib/log.js";
import { createMirrorClient } from "../../src/lib/mirror.js";
import { hederaIdToEvmAddress, type HederaPublicClient } from "../../src/lib/rpc.js";
import { createPolicyEngine } from "../../src/policy/index.js";
import { createFlashExecutorDecoder } from "../../src/services/decoders.js";
import { ProfileSchema, type FlashRun } from "../../src/shared/schemas.js";
import { createChainlinkPriceSource } from "../../src/watcher/chainlink.js";
import { startLiquidationMonitor } from "../../src/watcher/liquidation/index.js";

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

const DROP_PCT = Number(arg("drop") ?? "12");
const PORT = Number(arg("port") ?? "8545");
const KEEP = arg("keep") !== undefined;
const ROOT = process.cwd();
/** Fork-only liquidity provider: an address the network has never seen. */
const LP = getAddress("0x1111111111111111111111111111111111111111");

const line = (s = "") => process.stdout.write(`${s}\n`);
const section = (title: string) => line(`\n=== ${title} ${"=".repeat(Math.max(3, 74 - title.length))}`);
const usd = (n: number) => `$${n.toLocaleString("en-US", { maximumFractionDigits: n < 1 ? 5 : 2 })}`;
const hf = (wad: bigint) => (wad >= maxUint256 / 2n ? "no debt" : Number(formatUnits(wad, 18)).toFixed(3));
const quiet = (scope: string) => createLogger(scope, { level: "warn" });

const poolAbi = parseAbi([
  "function deposit(address asset, uint256 amount, address onBehalfOf, uint16 referralCode)",
  "function borrow(address asset, uint256 amount, uint256 interestRateMode, uint16 referralCode, address onBehalfOf)",
]);
const debtTokenAbi = parseAbi(["function approveDelegation(address delegatee, uint256 amount)"]);

interface Row {
  strategy: string;
  status: string;
  hfBefore: string;
  hfAfter: string;
  profit: string;
  tx: string;
}

function ensureArtifacts(): void {
  try {
    readArtifact(ROOT, "FlashExecutor.sol", "FlashExecutor");
    readArtifact(ROOT, "MockAggregator.sol", "MockAggregator");
    readArtifact(ROOT, "HtsSystemContract.sol", "HtsSystemContract");
  } catch {
    line("building contracts (forge build)…");
    const r = spawnSync(process.execPath, ["scripts/dev/with-foundry.mjs", "--cwd", "contracts", "forge", "build"], { stdio: "inherit" });
    if (r.status !== 0) throw new Error("forge build failed");
  }
}

async function main(): Promise<void> {
  const env = loadEnv();
  const operator = requireOperator(env, "testnet");
  const borrower = borrowerFor(env);
  if (!borrower) throw new Error("HEDERA_TESTNET_BORROWER_ID / _KEY are needed (the liquidation target)");
  const resolved = resolveNetwork(env, "testnet");
  const upstream = createMirrorClient(resolved.mirrorUrl);
  const aliasOf = async (id: string) => getAddress((await upstream.getAccount(id)).evm_address ?? hederaIdToEvmAddress(id));
  const operatorAddr = await aliasOf(operator.accountId);
  const borrowerAddr = await aliasOf(borrower.accountId);
  ensureArtifacts();

  section("Fork");
  const forwarder = await startHtsForwarder({ forkUrl: resolved.rpcUrl, mirrorUrl: resolved.mirrorUrl, chainId: 296, logger: quiet("fork:forwarder") });
  const anvil = await startAnvil({ forkUrl: forwarder.url, chainId: 296, port: PORT, logger: quiet("fork:anvil") });
  const db = await createTestDb();
  const cleanups: (() => Promise<unknown>)[] = [() => forwarder.close(), () => anvil.stop(), async () => db?.drop()];
  try {
    if (!db) throw new Error("Postgres is not reachable (start the lives-pg container): the monitor and flash_runs need it");
    const rpc = createJsonRpc(anvil.url);
    const client = createPublicClient({ chain: defineChain({ ...hederaTestnet, rpcUrls: { default: { http: [anvil.url] } } }), transport: http(anvil.url) }) as HederaPublicClient;
    const forkBlock = await client.getBlockNumber();
    line(`anvil ${anvil.url} forked Hedera testnet at block ${forkBlock} through the HTS forwarder ${forwarder.url}`);
    line(`operator ${operator.accountId} (${operatorAddr}), borrower ${borrower.accountId} (${borrowerAddr})`);

    section("World: what Bonzo testnet lacks, supplied on the fork");
    const world = await prepareBonzoFork({ rpc, client, env, mirrorUrl: resolved.mirrorUrl, root: ROOT, deployer: operatorAddr, logger: quiet("fork:bonzo") });
    line(`incentives controller(s) ${world.patchedControllers.join(", ")} -> no-op`);
    line(`oracle ${world.oracle}: WHBAR <- ${world.feeds.hbarUsd} (${usd(world.hbarUsd())}), USDC <- ${world.feeds.usdcUsd}, other reserves <- placeholder`);
    line(`SaucerSwap WHBAR/USDC pair ${world.pair} set to ${usd(world.hbarUsd())} per HBAR`);

    section("Funding (fork balances)");
    const fund = async (who: Address, whbar: bigint, usdc: bigint) => {
      const num = await accountNumFor(resolved.mirrorUrl, who);
      if (whbar > 0n) await dealHts(rpc, FORK_WHBAR, who, num, whbar * 10n ** 8n);
      if (usdc > 0n) await dealHts(rpc, FORK_USDC, who, num, usdc * 10n ** 6n);
      line(`${who} (0.0.${num}): ${whbar.toLocaleString()} WHBAR, ${usdc.toLocaleString()} USDC`);
    };
    await fund(LP, 1_500_000n, 60_000n);
    await fund(borrowerAddr, 5_000n, 0n);
    await fund(operatorAddr, 10_000n, 0n);

    const approve = (from: Address, token: Address, spender: Address) =>
      sendAs(rpc, from, { to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, maxUint256] }) });
    const deposit = async (from: Address, token: Address, amount: bigint) => {
      await approve(from, token, world.pool);
      await sendAs(rpc, from, { to: world.pool, data: encodeFunctionData({ abi: poolAbi, functionName: "deposit", args: [token, amount, from, 0] }) });
    };

    section("Seed reserves");
    await deposit(LP, FORK_USDC, 50_000n * 10n ** 6n);
    await deposit(LP, FORK_WHBAR, 1_000_000n * 10n ** 8n);
    line(`LP supplied 50,000 USDC and 1,000,000 WHBAR to Bonzo`);

    // FlashDeps for reads before the executor exists.
    const forkMirror = createForkMirror({ rpc, upstream, fromBlock: forkBlock + 1n });
    const readDeps = { env, mirror: forkMirror, rpc: client } as FlashDeps;

    section("Borrower opens a max-LTV position");
    await deposit(borrowerAddr, FORK_WHBAR, 5_000n * 10n ** 8n);
    const before = await readUserAccountData(readDeps, borrowerAddr);
    const usdcPrice = (await readAssetPrices(readDeps, [FORK_USDC])).get(FORK_USDC)!;
    const borrowUnits = (before.availableBorrowsBase * 10n ** 6n * 99n) / (usdcPrice * 100n);
    await sendAs(rpc, borrowerAddr, { to: world.pool, data: encodeFunctionData({ abi: poolAbi, functionName: "borrow", args: [FORK_USDC, borrowUnits, 2n, 0, borrowerAddr] }) });
    const opened = await readUserAccountData(readDeps, borrowerAddr);
    line(`5,000 WHBAR collateral (${usd(Number(formatUnits(opened.totalCollateralBase, 8)))}), borrowed ${formatUnits(borrowUnits, 6)} USDC at 99% of max LTV`);
    line(`health factor ${hf(opened.healthFactor)} (liquidatable below 1.000)`);

    section("Agent: FlashExecutor, policy engine, fork transport");
    const flashArtifact = readArtifact(ROOT, "FlashExecutor.sol", "FlashExecutor");
    const executor = await deployArtifact(rpc, operatorAddr, flashArtifact, [world.provider, world.router, operatorAddr]);
    line(`FlashExecutor deployed at ${executor} (operator ${operatorAddr})`);
    try {
      await sendAs(rpc, operatorAddr, { to: executor, data: encodeFunctionData({ abi: flashArtifact.abi, functionName: "setup" }) });
      line("setup(): reserves associated");
    } catch {
      line("setup(): skipped (the HTS emulation has no associateToken for contracts; it does not enforce associations either)");
    }
    const hcs = createMockHcsPublisher();
    const prices = createChainlinkPriceSource({
      network: "testnet",
      rpc: client,
      // The same feeds the fork's oracle reads, so the agent and Bonzo see one price.
      feeds: {
        "HBAR/USD": { address: world.feeds.hbarUsd, deviationPct: 0.5 },
        "USDC/USD": { address: world.feeds.usdcUsd, deviationPct: 0.5 },
        ...Object.fromEntries(["XSAUCE/USD", "KARATE/USD", "HBARX/USD", "SAUCE/USD"].map((pair) => [pair, { address: world.feeds.placeholder, deviationPct: 0.5 }])),
      },
      pollIntervalMs: 1_000,
      logger: quiet("chainlink"),
    });
    const sender = createForkSender({ rpc, accountId: operator.accountId, address: operatorAddr, knownAccounts: { [borrowerAddr]: borrower.accountId } });
    // LIVE_TX only reaches the fork sender: no Hedera client exists in this process.
    const forkEnv: Env = { ...env, NETWORK: "testnet", LIVE_TX: true, FLASH_EXECUTOR_TESTNET: executor };
    const policy = createPolicyEngine({
      network: "testnet",
      profile: ProfileSchema.parse({ userId: "fork-demo", riskDial: 3, maxLeverage: 3, autonomyThresholdUsd: 1_000 }),
      db: db.pool,
      prices,
      catalog: getCatalog("testnet"),
      hcs,
      allowedContracts: [executor],
      decoders: [createFlashExecutorDecoder(executor)],
      logger: quiet("policy"),
    });
    const flash: FlashDeps = { env: forkEnv, mirror: forkMirror, rpc: client, db: db.pool, hcs, policy, prices, executorAddress: executor, sender, operatorAddress: operatorAddr, logger: quiet("flash") };
    line("planFlash / executeFlash / policy engine / liquidation monitor: the agent's code, with a fork mirror and a fork sender");

    const rows: Row[] = [];
    const record = (strategy: string, run: FlashRun, profitLabel = "") => {
      const hash = run.txId ? sender.hashOf(run.txId) : undefined;
      rows.push({
        strategy,
        status: run.status,
        hfBefore: run.hfBefore === null || run.hfBefore === undefined ? "no debt" : run.hfBefore.toFixed(3),
        hfAfter: run.hfAfter === null || run.hfAfter === undefined ? "no debt" : run.hfAfter.toFixed(3),
        profit: profitLabel,
        tx: hash ?? run.error ?? "",
      });
      line(`  -> ${run.status}${run.error ? `: ${run.error}` : ""}${hash ? `  fork tx ${hash}` : ""}`);
    };
    const runStrategy = async (label: string, request: FlashPlanRequest) => {
      line(`\n${label}`);
      try {
        const plan = await planFlash(flash, request);
        line(`  plan: HF ${plan.hfBefore?.toFixed(3) ?? "no debt"} -> ${plan.hfAfterExpected?.toFixed(3) ?? "?"}, premium ${plan.premium}, minOut ${plan.minOut}, simulation ${plan.simulationOk ? "ok" : "FAILED"}`);
        record(label, await executeFlash(flash, plan));
      } catch (err) {
        line(`  -> not planned: ${err instanceof Error ? err.message : String(err)}`);
        rows.push({ strategy: label, status: "not planned", hfBefore: "", hfAfter: "", profit: "", tx: err instanceof Error ? err.message : String(err) });
      }
    };

    section("Operator: leverage loop, deleverage, collateral swap");
    const market = await readBonzoMarket(readDeps);
    const usdcReserve = findReserve(market, "USDC")!;
    const whbarReserve = findReserve(market, "WHBAR")!;
    await deposit(operatorAddr, FORK_WHBAR, 10_000n * 10n ** 8n);
    await sendAs(rpc, operatorAddr, { to: usdcReserve.variableDebtToken, data: encodeFunctionData({ abi: debtTokenAbi, functionName: "approveDelegation", args: [executor, maxUint256] }) });
    await approve(operatorAddr, whbarReserve.aToken, executor);
    line("operator supplied 10,000 WHBAR, delegated USDC credit to the executor and approved its aWHBAR (the strategies' preconditions)");
    await runStrategy("leverageLoop 150 USDC -> WHBAR", { strategy: "leverageLoop", assets: ["USDC", "WHBAR"], amount: "150000000", maxLeverage: 3, targetHealthFactor: 1.5, slippageBps: 100 });
    await runStrategy("deleverage 75 USDC", { strategy: "deleverage", assets: ["USDC", "WHBAR"], amount: "75000000", targetHealthFactor: 1.5, slippageBps: 100 });
    await runStrategy("collateralSwap WHBAR -> 50 USDC", { strategy: "collateralSwap", assets: ["WHBAR", "USDC"], amount: "50000000", targetHealthFactor: 1.5, slippageBps: 100 });

    section(`Liquidation: HBAR drops ${DROP_PCT}%, the monitor reacts`);
    const monitor = startLiquidationMonitor({ flash, db: db.pool, mirror: forkMirror, prices, minProfit: "1", pollIntervalMs: 60_000, cooldownMs: 10_000, logger: quiet("liquidation") });
    cleanups.unshift(() => monitor.stop());
    await monitor.discover();
    line(`monitor found ${monitor.knownBorrowers().length} positions from Deposit/Borrow logs`);
    const target = world.hbarUsd() * (1 - DROP_PCT / 100);
    await world.setHbarUsd(target);
    const underwater = await readUserAccountData(readDeps, borrowerAddr);
    line(`HBAR ${usd(target)} (feed and pool): borrower health factor ${hf(underwater.healthFactor)}`);
    const started = Date.now();
    let liquidation: FlashRun | undefined;
    while (!liquidation && Date.now() - started < 45_000) {
      await new Promise((r) => setTimeout(r, 1_000));
      const res = await db.pool.query<{ id: string }>(`SELECT id FROM flash_runs WHERE strategy = 'liquidation' AND status IN ('settled', 'failed') LIMIT 1`);
      if (res.rows[0]) {
        const row = await db.pool.query<{ status: string; tx_id: string | null; profit: string | null; hf_before: number | null; hf_after: number | null; error: string | null }>(
          `SELECT status, tx_id, profit, hf_before, hf_after, error FROM flash_runs WHERE id = $1`,
          [res.rows[0].id],
        );
        const r = row.rows[0]!;
        liquidation = { id: res.rows[0].id, strategy: "liquidation", takeId: null, status: r.status as FlashRun["status"], txId: r.tx_id ?? undefined, premium: "0", hfBefore: r.hf_before, hfAfter: r.hf_after, profit: r.profit ?? undefined, error: r.error ?? undefined };
      }
    }
    if (!liquidation) {
      line("no tick-driven attempt within 45 s; running one monitor cycle");
      const outcomes = await monitor.cycle();
      const attempted = outcomes.find((o) => o.status === "attempted");
      if (attempted?.status === "attempted") liquidation = attempted.run;
      else line(`monitor outcomes: ${JSON.stringify(outcomes)}`);
    } else {
      line(`price tick -> monitor -> planFlash(liquidation) -> policy -> simulation -> fork send, ${((Date.now() - started) / 1000).toFixed(1)} s after the drop`);
    }
    if (liquidation) {
      const after = await readUserAccountData(readDeps, borrowerAddr);
      const profit = liquidation.profit ? `${formatUnits(BigInt(liquidation.profit), 6)} USDC` : "";
      line(`liquidation ${liquidation.status}; operator profit ${profit}; borrower health factor ${hf(underwater.healthFactor)} -> ${hf(after.healthFactor)}`);
      record("liquidation (monitor)", { ...liquidation, hfBefore: Number(formatUnits(underwater.healthFactor, 18)), hfAfter: Number(formatUnits(after.healthFactor, 18)) }, profit);
    }

    section("Summary");
    const widths = [34, 10, 9, 9, 16];
    const cell = (s: string, w: number) => (s.length > w ? `${s.slice(0, w - 1)}…` : s.padEnd(w));
    line(["strategy", "status", "HF before", "HF after", "profit"].map((h, i) => cell(h, widths[i]!)).join(" ") + " fork tx / error");
    for (const r of rows) line([r.strategy, r.status, r.hfBefore, r.hfAfter, r.profit].map((v, i) => cell(v, widths[i]!)).join(" ") + ` ${r.tx}`);
    line(`\nFLASH_EXECUTED envelopes built: ${hcs.ofType("FLASH_EXECUTED").length} (mock HCS publisher, nothing sent)`);
    line(`forwarder served ${forwarder.requests()} JSON-RPC requests; no transaction left this machine`);

    if (KEEP) {
      line(`\n--keep: anvil stays up at ${anvil.url} (chain 296). Ctrl+C to stop.`);
      await new Promise<void>((resolve) => process.once("SIGINT", () => resolve()));
    }
  } finally {
    for (const cleanup of cleanups) await cleanup().catch(() => undefined);
  }
}

// S7: `npm run demo:fork -- --vault` runs the vault-owned position + rule-module flash deleverage demo instead (scripts/demo/vault-deleverage-fork.ts).
if (arg("vault") !== undefined) {
  await import("./vault-deleverage-fork.js");
} else {
  main().then(
    () => process.exit(0),
    (err: unknown) => {
      console.error(err instanceof Error ? err.stack ?? err.message : String(err));
      process.exit(1);
    },
  );
}
