// `npm run demo:deleverage [-- --drop=20] [--port=8547] [--keep]`  (also: `npm run demo:fork -- --vault`)
// S7 on a local fork of Hedera testnet (PROPOSAL 6.8 last paragraph, 6.18): the REAL Bonzo LendingPool and SaucerSwap router, a real TakeVault
// that owns a Bonzo position through the real BonzoAdapter, its HealthFactorBelow rule module registered (the deleverage variant), and the
// real FlashExecutor wired as the vault's executor. HBAR drops, a stranger pokes the module, and the module's poke runs the vault's flash
// deleverage: flash-borrow USDC, repay the vault's Bonzo debt, withdraw the vault's aWHBAR, swap to USDC on SaucerSwap, repay the loan.
// The health factor recovers above the committed target. Bonzo testnet cannot price assets and rejects deposits (README, Known gaps), so the
// fork supplies prices (feeds seeded from Chainlink), a no-op incentives controller and a pool at the oracle price (src/fork/bonzo.ts); the
// vault reads the SAME feeds as Chainlink-style feeds. Nothing is sent to Hedera: every transaction goes to anvil on localhost.
// Needs Foundry (anvil, forge) and network reads of the testnet relay and mirror node (the forwarder only reads them).
import { spawnSync } from "node:child_process";
import { createPublicClient, defineChain, encodeFunctionData, erc20Abi, formatUnits, getAddress, http, keccak256, maxUint256, parseAbi, toHex, type Address, type Hex } from "viem";
import { hederaTestnet } from "viem/chains";
import { loadEnv } from "../../src/config/env.js";
import { resolveNetwork } from "../../src/config/networks.js";
import { flashExecutorAbi } from "../../src/flash/abis.js";
import { deleverage as flashDeleverage, findReserve, readAssetPrices, readBonzoMarket, readUserAccountData, type FlashDeps } from "../../src/flash/index.js";
import {
  FORK_USDC,
  FORK_WHBAR,
  JsonRpcError,
  accountNumFor,
  createForkMirror,
  createJsonRpc,
  dealHts,
  deployArtifact,
  prepareBonzoFork,
  readArtifact,
  sendAs,
  setNativeBalance,
  startAnvil,
  startHtsForwarder,
} from "../../src/fork/index.js";
import { createMockHcsPublisher } from "../../src/hcs/index.js";
import { createLogger } from "../../src/lib/log.js";
import { createMirrorClient } from "../../src/lib/mirror.js";
import type { HederaPublicClient } from "../../src/lib/rpc.js";
import { ruleModuleAbi, ruleModuleFactoryAbi } from "../../src/rules/abis.js";
import { encodeCreateModule, nodeArg } from "../../src/rules/encode.js";
import { RULE_REASON, buildNodes, describeTree, treeFor, validateNodes } from "../../src/rules/spec.js";
import { takeVaultAbi } from "../../src/vault/abis.js";
import { createVaultClient } from "../../src/vault/client.js";
import {
  VAULT_DELEVERAGE_REASON,
  encodeApproveBorrowDelegation,
  encodeApproveDeleverageTemplate,
  encodeApproveRuleTemplate,
  encodeBonzoBorrow,
  encodeBonzoDeposit,
  encodeDeleverage,
  encodeExecute,
  encodeOpenTake,
  encodeRegisterRule,
  encodeSetAdapter,
  encodeSetDeleverageRoute,
  encodeSetFeed,
  encodeSetFlashExecutor,
  encodeSetLimits,
  packV1Path,
} from "../../src/vault/encode.js";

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

const DROP_PCT = Number(arg("drop") ?? "20");
const PORT = Number(arg("port") ?? "8547");
const KEEP = arg("keep") !== undefined;
const ROOT = process.cwd();
/** Fork-only accounts (addresses the network has never seen). */
const OWNER = getAddress("0x2222222222222222222222222222222222222222");
const OPERATOR = getAddress("0x3333333333333333333333333333333333333333");
const LP = getAddress("0x1111111111111111111111111111111111111111");
const KEEPER = getAddress("0x5555555555555555555555555555555555555555");
const STRANGER = getAddress("0x4444444444444444444444444444444444444444");
const TAKE = keccak256(toHex("vault-deleverage-fork-demo"));
const TAKE2 = keccak256(toHex("vault-deleverage-fork-demo-2"));
const TRIGGER_LEVEL = 1.25;
const TARGET_HF = 1.5;
const START_HF = 1.35;
const WHBAR = 10n ** 8n;

