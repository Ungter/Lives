// Bridge CLI (N10). Read-only: quotes fees, builds the transaction a send WOULD use (never sends one), tracks messages, verifies the registry.
//   npm run bridges -- list [--network=mainnet|testnet]
//   npm run bridges -- quote <layerzero|ccip|axelar> <asset> <amount> --to=<chain> [--fee-token=HBAR|WHBAR|LINK] [--raw]
//   npm run bridges -- build <protocol> <asset> <amount> --to=<chain> [--account=0x..] [--recipient=0x..]   dry run: tx, approval and the policy verdict
//   npm run bridges -- status <protocol> <txHash|messageId>
//   npm run bridges -- verify [--network=...]     live read-only check of the registry (contracts on the mirror node, LayerZero peers, CCIP lanes)
// `amount` is a decimal in the token's units (5 = 5 USDT0) unless --raw (base units). The policy verdict uses BRIDGE_DEST_ADDRESSES / the operator address.
import { decodeFunctionResult, encodeFunctionData } from "viem";
import { pathToFileURL } from "node:url";
import { loadEnv, operatorFor, type Env } from "../../config/env.js";
import { evmAddressFromPrivateKey, parseUnitsString } from "../../lib/rpc.js";
import type { Network } from "../../shared/schemas.js";
import { createBridgeAdapters } from "./index.js";
import { ccipRouterAbi, oftAbi } from "./abi.js";
import { chainsFor } from "./chains.js";
import { bridgePolicyFromEnv, createBridgeDecoders, evaluateBridgeCall } from "./policy.js";
import { bridgeContracts, bridgeTokens, FIXED_CONTRACTS } from "./tokens.js";
import { BRIDGE_PROTOCOLS, type BridgeAdapter, type BridgeFeeToken, type BridgeProtocol } from "./types.js";
import { createEvmReader } from "../common.js";

export interface CliIo {
  out(text: string): void;
  err(text: string): void;
}

interface Parsed {
  command?: string;
  positional: string[];
  flags: Record<string, string | true>;
}

export function parseCliArgs(argv: readonly string[]): Parsed {
  const positional: string[] = [];
  const flags: Record<string, string | true> = {};
  for (const a of argv) {
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2);
      flags[k!] = v ?? true;
    } else positional.push(a);
  }
  const [command, ...rest] = positional;
  return { ...(command ? { command } : {}), positional: rest, flags };
}

export const CLI_USAGE = `usage: npm run bridges -- <command>
  list [--network=mainnet|testnet]
  quote <layerzero|ccip|axelar> <asset> <amount> --to=<chain> [--fee-token=HBAR|WHBAR|LINK] [--raw]
  build <protocol> <asset> <amount> --to=<chain> [--account=0x..] [--recipient=0x..] [--raw]   (dry run only)
  status <protocol> <txHash|messageId>
  verify [--network=mainnet|testnet]                                                          (live, read-only)
`;

const json = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x), 2);

function protocolArg(value: string | undefined): BridgeProtocol {
  if (!value || !(BRIDGE_PROTOCOLS as readonly string[]).includes(value)) throw new Error(`protocol must be one of ${BRIDGE_PROTOCOLS.join(", ")}`);
  return value as BridgeProtocol;
}

function networkOf(p: Parsed, env: Env): Network {
  const n = p.flags.network;
  if (n === undefined || n === true) return env.NETWORK;
  if (n !== "mainnet" && n !== "testnet") throw new Error("--network must be mainnet or testnet");
  return n;
}

function amountOf(p: Parsed, adapter: BridgeAdapter, network: Network, asset: string, value: string | undefined): string {
  if (!value) throw new Error("amount is required");
  if (p.flags.raw) {
    if (!/^\d+$/.test(value)) throw new Error("--raw amounts are integers in base units");
    return value;
  }
  const token = adapter.tokens(network).find((t) => t.symbol === asset.toUpperCase());
  if (!token) throw new Error(`${asset} is not bridgeable with ${adapter.protocol} on ${network}`);
  return parseUnitsString(value, token.decimals).toString();
}

