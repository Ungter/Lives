// Readiness check for the must-have prototype. Never prints secret values.
// Usage: npm run doctor
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import net from "node:net";
import { AccountId, PrivateKey } from "@hiero-ledger/sdk";
import { createPublicClient, http, parseAbi } from "viem";
import { CHAINLINK_FEEDS, createChainlinkPriceSource } from "../../src/watcher/chainlink.js";
import { PYTH_FEED_IDS } from "../../src/watcher/feeds.js";
import { SAUCERSWAP_DEPLOYMENTS } from "../../src/venues/saucerswap/addresses.js";
import { STADER_MAINNET } from "../../src/venues/stader/abi.js";

type Level = "ok" | "warn" | "fail";
const results: { level: Level; area: string; msg: string }[] = [];
const add = (level: Level, area: string, msg: string) => results.push({ level, area, msg });

try {
  process.loadEnvFile();
} catch {
  console.error("No .env file found in the project root.");
  process.exit(1);
}

const env = (name: string): string | undefined => {
  const v = process.env[name]?.trim();
  return !v || v === "0.0." || v === "0x" ? undefined : v;
};

async function getJson(url: string, init?: RequestInit): Promise<{ status: number; body: any }> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15000) });
    const text = await res.text();
    let body: any = null;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: res.status, body };
  } catch (err) {
    return { status: 0, body: String(err) };
  }
}

// ---------------------------------------------------------------- tools
// New PATH entries only reach terminals opened after an install, so look in the Foundry and uv tool dirs too (as scripts/dev/with-foundry.mjs does).
const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
const toolEnv = {
  ...process.env,
  [pathKey]: [join(homedir(), ".foundry", "bin"), join(homedir(), ".local", "bin"), process.env[pathKey] ?? ""].join(delimiter),
};
for (const [tool, args] of [["forge", ["--version"]], ["halmos", ["--version"]], ["docker", ["--version"]]] as const) {
  const r = spawnSync(`${tool} ${args.join(" ")}`, { shell: true, encoding: "utf8", env: toolEnv });

  if (r.status === 0) add("ok", "tools", `${tool}: ${(r.stdout || r.stderr).trim().split("\n")[0]}`);
  else add(tool === "docker" ? "warn" : "fail", "tools", `${tool} not found${tool === "halmos" ? " (uv tool install halmos)" : tool === "forge" ? " (install Foundry with foundryup)" : ""}`);
}

// ---------------------------------------------------------------- database
{
  const url = env("DATABASE_URL");
  if (!url) add("fail", "database", "DATABASE_URL not set");
  else {
    let host = "localhost", port = 5432;
    try { const u = new URL(url); host = u.hostname || host; port = Number(u.port || 5432); } catch {}
    const up = await new Promise<boolean>((resolve) => {
      const s = net.createConnection({ host, port, timeout: 3000 });
      s.on("connect", () => { s.destroy(); resolve(true); });
      s.on("error", () => resolve(false));
      s.on("timeout", () => { s.destroy(); resolve(false); });
    });
    add(up ? "ok" : "fail", "database", up ? `Postgres reachable at ${host}:${port}` : `nothing listening on ${host}:${port} (start the pgvector container)`);
  }
}