const line = (s = "") => process.stdout.write(`${s}\n`);
const section = (title: string) => line(`\n=== ${title} ${"=".repeat(Math.max(3, 74 - title.length))}`);
const quiet = (scope: string) => createLogger(scope, { level: "warn" });
const usd = (n: number) => `$${n.toLocaleString("en-US", { maximumFractionDigits: n < 1 ? 5 : 2 })}`;
const hfText = (wad: bigint) => (wad >= maxUint256 / 2n ? "no debt" : Number(formatUnits(wad, 18)).toFixed(4));
const whbarFmt = (v: bigint) => `${Number(formatUnits(v, 8)).toLocaleString("en-US", { maximumFractionDigits: 3 })} WHBAR`;
const usdcFmt = (v: bigint) => `${Number(formatUnits(v, 6)).toLocaleString("en-US", { maximumFractionDigits: 4 })} USDC`;

const poolAbi = parseAbi([
  "function deposit(address asset, uint256 amount, address onBehalfOf, uint16 referralCode)",
]);

function ensureArtifacts(): void {
  try {
    for (const [file, name] of [
      ["TakeVault.sol", "TakeVault"],
      ["BonzoAdapter.sol", "BonzoAdapter"],
      ["FlashExecutor.sol", "FlashExecutor"],
      ["DeleverageRuleModuleFactory.sol", "DeleverageRuleModuleFactory"],
      ["MockAggregator.sol", "MockAggregator"],
    ] as const) {
      readArtifact(ROOT, file, name);
    }
  } catch {
    line("building contracts (forge build)…");
    const r = spawnSync(process.execPath, ["scripts/dev/with-foundry.mjs", "--cwd", "contracts", "forge", "build"], { stdio: "inherit" });
    if (r.status !== 0) throw new Error("forge build failed");
  }
}

