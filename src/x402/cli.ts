// `npm run x402 -- probe <url> | payments | news`: x402 data purchasing (N4).
//   x402 probe <url> [--take-id <id>] [--live]   asks the endpoint, prints the payment requirements, the USD value and the policy verdict.
//                                                Dry-run unless --live AND LIVE_TX=1; only origins in X402_NEWS_ENDPOINTS can be probed.
//   x402 payments [--take-id <id>] [--direction buy|sell]   the x402_payments ledger
//   x402 news --take-id <id> [--live]            one paid-news pass for a take (same code path as the market sampler)
//   x402 news --asset HBAR [--source <host>] [--take-id <id>] [--live]
//                                                one call of the agent's buy_news tool (what the thesis compiler and the Skeptic run)
// Payments go through the policy engine's x402 rule (per-request, per-take, daily caps); nothing is paid without --live AND LIVE_TX=1.
// The watcher's market sampler buys for open takes on its own: it runs in `npm run dev` (all parts) or `npm run dev -- --only=watcher`,
// not with `--only=api`.
import { pathToFileURL } from "node:url";

export interface CliArgs {
  command: "probe" | "payments" | "news";
  url?: string;
  takeId?: string;
  /** news: buy for this asset through the agent's buy_news tool (no take needed). */
  asset?: string;
  /** news --asset: only endpoints whose URL contains this (e.g. a host). */
  source?: string;
  direction?: "buy" | "sell";
  live: boolean;
}

const USAGE = "usage: x402 probe <url> [--take-id <id>] [--live] | payments [--take-id <id>] [--direction buy|sell] | news (--take-id <id> | --asset <ticker> [--source <host>]) [--live]";