// ---------------------------------------------------------------- hedera accounts
type AccountCheck = { id: AccountId; evm?: string; autoAssoc?: number; tokens: Set<string> };
async function checkAccount(label: string, network: "testnet" | "mainnet", idVar: string, keyVar: string, minHbar: number, required: boolean): Promise<AccountCheck | undefined> {
  const area = `${network} ${label}`;
  const idStr = env(idVar), keyStr = env(keyVar);
  const lvl: Level = required ? "fail" : "warn";
  if (!idStr || !keyStr) { add(lvl, area, `${!idStr ? idVar : keyVar} not set`); return; }
  const raw = keyStr.replace(/^0x/i, "");
  if (!/^[0-9a-f]{64}$/i.test(raw)) { add("fail", area, `${keyVar} is not a 64-character hex ECDSA key`); return; }
  let id: AccountId;
  try { id = AccountId.fromString(idStr); } catch { add("fail", area, `${idVar} is not a valid account ID`); return; }
  const key = PrivateKey.fromStringECDSA(raw);
  const mirror = (env(`HEDERA_${network.toUpperCase()}_MIRROR_URL`) ?? "").replace(/\/$/, "");
  const acct = await getJson(`${mirror}/api/v1/accounts/${id}`);
  if (acct.status !== 200) { add(lvl, area, `account ${id} not found on ${network} (mirror ${acct.status})`); return; }
  const k = acct.body.key;
  if (k && k._type !== "ECDSA_SECP256K1") { add("fail", area, `account ${id} has a ${k._type} key; it must be ECDSA`); return; }
  if (k && String(k.key).toLowerCase() !== key.publicKey.toStringRaw().toLowerCase()) { add("fail", area, `${keyVar} does not belong to account ${id}`); return; }
  const hbar = (acct.body.balance?.balance ?? 0) / 1e8;
  add(hbar >= minHbar ? "ok" : lvl, area, `account ${id}, key matches, ${hbar.toFixed(2)} HBAR${hbar < minHbar ? ` (want at least ${minHbar})` : ""}`);
  const toks = await getJson(`${mirror}/api/v1/accounts/${id}/tokens?limit=100`);
  const tokens = new Set<string>((toks.body?.tokens ?? []).map((t: any) => t.token_id));
  return { id, evm: acct.body.evm_address, autoAssoc: acct.body.max_automatic_token_associations, tokens };
}

const tOp = await checkAccount("operator", "testnet", "HEDERA_TESTNET_OPERATOR_ID", "HEDERA_TESTNET_OPERATOR_KEY", 100, true);
const tBorrower = await checkAccount("borrower", "testnet", "HEDERA_TESTNET_BORROWER_ID", "HEDERA_TESTNET_BORROWER_KEY", 50, true);
const mOp = await checkAccount("operator", "mainnet", "HEDERA_MAINNET_OPERATOR_ID", "HEDERA_MAINNET_OPERATOR_KEY", 1, false);

function assocReport(label: string, acct: AccountCheck | undefined, ids: [string, string][]) {
  if (!acct) return;
  if (acct.autoAssoc === -1) { add("ok", label, "unlimited auto-association is on; no manual associations needed"); return; }
  const missing = ids.filter(([, id]) => id && !acct.tokens.has(id)).map(([n, id]) => `${n} ${id}`);
  add(missing.length ? "warn" : "ok", label, missing.length ? `not associated yet: ${missing.join(", ")}` : "all prototype tokens associated");
}
const tTokens: [string, string][] = [["WHBAR", env("WHBAR_TOKEN_TESTNET") ?? ""], ["SAUCE", env("SAUCE_TOKEN_TESTNET") ?? ""], ["USDC", env("USDC_TOKEN_TESTNET") ?? ""]];
assocReport("testnet operator tokens", tOp, tTokens);
assocReport("testnet borrower tokens", tBorrower, tTokens);
assocReport("mainnet operator tokens", mOp, [["USDC", env("USDC_TOKEN_MAINNET") ?? ""]]);

// ---------------------------------------------------------------- HCS
// A topic exists on one network: HCS_AGENT_TOPIC_ID is testnet, HCS_AGENT_TOPIC_ID_MAINNET mainnet. The active NETWORK's topic is required.
const activeNetwork = env("NETWORK") === "mainnet" ? "mainnet" : "testnet";
for (const network of ["testnet", "mainnet"] as const) {
  const variable = network === "mainnet" ? "HCS_AGENT_TOPIC_ID_MAINNET" : "HCS_AGENT_TOPIC_ID";
  const topic = env(variable);
  const mirror = (env(`HEDERA_${network.toUpperCase()}_MIRROR_URL`) ?? "").replace(/\/$/, "");
  const lvl: Level = network === activeNetwork ? "fail" : "warn";
  if (!topic) add(lvl, "hcs", `${variable} not set (${network === "mainnet" ? "NETWORK=mainnet LIVE_TX=1 " : ""}npm run setup:hcs)`);
  else {
    const r = await getJson(`${mirror}/api/v1/topics/${topic}/messages?limit=1&order=asc`);
    const first = r.body?.messages?.[0];
    let type = "";
    try { type = JSON.parse(Buffer.from(first?.message ?? "", "base64").toString()).type; } catch {}
    add(r.status === 200 && type === "IDENTITY" ? "ok" : lvl, "hcs", r.status === 200 ? `${network} topic ${topic}, first message: ${type || "none"}` : `topic ${topic} not found on ${network}`);
  }
}