async function main(): Promise<void> {
  const env = loadEnv();
  const resolved = resolveNetwork(env, "testnet");
  const upstream = createMirrorClient(resolved.mirrorUrl);
  ensureArtifacts();
  let failed = false;

  section("Fork");
  const forwarder = await startHtsForwarder({ forkUrl: resolved.rpcUrl, mirrorUrl: resolved.mirrorUrl, chainId: 296, logger: quiet("fork:forwarder") });
  const anvil = await startAnvil({ forkUrl: forwarder.url, chainId: 296, port: PORT, logger: quiet("fork:anvil") });
  const cleanups: (() => Promise<unknown>)[] = [() => forwarder.close(), () => anvil.stop()];
  try {
    const rpc = createJsonRpc(anvil.url);
    const client = createPublicClient({ chain: defineChain({ ...hederaTestnet, rpcUrls: { default: { http: [anvil.url] } } }), transport: http(anvil.url) }) as HederaPublicClient;
    const forkBlock = await client.getBlockNumber();
    line(`anvil ${anvil.url} forked Hedera testnet at block ${forkBlock} through the HTS forwarder ${forwarder.url}`);
    for (const who of [OWNER, OPERATOR, LP, KEEPER, STRANGER]) await setNativeBalance(rpc, who, 10n ** 21n);
    line(`fork-only accounts: owner ${OWNER}, operator (the agent) ${OPERATOR}, keeper (pokes the module) ${KEEPER}`);

    section("World: what Bonzo testnet lacks, supplied on the fork");
    const world = await prepareBonzoFork({ rpc, client, env, mirrorUrl: resolved.mirrorUrl, root: ROOT, deployer: OPERATOR, logger: quiet("fork:bonzo") });
    line(`oracle ${world.oracle}: WHBAR <- ${world.feeds.hbarUsd} (${usd(world.hbarUsd())}), USDC <- ${world.feeds.usdcUsd}`);
    line(`SaucerSwap WHBAR/USDC pair ${world.pair} set to ${usd(world.hbarUsd())} per HBAR`);

    const fund = async (who: Address, whbar: bigint, usdc: bigint) => {
      const num = await accountNumFor(resolved.mirrorUrl, who);
      if (whbar > 0n) await dealHts(rpc, FORK_WHBAR, who, num, whbar * WHBAR);
      if (usdc > 0n) await dealHts(rpc, FORK_USDC, who, num, usdc * 10n ** 6n);
    };
    const approve = (from: Address, token: Address, spender: Address) =>
      sendAs(rpc, from, { to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, maxUint256] }) });
    const supply = async (from: Address, token: Address, amount: bigint) => {
      await approve(from, token, world.pool);
      await sendAs(rpc, from, { to: world.pool, data: encodeFunctionData({ abi: poolAbi, functionName: "deposit", args: [token, amount, from, 0] }) });
    };
    await fund(LP, 1_500_000n, 60_000n);
    await supply(LP, FORK_USDC, 50_000n * 10n ** 6n);
    await supply(LP, FORK_WHBAR, 1_000_000n * WHBAR);
    line("a liquidity provider supplied 50,000 USDC and 1,000,000 WHBAR to Bonzo");

    const forkMirror = createForkMirror({ rpc, upstream, fromBlock: forkBlock + 1n });
    const flash: FlashDeps = { env, mirror: forkMirror, rpc: client, logger: quiet("flash") };
    const market = await readBonzoMarket(flash);
    const usdcReserve = findReserve(market, "USDC")!;
    const whbarReserve = findReserve(market, "WHBAR")!;

    section("Deploy and configure (owner)");
    const vault = await deployArtifact(rpc, OWNER, readArtifact(ROOT, "TakeVault.sol", "TakeVault"), [OWNER, OPERATOR]);
    const adapter = await deployArtifact(rpc, OWNER, readArtifact(ROOT, "BonzoAdapter.sol", "BonzoAdapter"), [world.pool]);
    const executor = await deployArtifact(rpc, OPERATOR, readArtifact(ROOT, "FlashExecutor.sol", "FlashExecutor"), [world.provider, world.router, OPERATOR]);
    const factoryArtifact = readArtifact(ROOT, "DeleverageRuleModuleFactory.sol", "DeleverageRuleModuleFactory");
    const factory = await deployArtifact(rpc, OPERATOR, factoryArtifact, []);
    line(`TakeVault ${vault} (owner ${OWNER}, operator ${OPERATOR})`);
    line(`BonzoAdapter ${adapter}; FlashExecutor ${executor}; DeleverageRuleModuleFactory ${factory}`);
    await sendAs(rpc, OPERATOR, { to: executor, data: encodeFunctionData({ abi: parseAbi(["function setVault(address)"]), functionName: "setVault", args: [vault] }) });
    line("operator registered the vault on the executor (executor.setVault): the vault may now call its strategies, as the position owner");
    const asOwner = (data: Hex) => sendAs(rpc, OWNER, { to: vault, data });
    const asOperator = (data: Hex) => sendAs(rpc, OPERATOR, { to: vault, data });
    await asOwner(encodeSetAdapter(adapter, true));
    await asOwner(encodeSetLimits(FORK_WHBAR, 20_000n * WHBAR, 40_000n * WHBAR));
    await asOwner(encodeSetFeed(FORK_WHBAR, world.feeds.hbarUsd, 3_600));
    await asOwner(encodeSetFeed(FORK_USDC, world.feeds.usdcUsd, 3_600));
    await asOwner(encodeSetFeed(whbarReserve.aToken, world.feeds.hbarUsd, 3_600)); // the aToken is valued like its underlying (exit minOut)
    await asOwner(encodeSetFlashExecutor(executor));
    const moduleCodehash = (await client.readContract({ address: factory, abi: ruleModuleFactoryAbi, functionName: "moduleCodehash" })) as Hex;
    await asOwner(encodeApproveRuleTemplate(moduleCodehash, true));
    await asOwner(encodeApproveDeleverageTemplate(moduleCodehash, true));
    const vc = createVaultClient({ env, network: "testnet", rpc: client, address: vault });
    line(`owner: Bonzo adapter allowed, WHBAR limits, feeds (Chainlink-style, the same ones the oracle reads), flashExecutor ${await vc.flashExecutor()}`);
    line(`owner approved the deleverage module template ${moduleCodehash.slice(0, 18)}… for registration AND for deleverage (deleverageTemplateApproved: ${await vc.deleverageTemplateApproved(moduleCodehash)})`);

    section("The vault's Bonzo position (operator, through the vault)");
    await fund(vault, 10_000n, 0n);
    await asOperator(encodeOpenTake(TAKE, [{ adapter, path: packV1Path([whbarReserve.aToken, FORK_WHBAR]), maxSlippageBps: 300 }]));
    await asOperator(encodeExecute(TAKE, adapter, encodeBonzoDeposit(FORK_WHBAR, 10_000n * WHBAR, whbarReserve.aToken)));
    const supplied = await readUserAccountData(flash, vault);
    const usdcPrice = (await readAssetPrices(flash, [FORK_USDC])).get(FORK_USDC)!;
    // borrow so the position starts at a health factor of START_HF: debt = collateral * liquidation threshold / HF
    const debtBase = (supplied.totalCollateralBase * supplied.liquidationThresholdBps * 1_000n) / (BigInt(Math.round(START_HF * 1_000)) * 10_000n);
    const borrowUnits = (debtBase * 10n ** 6n) / usdcPrice;
    await asOwner(encodeApproveBorrowDelegation(usdcReserve.variableDebtToken, adapter, maxUint256));
    await asOperator(encodeExecute(TAKE, adapter, encodeBonzoBorrow(FORK_USDC, borrowUnits)));
    const opened = await readUserAccountData(flash, vault);
    line(`vault supplied 10,000 WHBAR (${usd(Number(formatUnits(supplied.totalCollateralBase, 8)))}) and borrowed ${usdcFmt(borrowUnits)} on Bonzo: health factor ${hfText(opened.healthFactor)}`);
    line(`the position belongs to the VAULT (${vault}); the operator account holds none: ${hfText((await readUserAccountData(flash, OPERATOR)).healthFactor)}`);

    section(`Commit the deleverage and register the rule (operator): HF < ${TRIGGER_LEVEL} -> flash deleverage to ${TARGET_HF}`);
    const planned = await flashDeleverage.planDeleverageRoute(flash, { vault, debtAsset: "USDC", collateralAsset: "HBAR", triggerLevel: TRIGGER_LEVEL, targetHealthFactor: TARGET_HF, slippageBps: 300 });
    line(`sized from readBonzoState: debt ${usdcFmt(planned.debtUnits)}, flash premium ${planned.premiumBps} bps -> cap maxRepay ${usdcFmt(planned.route.maxRepay)} (a poke that finds HF ${(Number(planned.sizing.assumedTriggerWad) / 1e18).toFixed(2)} would need ${(Number(planned.sizing.neededFractionWad) / 1e16).toFixed(1)}% of the debt, +10% margin; the vault repays what it needs at the time), target ${TARGET_HF}, slippage ${planned.route.maxSlippageBps} bps`);
    await asOperator(encodeSetDeleverageRoute(TAKE, planned.route));
    const committed = await vc.deleverageRoute(TAKE);
    line(`committed on the vault: ${committed ? `maxRepay ${usdcFmt(committed.maxRepay)}, target ${hfText(committed.targetHealthFactor)}, ${committed.maxSlippageBps} bps` : "NOT SET"} (nobody can change it, a module only decides when)`);
    const tree = treeFor([{ kind: "healthFactorBelow", market: "bonzo", pool: world.pool, levelWad: BigInt(Math.round(TRIGGER_LEVEL * 1e9)) * 10n ** 9n }]);
    const nodes = buildNodes(tree);
    if (validateNodes(nodes).length > 0) throw new Error(`invalid rule: ${validateNodes(nodes).join("; ")}`);
    const nodeArgs = nodes.map(nodeArg);
    const CHECK_INTERVAL_SEC = 3_600; // the module's scheduled self-check interval (part of its identity)
    const module = getAddress((await client.readContract({ address: factory, abi: ruleModuleFactoryAbi, functionName: "predict", args: [vault, TAKE, nodeArgs, CHECK_INTERVAL_SEC] })) as string);
    await sendAs(rpc, OPERATOR, { to: factory, data: encodeCreateModule(vault, TAKE, nodes, CHECK_INTERVAL_SEC) });
    await asOperator(encodeRegisterRule(TAKE, module));
    const take = await vc.take(TAKE);
    line(`rule module ${module}: ${describeTree(tree)}`);
    line(`registered on the vault: ${take.rule === module} (the vault re-runs check() itself, and requires the HEALTH reason, before it deleverages)`);

    const denied = async (label: string, from: Address, data: Hex) => {
      try {
        await rpc.call("eth_call", [{ from, to: vault, data }, "latest"]);
        line(`  ${label}: NOT DENIED (unexpected)`);
        failed = true;
      } catch (err) {
        let reason = err instanceof Error ? err.message : String(err);
        if (err instanceof JsonRpcError && err.data) {
          try {
            const { decodeErrorResult } = await import("viem");
            const d = decodeErrorResult({ abi: takeVaultAbi, data: err.data as Hex });
            reason = `${d.errorName}(${(d.args ?? []).map(String).join(", ")})`;
          } catch {
            reason = `revert ${String(err.data)}`;
          }
        }
        line(`  ${label}: DENIED on-chain -> ${reason}`);
      }
    };
    line("who can deleverage:");
    await denied("a stranger calls vault.deleverage", STRANGER, encodeDeleverage(TAKE));
    await denied("the module calls vault.deleverage while the position is healthy (check() is false)", module, encodeDeleverage(TAKE, VAULT_DELEVERAGE_REASON));
    await asOperator(encodeOpenTake(TAKE2, [{ adapter, path: packV1Path([whbarReserve.aToken, FORK_WHBAR]), maxSlippageBps: 300 }]));
    await asOperator(encodeSetDeleverageRoute(TAKE2, planned.route));
    await denied("this take's module calls vault.deleverage for ANOTHER take", module, encodeDeleverage(TAKE2, VAULT_DELEVERAGE_REASON));

    section(`HBAR drops ${DROP_PCT}%`);
    const [before] = [await readUserAccountData(flash, vault)];
    const target = world.hbarUsd() * (1 - DROP_PCT / 100);
    await world.setHbarUsd(target);
    const hit = await readUserAccountData(flash, vault);
    const [triggered, reason] = (await client.readContract({ address: module, abi: ruleModuleAbi, functionName: "check" })) as readonly [boolean, number];
    line(`HBAR ${usd(target)} (feed and pool): vault health factor ${hfText(before.healthFactor)} -> ${hfText(hit.healthFactor)} (liquidatable below 1.0000)`);
    line(`module.check(): triggered ${triggered}, reason ${reason} (${reason === RULE_REASON.healthFactorBelow ? "HealthFactorBelow" : "?"})`);
    const preview = await vc.previewDeleverage(TAKE);
    line(`vault.previewDeleverage: repay ${usdcFmt(preview.repay)}, sell ${whbarFmt(preview.sold)}, on-chain minOut ${usdcFmt(preview.minOut)} (Chainlink value of the sale less 300 bps; covers repayment + premium)`);

    section("Anyone pokes the module: the vault runs the flash deleverage");
    const debtBefore = (await client.readContract({ address: usdcReserve.variableDebtToken, abi: erc20Abi, functionName: "balanceOf", args: [vault] })) as bigint;
    const aBefore = (await client.readContract({ address: whbarReserve.aToken, abi: erc20Abi, functionName: "balanceOf", args: [vault] })) as bigint;
    const fromBlock = await client.getBlockNumber();
    const receipt = await sendAs(rpc, KEEPER, { to: module, data: encodeFunctionData({ abi: ruleModuleAbi, functionName: "poke" }) });
    const after = await readUserAccountData(flash, vault);
    const debtAfter = (await client.readContract({ address: usdcReserve.variableDebtToken, abi: erc20Abi, functionName: "balanceOf", args: [vault] })) as bigint;
    const aAfter = (await client.readContract({ address: whbarReserve.aToken, abi: erc20Abi, functionName: "balanceOf", args: [vault] })) as bigint;
    const outcome = await flashDeleverage.readDeleverageOutcome(client, vault, TAKE, fromBlock + 1n);
    line(`poke() by ${KEEPER} (tx ${receipt.transactionHash.slice(0, 18)}…)`);
    if (outcome?.kind === "deleveraged") {
      line(`vault event Deleveraged: repaid ${usdcFmt(outcome.repaid)} with a flash loan, sold ${whbarFmt(outcome.collateralSold)} of aWHBAR collateral (minOut ${usdcFmt(outcome.minOut)})`);
    } else {
      line(`vault event: ${outcome ? JSON.stringify(outcome, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) : "none"}`);
    }
    if (outcome?.kind !== "deleveraged") {
      // Why did the flash path fail? Replay the vault's self-call (the part `deleverage` wraps in try/catch) and print its revert.
      try {
        await rpc.call("eth_call", [{ from: vault, to: vault, data: encodeFunctionData({ abi: takeVaultAbi, functionName: "runDeleverage", args: [TAKE] }) }, "latest"]);
        line("diagnosis: runDeleverage did not revert when replayed");
      } catch (err) {
        const data = err instanceof JsonRpcError ? String(err.data ?? "") : "";
        let why = data || (err instanceof Error ? err.message : String(err));
        try {
          const { decodeErrorResult } = await import("viem");
          const d = decodeErrorResult({ abi: [...takeVaultAbi, ...flashExecutorAbi, ...parseAbi(["error Error(string)"])], data: data as Hex });
          why = `${d.errorName}(${(d.args ?? []).map(String).join(", ")})`;
        } catch {
          // keep the raw data
        }
        line(`diagnosis: the flash deleverage reverted with ${why}`);
      }
    }
    line(`debt ${usdcFmt(debtBefore)} -> ${usdcFmt(debtAfter)}; collateral ${whbarFmt(aBefore)} -> ${whbarFmt(aAfter)}`);
    line(`health factor ${hfText(hit.healthFactor)} -> ${hfText(after.healthFactor)} (committed target ${TARGET_HF})`);
    const exec = async (token: Address) => ((await client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [executor] })) as bigint);
    line(`executor holds ${usdcFmt(await exec(FORK_USDC))} + ${whbarFmt(await exec(FORK_WHBAR))} afterwards (nothing stranded)`);
    const state = await vc.take(TAKE);
    line(`take on the vault: ${state.state} (a deleverage is not an exit; the module keeps watching)`);
    const ok = outcome?.kind === "deleveraged" && after.healthFactor >= BigInt(Math.round(TARGET_HF * 1e9)) * 10n ** 9n && state.state === "open";
    if (!ok) failed = true;

    section("FLASH_EXECUTED (mock HCS publisher, nothing sent)");
    const hcs = createMockHcsPublisher();
    if (outcome) {
      await flashDeleverage.publishDeleverageExecuted(hcs, {
        takeId: TAKE,
        vault,
        module,
        outcome,
        hfBefore: Number(formatUnits(hit.healthFactor, 18)),
        hfAfter: after.healthFactor >= maxUint256 / 2n ? null : Number(formatUnits(after.healthFactor, 18)),
        txId: receipt.transactionHash,
        dryRun: false,
      });
    }
    for (const env2 of hcs.ofType("FLASH_EXECUTED")) line(`FLASH_EXECUTED take ${String(env2.takeId).slice(0, 18)}…: ${JSON.stringify(env2.body, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);

    section("Summary");
    line(ok ? `PASS: HBAR -${DROP_PCT}% took the vault from HF ${hfText(opened.healthFactor)} to ${hfText(hit.healthFactor)}; one poke() restored ${hfText(after.healthFactor)} through the flash executor, the take is still open.` : "FAIL: the deleverage did not restore the target (see above)");
    line(`forwarder served ${forwarder.requests()} JSON-RPC requests; no transaction left this machine`);

    if (KEEP) {
      line(`\n--keep: anvil stays up at ${anvil.url} (chain 296). Ctrl+C to stop.`);
      await new Promise<void>((resolve) => process.once("SIGINT", () => resolve()));
    }
  } finally {
    for (const cleanup of cleanups) await cleanup().catch(() => undefined);
  }
  if (failed) process.exitCode = 1;
}

main().then(
  () => process.exit(process.exitCode ?? 0),
  (err: unknown) => {
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    process.exit(1);
  },
);