export function parseArgs(argv: readonly string[]): CliArgs {
  const [command, ...rest] = argv;
  if (command !== "probe" && command !== "payments" && command !== "news") throw new Error(USAGE);
  const args: CliArgs = { command, live: false };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    const value = (name: string): string => {
      if (arg.startsWith(`--${name}=`)) return arg.slice(name.length + 3);
      const next = rest[++i];
      if (next === undefined || next.startsWith("--")) throw new Error(`--${name} needs a value`);
      return next;
    };
    const is = (name: string) => arg === `--${name}` || arg.startsWith(`--${name}=`);
    if (is("take-id")) args.takeId = value("take-id");
    else if (is("asset") && command === "news") args.asset = value("asset");
    else if (is("source") && command === "news") args.source = value("source");
    else if (is("direction")) {
      const d = value("direction");
      if (d !== "buy" && d !== "sell") throw new Error("--direction must be buy or sell");
      args.direction = d;
    } else if (arg === "--live") args.live = true;
    else if (!arg.startsWith("--") && command === "probe" && args.url === undefined) args.url = arg;
    else throw new Error(`unknown argument "${arg}"\n${USAGE}`);
  }
  if (command === "probe" && !args.url) throw new Error(`probe needs a URL\n${USAGE}`);
  if (command === "news" && !args.takeId && !args.asset) throw new Error(`news needs --take-id or --asset\n${USAGE}`);
  return args;
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const args = parseArgs(argv);
  // Imported lazily so parseArgs stays importable (and testable) without the runtime graph.
  const { loadEnv } = await import("../config/env.js");
  const { migrate } = await import("../db/migrate.js");
  const { createRuntime } = await import("../services/runtime.js");
  const { buildX402 } = await import("../services/x402.js");
  const { listPayments } = await import("./store.js");
  const out = (text: string) => process.stdout.write(`${text}\n`);

  const env = loadEnv();
  const rt = await createRuntime({ env });
  try {
    await migrate(rt.db);
    if (args.command === "payments") {
      const rows = await listPayments(rt.db, { ...(args.takeId ? { takeId: args.takeId } : {}), ...(args.direction ? { direction: args.direction } : {}) });
      if (rows.length === 0) out("no x402 payments");
      for (const r of rows) out(`${r.id}  ${r.direction}  ${r.status}  ${r.amount} ${r.token} ($${r.usd.toFixed(4)})  ${r.endpoint}  ${r.txId ?? "-"}  take ${r.takeId ?? "-"}`);
      return;
    }
    const live = args.live && env.LIVE_TX;
    if (args.live && !env.LIVE_TX) out("LIVE_TX is not 1: dry-run");
    const x402 = buildX402(rt, { dryRun: !live });
    if (args.command === "news" && args.asset) {
      // The agent's buy_news tool, exactly as the thesis compiler and the Skeptic call it.
      if (x402.endpoints.length === 0) throw new Error("X402_NEWS_ENDPOINTS is not set");
      const { buyNewsTool } = await import("../agent/tools/news.js");
      const takeId = args.takeId;
      const tool = buyNewsTool({ client: x402.client, endpoints: x402.endpoints, network: rt.network, ...(takeId ? { takeId: () => takeId } : {}) });
      const input = { asset: args.asset, ...(args.source ? { source: args.source } : {}) };
      out(tool.title(input));
      const res = await tool.run(input);
      out(tool.summarize!(res));
      for (const p of res.purchases) {
        out(`  ${p.source}  ${p.outcome}${p.price ? `  ${p.price} ($${(p.usd ?? 0).toFixed(4)})` : ""}${p.txId ? `  tx ${p.txId}` : ""}${p.hashscanUrl ? `  ${p.hashscanUrl}` : ""}${p.reason ? `  (${p.reason})` : ""}`);
        for (const i of p.items) out(`    ${i.content}${i.url ? `  <${i.url}>` : ""}`);
      }
      if (res.purchases.some((p) => p.outcome === "failed")) process.exitCode = 2;
      return;
    }
    if (args.command === "news") {
      if (!x402.news) throw new Error("X402_NEWS_ENDPOINTS is not set");
      const legs = await rt.db.query<{ asset: string }>("SELECT DISTINCT asset FROM legs WHERE take_id = $1 AND status = 'open'", [args.takeId]);
      const items = await x402.news.poll({ id: args.takeId!, assets: legs.rows.map((r) => r.asset.toUpperCase()) });
      out(`${items.length} new item(s)${live ? "" : " (dry-run: nothing is bought)"}`);
      for (const i of items) out(`  ${i.sourceRef}  ${i.content.slice(0, 100)}${i.cost ? `  [paid ${i.cost.usd.toFixed(4)} USD ${i.cost.txId ?? ""}]` : ""}`);
      return;
    }
    const res = await x402.client.fetch(args.url!, { ...(args.takeId ? { takeId: args.takeId } : {}) });
    switch (res.kind) {
      case "free":
        out(`${res.status}: no payment requested (${res.body.length} bytes)`);
        break;
      case "payment_required_dry_run":
        out(`payment required (dry-run, nothing signed): ${res.quote.amount} ${res.quote.symbol} = $${res.quote.usd.toFixed(4)} to ${res.quote.payTo}; policy: ${res.decision.outcome}`);
        break;
      case "denied":
        out(`payment refused by policy ($${res.quote.usd.toFixed(4)} to ${res.quote.payTo}): ${res.decision.reasons.filter((r) => r.severity !== "info").map((r) => `${r.rule}: ${r.message}`).join("; ")}`);
        process.exitCode = 2;
        break;
      case "paid":
        out(`paid ${res.payment.amount} ${res.payment.token} ($${res.payment.usd.toFixed(4)}) ${res.payment.txId ?? ""} [${res.payment.status}]; ${res.body.length} bytes`);
        break;
      case "payment_failed":
        out(`payment failed${res.indeterminate ? " (indeterminate: funds may have moved)" : ""}: ${res.reason}`);
        process.exitCode = 2;
        break;
      default:
        out(`${res.kind}: ${res.reason}`);
        process.exitCode = 2;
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
  // Exit explicitly: with LIVE_TX=1 the runtime's HCS publisher keeps a Hedera SDK client (gRPC channels) open that rt.close() does not own.
  main().then(() => process.exit(process.exitCode ?? 0), (err: unknown) => {
    process.stderr.write(`x402 failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