// ---------------------------------------------------------------- testnet contracts and tokens
{
  const mirror = (env("HEDERA_TESTNET_MIRROR_URL") ?? "").replace(/\/$/, "");
  for (const v of ["SAUCERSWAP_V1_ROUTER_TESTNET", "SAUCERSWAP_V2_SWAP_ROUTER_TESTNET", "SAUCERSWAP_V2_QUOTER_TESTNET", "BONZO_LENDING_POOL_TESTNET", "BONZO_ADDRESSES_PROVIDER_TESTNET", "BONZO_DATA_PROVIDER_TESTNET"]) {
    const id = env(v);
    if (!id) { add("fail", "contracts", `${v} not set`); continue; }
    const r = await getJson(`${mirror}/api/v1/contracts/${id}`);
    add(r.status === 200 ? "ok" : "fail", "contracts", `${v} ${id}: ${r.status === 200 ? `contract ${r.body.contract_id}` : `not found (${r.status})`}`);
  }
  for (const [name, id] of tTokens) {
    if (!id) { add("fail", "tokens", `${name} token not set`); continue; }
    const r = await getJson(`${mirror}/api/v1/tokens/${id}`);
    add(r.status === 200 ? "ok" : "fail", "tokens", `${name} ${id}: ${r.status === 200 ? `${r.body.symbol}, ${r.body.decimals} decimals` : `not found (${r.status})`}`);
  }
  const pool = env("BONZO_LENDING_POOL_TESTNET");
  if (pool && tOp?.evm) {
    const call = (data: string) => getJson(`${mirror}/api/v1/contracts/call`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ block: "latest", data, to: pool, from: tOp.evm, estimate: false }) });
    const paused = await call("0x5c975abb");
    if (paused.status === 200 && typeof paused.body?.result === "string") {
      const isPaused = BigInt(paused.body.result) !== 0n;
      add(isPaused ? "fail" : "ok", "bonzo", `LendingPool paused() = ${isPaused}`);
    } else add("warn", "bonzo", `could not read paused() (mirror ${paused.status})`);
    const reserves = await call("0xd1946dbc");
    if (reserves.status === 200 && typeof reserves.body?.result === "string" && reserves.body.result.length >= 130) {
      const hex = reserves.body.result.slice(2);
      const count = Number(BigInt("0x" + hex.slice(64, 128)));
      add("ok", "bonzo", `getReservesList(): ${count} reserves`);
    } else add("warn", "bonzo", `could not read getReservesList() (mirror ${reserves.status})`);
  }
    // Borrowing, liquidations and health factors read the AaveOracle; deposits and mode-0 flash loans do not.
  const provider = env("BONZO_ADDRESSES_PROVIDER_TESTNET");
  if (provider?.startsWith("0x")) {
    const rpc = createPublicClient({ transport: http(env("HEDERA_TESTNET_RPC_URL") ?? "https://testnet.hashio.io/api") });
    const abi = parseAbi(["function getPriceOracle() view returns (address)", "function getAssetPrice(address) view returns (uint256)"]);
    const longZero = (id: string) => `0x${BigInt(id.split(".").pop() ?? "0").toString(16).padStart(40, "0")}` as const;
    try {
      const oracle = await rpc.readContract({ address: provider as `0x${string}`, abi, functionName: "getPriceOracle" });
      const unpriced: string[] = [];
      for (const [name, id] of tTokens) {
        if (!id || (name !== "WHBAR" && name !== "USDC")) continue;
        try { await rpc.readContract({ address: oracle, abi, functionName: "getAssetPrice", args: [longZero(id)] }); } catch { unpriced.push(name); }
      }
      add(unpriced.length ? "warn" : "ok", "bonzo", unpriced.length ? `oracle cannot price ${unpriced.join(", ")}: borrowing and liquidations revert on testnet` : "oracle prices WHBAR and USDC");
    } catch (err) {
      add("warn", "bonzo", `could not read the price oracle: ${String(err).split("\n")[0]}`);
    }
  }
}

// ---------------------------------------------------------------- mainnet token
{
  const mirror = (env("HEDERA_MAINNET_MIRROR_URL") ?? "").replace(/\/$/, "");
  const id = env("USDC_TOKEN_MAINNET");
  if (id) {
    const r = await getJson(`${mirror}/api/v1/tokens/${id}`);
    add(r.status === 200 ? "ok" : "fail", "tokens", `mainnet USDC ${id}: ${r.status === 200 ? `${r.body.symbol}, ${r.body.decimals} decimals` : `not found (${r.status})`}`);
  }
}

