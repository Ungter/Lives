// HTS-emulating JSON-RPC forwarder for local Hedera forks: `anvil --fork-url <forwarder>`.
//
// Hedera tokens are system-contract facades: their state lives in the Hedera Token Service, not in EVM storage, so a plain anvil fork
// sees empty tokens. This forwarder sits between anvil and the Hedera JSON-RPC relay and uses hedera-forking's emulation
// (contracts/lib/hedera-forking, the same code its Hardhat plugin runs) to serve HtsSystemContract as the code of 0x167, the HIP-719
// proxy as the code of every token, and token storage slots (balances, allowances, metadata) from the mirror node. Everything else is
// forwarded unchanged; block headers get the Cancun fields the relay omits so anvil accepts them.
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { createLogger, type Logger } from "../lib/log.js";

/** The slice of hedera-forking's `src/index.js` the forwarder uses. */
interface HtsEmulation {
  HTSAddress: string;
  LONG_ZERO_PREFIX: string;
  localTokens: string[];
  getHtsCode(): string;
  getHIP719Code(address: string): string;
  getHtsStorageAt(address: string, slot: string, blockNumber: number, mirror: MirrorNodeLike): Promise<string | null>;
  setLedgerId(chainId: number): void;
}

interface MirrorNodeLike {
  getTokenById(tokenId: string, blockNumber: number): Promise<unknown>;
}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number | string | null;
  method: string;
  params?: unknown[];
}

export interface HtsForwarderOptions {
  /** Hedera JSON-RPC relay to fork from (Hashio by default in env). */
  forkUrl: string;
  /** Mirror node base, e.g. https://testnet.mirrornode.hedera.com. */
  mirrorUrl: string;
  /** 296 testnet, 295 mainnet (the emulation encodes it as the ledger ID). */
  chainId: number;
  /** 0 picks a free port. */
  port?: number;
  /** Repository root (holds contracts/). Default process.cwd(). */
  root?: string;
  logger?: Logger;
}

export interface HtsForwarder {
  url: string;
  /** Requests served, forwarded or not. */
  requests(): number;
  close(): Promise<void>;
}

/** Number for a JSON-RPC block parameter (hex quantity, number or EIP-1898 object); undefined for tags such as "latest". */
export function parseBlockParam(param: unknown): number | undefined {
  const value = typeof param === "object" && param !== null ? (param as { blockNumber?: unknown }).blockNumber : param;
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && /^0x[0-9a-f]{1,13}$/i.test(value)) return Number(value);
  return undefined;
}

const EMPTY_TRIE_ROOT = "0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421";

/** Adds the post-Cancun header fields the Hedera relay leaves out (anvil rejects Cancun blocks without them). Mutates and returns `block`. */
export function patchBlockHeader<T>(block: T): T {
  if (!block || typeof block !== "object") return block;
  const b = block as Record<string, unknown>;
  b.excessBlobGas ??= "0x0";
  b.blobGasUsed ??= "0x0";
  b.parentBeaconBlockRoot ??= `0x${"0".repeat(64)}`;
  b.withdrawals ??= [];
  b.withdrawalsRoot ??= EMPTY_TRIE_ROOT;
  if (Array.isArray(b.transactions)) for (const tx of b.transactions) if (tx && typeof tx === "object") (tx as Record<string, unknown>).accessList = [];
  return block;
}

/** Loads hedera-forking from the submodule. Its code expects the compiled HtsSystemContract under its own out/ (gitignored there). */
function loadEmulation(root: string): { hts: HtsEmulation; MirrorNodeClient: new (url: string) => MirrorNodeLike } {
  const lib = join(root, "contracts", "lib", "hedera-forking");
  const built = join(root, "contracts", "out", "HtsSystemContract.sol", "HtsSystemContract.json");
  if (!existsSync(built)) throw new Error(`missing ${built}: run npm run contracts:build`);
  const target = join(lib, "out", "HtsSystemContract.sol", "HtsSystemContract.json");
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(built, target);
  const require = createRequire(join(lib, "src", "index.js"));
  const hts = require("./index.js") as HtsEmulation;
  const { MirrorNodeClient } = require("./forwarder/mirror-node-client.js") as { MirrorNodeClient: new (url: string) => MirrorNodeLike };
  return { hts, MirrorNodeClient };
}