export async function runBridgeCli(argv: readonly string[], io: CliIo, deps: { env?: Env; adapters?: BridgeAdapter[]; fetchImpl?: typeof fetch } = {}): Promise<number> {
  const p = parseCliArgs(argv);
  if (!p.command || p.command === "help") {
    io.err(CLI_USAGE);
    return p.command ? 0 : 2;
  }
  try {
    const env = deps.env ?? loadEnv();
    const network = networkOf(p, env);
    const adapters = deps.adapters ?? createBridgeAdapters({ env, ...(deps.fetchImpl ? { bridges: { fetchImpl: deps.fetchImpl } } : {}) });
    const pick = (protocol: BridgeProtocol): BridgeAdapter => adapters.find((a) => a.protocol === protocol)!;

    switch (p.command) {
      case "list": {
        const rows = bridgeTokens(network).map((t) => ({ protocol: t.protocol, token: t.symbol, decimals: t.decimals, address: t.address, hederaTokenId: t.hederaTokenId ?? null, to: t.remotes, bridgeOnly: t.bridgeOnly ?? false }));
        io.out(json({ network, chains: chainsFor(network).map((c) => c.key), tokens: rows }) + "\n");
        return 0;
      }
      case "quote":
      case "build": {
        const [proto, asset, amount] = p.positional;
        const adapter = pick(protocolArg(proto));
        const to = p.flags.to;
        if (typeof to !== "string") throw new Error("--to=<destination chain> is required");
        const feeToken = typeof p.flags["fee-token"] === "string" ? (p.flags["fee-token"] as BridgeFeeToken) : undefined;
        const units = amountOf(p, adapter, network, asset ?? "", amount);
        const quote = await adapter.quote({ network, action: "bridge", assetIn: asset!.toUpperCase(), amountIn: units, params: { dstChain: to, ...(feeToken ? { feeToken } : {}) } });
        if (p.command === "quote") {
          io.out(json({ quote }) + "\n");
          return 0;
        }
        const operator = operatorFor(env, network);
        const account = (typeof p.flags.account === "string" ? p.flags.account : operator ? evmAddressFromPrivateKey(operator.privateKeyHex) : undefined) as `0x${string}` | undefined;
        if (!account) throw new Error("pass --account=0x.. or configure the operator key");
        const recipient = typeof p.flags.recipient === "string" ? p.flags.recipient : undefined;
        const tx = await adapter.buildTx({ network, action: "bridge", account, quote, ...(recipient ? { params: { recipient } } : {}) });
        const fq = await adapter.quoteFee({ network, direction: "out", asset: asset!.toUpperCase(), amount: BigInt(units), dstChain: to, ...(feeToken ? { feeToken } : {}) });
        const approval = adapter.buildApproval(fq);
        const decoded = createBridgeDecoders(network).map((d) => d(tx.target, tx.calldata as `0x${string}`)).find(Boolean);
        const policy = bridgePolicyFromEnv(env, account);
        const verdict = decoded?.bridge ? evaluateBridgeCall(decoded.bridge, policy, { usd: Number(units) / 10 ** (fq.token.decimals), network }) : [{ rule: "undecodable", message: "no decoder matched the transaction" }];
        io.out(json({ dryRun: true, note: "nothing was sent; LIVE_TX gates every real send and the executor is the only sender", quote, approval: approval ?? null, tx, policy: { ok: verdict.length === 0, violations: verdict } }) + "\n");
        return verdict.length === 0 ? 0 : 3;
      }
      case "status": {
        const [proto, ref] = p.positional;
        if (!ref) throw new Error("status needs a tx hash or message id");
        const adapter = pick(protocolArg(proto));
        const status = await adapter.track(/^0x[0-9a-fA-F]{64}$/.test(ref) ? { txHash: ref, messageId: ref } : { messageId: ref }, network);
        io.out(json(status) + "\n");
        return status.state === "failed" ? 4 : 0;
      }
      case "verify": {
        const report = await verifyRegistry(env, network, deps.fetchImpl);
        io.out(json(report) + "\n");
        return report.problems.length === 0 ? 0 : 5;
      }
      default:
        io.err(`unknown command ${p.command}\n${CLI_USAGE}`);
        return 2;
    }
  } catch (err) {
    io.err(`bridges: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

/** Live read-only registry check: every contract is deployed, every LayerZero lane has a peer, every CCIP selector is supported by the router. */
export async function verifyRegistry(env: Env, network: Network, fetchImpl: typeof fetch = fetch): Promise<{ network: Network; checked: number; problems: string[] }> {
  const problems: string[] = [];
  let checked = 0;
  const mirror = network === "mainnet" ? env.HEDERA_MAINNET_MIRROR_URL : env.HEDERA_TESTNET_MIRROR_URL;
  for (const address of [...bridgeContracts(network), FIXED_CONTRACTS[network].layerzeroEndpoint, FIXED_CONTRACTS[network].axelarGateway, FIXED_CONTRACTS[network].axelarGasService]) {
    checked++;
    const res = await fetchImpl(`${mirror.replace(/\/+$/, "")}/api/v1/contracts/${address}`);
    if (res.status === 404) {
      const tok = await fetchImpl(`${mirror.replace(/\/+$/, "")}/api/v1/tokens/${address}`);
      if (tok.status !== 200) problems.push(`${address}: not found on the ${network} mirror node`);
    } else if (res.status !== 200 || ((await res.json()) as { deleted?: boolean }).deleted) problems.push(`${address}: contract missing or deleted`);
  }
  const read = createEvmReader(network, { env });
  for (const t of bridgeTokens(network, "layerzero")) {
    for (const key of t.remotes) {
      checked++;
      const eid = chainsFor(network).find((c) => c.key === key)?.lzEid;
      try {
        const peer = decodeFunctionResult({ abi: oftAbi, functionName: "peers", data: await read(t.oft!, encodeFunctionData({ abi: oftAbi, functionName: "peers", args: [eid!] })) });
        if (/^0x0+$/.test(peer)) problems.push(`layerzero ${t.symbol} -> ${key}: no peer`);
      } catch (e) {
        problems.push(`layerzero ${t.symbol} -> ${key}: ${e instanceof Error ? e.message.slice(0, 100) : String(e)}`);
      }
    }
  }
  for (const c of chainsFor(network)) {
    if (!c.ccipSelector) continue;
    checked++;
    try {
      const ok = decodeFunctionResult({ abi: ccipRouterAbi, functionName: "isChainSupported", data: await read(FIXED_CONTRACTS[network].ccipRouter, encodeFunctionData({ abi: ccipRouterAbi, functionName: "isChainSupported", args: [BigInt(c.ccipSelector)] })) });
      if (!ok) problems.push(`ccip: router does not support ${c.key} (${c.ccipSelector})`);
    } catch (e) {
      problems.push(`ccip ${c.key}: ${e instanceof Error ? e.message.slice(0, 100) : String(e)}`);
    }
  }
  return { network, checked, problems };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runBridgeCli(process.argv.slice(2), { out: (t) => void process.stdout.write(t), err: (t) => void process.stderr.write(t) }).then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`bridges failed: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
}