// ---------------------------------------------------------------- mainnet venues and vault (NETWORK=mainnet only)
if (activeNetwork === "mainnet") {
  const mirror = (env("HEDERA_MAINNET_MIRROR_URL") ?? "").replace(/\/$/, "");
  const ss = SAUCERSWAP_DEPLOYMENTS.mainnet;
  for (const [name, id] of [["SaucerSwap V1 router", ss.v1RouterId], ["SaucerSwap V2 router", ss.v2RouterId], ["SaucerSwap V2 quoter", ss.quoterV2Id], ["Stader staking", STADER_MAINNET.stakingContractId]] as const) {
    const r = await getJson(`${mirror}/api/v1/contracts/${id}`);
    add(r.status === 200 ? "ok" : "fail", "mainnet contracts", `${name} ${id}: ${r.status === 200 ? "found" : `not found (${r.status})`}`);
  }
  // Without a vault the executor sends from the operator; with one, rule modules also need the factory.
  for (const v of ["TAKE_VAULT_MAINNET", "TAKE_VAULT_ADAPTERS_MAINNET", "RULE_FACTORY_MAINNET"]) {
    add(env(v) ? "ok" : "warn", "mainnet contracts", `${v} ${env(v) ? "set" : "not set (no vault custody / on-chain rule modules on mainnet)"}`);
  }
  // Takes spend FUNDING_ASSET (default HBAR) from the vault when one is set, else from the operator.
  const op = env("HEDERA_MAINNET_OPERATOR_ID");
  const funding = (env("FUNDING_ASSET") ?? "HBAR").toUpperCase();
  const vault = env("TAKE_VAULT_MAINNET");
  let holder = op;
  let holderName = "operator";
  if (vault) {
    const c = await getJson(`${mirror}/api/v1/contracts/${vault}`);
    if (c.status === 200 && c.body?.contract_id) {
      holder = c.body.contract_id;
      holderName = `vault ${holder}`;
    }
  }
  if (holder) {
    if (funding === "USDC") {
      const usdc = env("USDC_TOKEN_MAINNET") ?? "0.0.456858";
      const r = await getJson(`${mirror}/api/v1/accounts/${holder}/tokens?token.id=${usdc}`);
      const bal = Number(r.body?.tokens?.[0]?.balance ?? 0) / 1e6;
      add(bal >= 5 ? "ok" : "warn", "mainnet funding", `${holderName} holds ${bal.toFixed(2)} USDC (takes are funded in USDC${bal < 5 ? "; live takes need USDC first" : ""})`);
    } else {
      const r = await getJson(`${mirror}/api/v1/accounts/${holder}`);
      const bal = Number(r.body?.balance?.balance ?? 0) / 1e8;
      add(bal >= 50 ? "ok" : "warn", "mainnet funding", `${holderName} holds ${bal.toFixed(2)} HBAR (takes are funded in HBAR${bal < 50 ? "; live takes need HBAR in it first" : ""})`);
    }
  }
}