export async function startHtsForwarder(options: HtsForwarderOptions): Promise<HtsForwarder> {
  const logger = options.logger ?? createLogger("fork:forwarder");
  const { hts, MirrorNodeClient } = loadEmulation(options.root ?? process.cwd());
  hts.setLedgerId(options.chainId);
  const mirror = new MirrorNodeClient(`${options.mirrorUrl.replace(/\/+$/, "")}/api/v1/`);
  let served = 0;
  let latest: Promise<number> | undefined;

  const upstream = async (request: JsonRpcRequest): Promise<{ result?: unknown; error?: unknown }> => {
    const res = await fetch(options.forkUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request) });
    return (await res.json()) as { result?: unknown; error?: unknown };
  };

  /** Block for mirror lookups: the requested one, or the relay's head for tags. */
  const blockOf = async (param: unknown): Promise<number> => {
    const parsed = parseBlockParam(param);
    if (parsed !== undefined) return parsed;
    latest ??= upstream({ jsonrpc: "2.0", id: 0, method: "eth_blockNumber", params: [] }).then((r) => Number(r.result));
    return latest;
  };

  // Long-zero addresses are either tokens (emulated) or ordinary contracts with a Hedera ID (WHBAR helper, SaucerSwap router): the latter
  // keep their real code and storage.
  const tokens = new Map<string, Promise<boolean>>();
  const isToken = async (address: string, block: unknown): Promise<boolean> => {
    let known = tokens.get(address);
    if (!known) {
      known = blockOf(block).then(async (n) => (await mirror.getTokenById(`0.0.${parseInt(address, 16)}`, n)) !== null);
      tokens.set(address, known);
    }
    return known;
  };

  const handlers: Record<string, (params: unknown[]) => Promise<unknown | null>> = {
    async eth_getCode([address, block]) {
      const a = String(address).toLowerCase();
      if (a === hts.HTSAddress) return hts.getHtsCode();
      if (hts.localTokens.includes(a)) return hts.getHIP719Code(a);
      if (a.startsWith(hts.LONG_ZERO_PREFIX) && (await isToken(a, block))) return hts.getHIP719Code(a);
      return null;
    },
    async eth_getStorageAt([address, slot, block]) {
      const a = String(address).toLowerCase();
      if (a !== hts.HTSAddress && !(a.startsWith(hts.LONG_ZERO_PREFIX) && (await isToken(a, block)))) return null;
      return hts.getHtsStorageAt(a, String(slot), await blockOf(block), mirror);
    },
  };

  const handle = async (request: JsonRpcRequest): Promise<unknown> => {
    served += 1;
    const handler = handlers[request.method];
    if (handler) {
      try {
        const result = await handler(request.params ?? []);
        if (result !== null) return { jsonrpc: "2.0", id: request.id, result };
      } catch (err) {
        logger.warn("emulation failed, forwarding", { method: request.method, err: String(err) });
      }
    }
    const response = await upstream(request);
    if (request.method === "eth_getBlockByNumber" || request.method === "eth_getBlockByHash") patchBlockHeader(response.result);
    return { ...response, jsonrpc: "2.0", id: request.id };
  };

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      void (async () => {
        let body: unknown;
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as JsonRpcRequest | JsonRpcRequest[];
          body = Array.isArray(parsed) ? await Promise.all(parsed.map(handle)) : await handle(parsed);
        } catch (err) {
          body = { jsonrpc: "2.0", id: null, error: { code: -32603, message: String(err) } };
        }
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(body));
      })();
    });
  });

  await new Promise<void>((done) => server.listen(options.port ?? 0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  logger.info("HTS forwarder listening", { port, forkUrl: options.forkUrl });
  return {
    url: `http://127.0.0.1:${port}`,
    requests: () => served,
    close: () =>
      new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections(); // anvil keeps connections alive
      }),
  };
}