// ---------------------------------------------------------------- API keys
{
  const key = env("ANTHROPIC_API_KEY");
  if (!key) add("fail", "anthropic", "ANTHROPIC_API_KEY not set");
  else {
    const r = await getJson("https://api.anthropic.com/v1/models?limit=1000", { headers: { "x-api-key": key, "anthropic-version": "2023-06-01" } });
    if (r.status !== 200) add("fail", "anthropic", `key rejected (HTTP ${r.status})`);
    else {
      const ids = new Set<string>((r.body?.data ?? []).map((m: any) => m.id));
      add("ok", "anthropic", "key valid");
      for (const v of ["AGENT_MODEL", "SMALL_MODEL"]) {
        const m = env(v);
        if (!m) add("fail", "anthropic", `${v} not set`);
        else add(ids.has(m) ? "ok" : "warn", "anthropic", `${v}=${m} ${ids.has(m) ? "available" : "not in the models list for this key"}`);
      }
    }
  }
}
{
  const key = env("OPENROUTER_API_KEY");
  if (env("EMBEDDINGS_PROVIDER") !== "openrouter") add("warn", "openrouter", `EMBEDDINGS_PROVIDER is "${env("EMBEDDINGS_PROVIDER") ?? ""}", not openrouter`);
  if (!key) add("fail", "openrouter", "OPENROUTER_API_KEY not set");
  else {
    const r = await getJson("https://openrouter.ai/api/v1/key", { headers: { authorization: `Bearer ${key}` } });
    add(r.status === 200 ? "ok" : "fail", "openrouter", r.status === 200 ? "key valid" : `key rejected (HTTP ${r.status})`);
    const model = env("EMBEDDINGS_MODEL");
    const dims = Number(env("EMBEDDINGS_DIMENSIONS") ?? 0);
    if (r.status === 200 && model) {
      const e = await getJson("https://openrouter.ai/api/v1/embeddings", { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ model, input: "readiness check", dimensions: dims || undefined }) });
      const vec = e.body?.data?.[0]?.embedding;
      if (Array.isArray(vec)) add(vec.length === dims ? "ok" : "warn", "openrouter", `${model} returned ${vec.length} dimensions${vec.length === dims ? "" : ` (expected ${dims}; truncate and re-normalize)`}`);
      else add("fail", "openrouter", `embedding call failed (HTTP ${e.status})`);
    }
  }
}
add(env("SODAX_API_KEY") ? "ok" : "fail", "keys", `SODAX_API_KEY ${env("SODAX_API_KEY") ? "set (not validated)" : "not set"}`);

// ---------------------------------------------------------------- prices
// Pyth grants are per market, so list which mapped feeds the key reads. The runtime falls back to Chainlink on Hedera for the rest.
{
  const network = env("NETWORK") === "mainnet" ? "mainnet" : "testnet";
  const chainlink = CHAINLINK_FEEDS[network];
  const key = env("PYTH_API_KEY");
  const base = (env("PYTH_HERMES_URL") ?? "https://hermes.pyth.network").replace(/\/$/, "");
  if (!key) add("fail", "prices", "PYTH_API_KEY not set");
  else {
    const entitled: string[] = [];
    const denied: string[] = [];
    let rejected = 0;
    for (const [pair, id] of Object.entries(PYTH_FEED_IDS)) {
      const r = await getJson(`${base}/v2/updates/price/latest?ids[]=${id}&parsed=true`, { headers: { authorization: `Bearer ${key}` } });
      if (r.status === 200) entitled.push(pair);
      else if (r.status === 403 && /not entitled/i.test(String(r.body))) denied.push(pair);
      else { rejected = r.status; break; }
    }
    if (rejected) add("fail", "prices", `Pyth key rejected (HTTP ${rejected})`);
    else {
      add(entitled.length ? "ok" : "fail", "prices", `Pyth entitled: ${entitled.join(", ") || "none"}`);
      if (denied.length) {
        const covered = denied.filter((p) => chainlink[p]);
        const uncovered = denied.filter((p) => !chainlink[p]);
        add(uncovered.length ? "warn" : "ok", "prices", `Pyth not entitled: ${denied.join(", ")}; Chainlink ${network} serves ${covered.join(", ") || "none"}${uncovered.length ? `, no source for ${uncovered.join(", ")}` : ""}`);
      }
    }
  }
  const rpcUrl = (network === "mainnet" ? env("HEDERA_MAINNET_RPC_URL") : env("HEDERA_TESTNET_RPC_URL")) ?? `https://${network}.hashio.io/api`;
  try {
    const tick = await createChainlinkPriceSource({ network, rpc: createPublicClient({ transport: http(rpcUrl) }) }).latest("HBAR/USD");
    add("ok", "prices", `Chainlink ${network} HBAR/USD ${tick.price}`);
  } catch (err) {
    add("fail", "prices", `Chainlink ${network} HBAR/USD read failed: ${String(err).split("\n")[0]}`);
  }
}

// ---------------------------------------------------------------- report
const icon = { ok: "[ok]  ", warn: "[warn]", fail: "[FAIL]" };
let lastArea = "";
for (const r of results) {
  if (r.area !== lastArea) { console.log(`\n${r.area}`); lastArea = r.area; }
  console.log(`  ${icon[r.level]} ${r.msg}`);
}
const fails = results.filter((r) => r.level === "fail").length;
const warns = results.filter((r) => r.level === "warn").length;
console.log(`\n${fails} failing, ${warns} warnings, ${results.length - fails - warns} ok`);
process.exit(fails ? 1 : 0);
