// Message tracking through each bridge's public, key-less API: LayerZero Scan, the CCIP API (v2) and Axelarscan GMP. Read-only; the HTTP
// client is injectable. A message the indexer has not seen yet is `pending` (indexing lags the source transaction by seconds to minutes).
import { z } from "zod";
import type { Network } from "../../shared/schemas.js";
import type { BridgeProtocol, BridgeRef, BridgeState, BridgeStatus } from "./types.js";

export interface StatusDeps {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class BridgeApiError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "BridgeApiError";
    if (status !== undefined) this.status = status;
  }
}

async function getJson(url: string, deps: StatusDeps, init?: RequestInit): Promise<{ status: number; body: unknown }> {
  const f = deps.fetchImpl ?? fetch;
  const res = await f(url, { ...init, signal: AbortSignal.timeout(deps.timeoutMs ?? 15_000), headers: { accept: "application/json", ...(init?.headers ?? {}) } });
  const text = await res.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

const str = z.string();

// --- LayerZero Scan -------------------------------------------------------------------------------------------------------------------

const LZ_FAILED = new Set(["FAILED", "BLOCKED", "PAYLOAD_STORED", "APPLICATION_BURNED", "APPLICATION_SKIPPED", "UNRESOLVABLE_COMMAND", "MALFORMED_COMMAND"]);

export function mapLayerZeroStatus(name: string): BridgeState {
  const n = name.toUpperCase();
  if (n === "DELIVERED") return "delivered";
  if (LZ_FAILED.has(n)) return "failed";
  return "pending"; // INFLIGHT, CONFIRMING, VERIFYING, VERIFIED, ...
}

const LzMessage = z
  .object({
    guid: str.optional(),
    status: z.object({ name: str, message: str.optional() }).passthrough(),
    source: z.object({ tx: z.object({ txHash: str.optional() }).passthrough().optional() }).passthrough().optional(),
    destination: z.object({ tx: z.object({ txHash: str.optional() }).passthrough().optional() }).passthrough().optional(),
  })
  .passthrough();

export async function trackLayerZero(ref: BridgeRef, network: Network, deps: StatusDeps = {}): Promise<BridgeStatus> {
  const base = network === "mainnet" ? "https://scan.layerzero-api.com/v1" : "https://scan-testnet.layerzero-api.com/v1";
  const scan = network === "mainnet" ? "https://layerzeroscan.com" : "https://testnet.layerzeroscan.com";
  const path = ref.txHash ? `tx/${ref.txHash}` : ref.messageId ? `guid/${ref.messageId}` : undefined;
  if (!path) throw new BridgeApiError("layerzero tracking needs a txHash or a guid");
  const { status, body } = await getJson(`${base}/messages/${path}`, deps);
  if (status === 404) return { protocol: "layerzero", state: "pending", stage: "NOT_INDEXED", detail: "LayerZero Scan has not indexed the message yet", ...(ref.txHash ? { srcTxHash: ref.txHash } : {}), url: `${scan}/tx/${ref.txHash ?? ref.messageId}` };
  if (status !== 200) throw new BridgeApiError(`LayerZero Scan answered HTTP ${status}`, status);
  const parsed = z.object({ data: z.array(LzMessage) }).safeParse(body);
  if (!parsed.success) throw new BridgeApiError("LayerZero Scan returned an unexpected body");
  const m = parsed.data.data[0];
  if (!m) return { protocol: "layerzero", state: "pending", stage: "NOT_INDEXED", url: `${scan}/tx/${ref.txHash ?? ref.messageId}` };
  const src = m.source?.tx?.txHash ?? ref.txHash;
  const dst = m.destination?.tx?.txHash;
  return {
    protocol: "layerzero",
    state: mapLayerZeroStatus(m.status.name),
    stage: m.status.name,
    ...(src ? { srcTxHash: src } : {}),
    ...(dst ? { dstTxHash: dst } : {}),
    ...(m.guid ? { messageId: m.guid } : {}),
    ...(m.status.message ? { detail: m.status.message } : {}),
    url: `${scan}/tx/${src ?? ref.txHash ?? ref.messageId}`,
  };
}

// --- CCIP API v2 ----------------------------------------------------------------------------------------------------------------------

export function mapCcipStatus(status: string): BridgeState {
  const s = status.toUpperCase();
  if (s === "SUCCESS") return "delivered";
  if (s.includes("FAIL")) return "failed";
  return "pending"; // PENDING and the lifecycle stages before SUCCESS
}

const CcipMessage = z
  .object({
    messageId: str,
    status: str,
    sendTransactionHash: str.optional(),
    receiptTransactionHash: str.optional(),
    readyForManualExecution: z.boolean().optional(),
  })
  .passthrough();

export async function trackCcip(ref: BridgeRef, _network: Network, deps: StatusDeps = {}): Promise<BridgeStatus> {
  const base = "https://api.ccip.chain.link/v2";
  let url: string;
  if (ref.messageId) url = `${base}/messages/${ref.messageId}`;
  else if (ref.txHash) url = `${base}/messages?sourceTransactionHash=${ref.txHash}&limit=1`;
  else throw new BridgeApiError("ccip tracking needs a messageId or a txHash");
  const { status, body } = await getJson(url, deps);
  if (status === 404) return { protocol: "ccip", state: "pending", stage: "NOT_INDEXED", detail: "the CCIP API has not indexed the message yet", ...(ref.txHash ? { srcTxHash: ref.txHash } : {}) };
  if (status !== 200) throw new BridgeApiError(`CCIP API answered HTTP ${status}`, status);
  const single = CcipMessage.safeParse(body);
  const listed = z.object({ data: z.array(CcipMessage) }).safeParse(body);
  const m = single.success ? single.data : listed.success ? listed.data.data[0] : undefined;
  if (!m) {
    if (listed.success) return { protocol: "ccip", state: "pending", stage: "NOT_INDEXED", ...(ref.txHash ? { srcTxHash: ref.txHash } : {}) };
    throw new BridgeApiError("CCIP API returned an unexpected body");
  }
  return {
    protocol: "ccip",
    state: mapCcipStatus(m.status),
    stage: m.status,
    messageId: m.messageId,
    ...(m.sendTransactionHash ?? ref.txHash ? { srcTxHash: (m.sendTransactionHash ?? ref.txHash)! } : {}),
    ...(m.receiptTransactionHash ? { dstTxHash: m.receiptTransactionHash } : {}),
    ...(m.readyForManualExecution ? { detail: "ready for manual execution on the destination chain" } : {}),
    url: `https://ccip.chain.link/msg/${m.messageId}`,
  };
}

// --- Axelarscan GMP -------------------------------------------------------------------------------------------------------------------

export function mapAxelarStatus(status: string, simplified?: string): BridgeState {
  const s = status.toLowerCase();
  const simple = simplified?.toLowerCase();
  if (s === "executed" || simple === "received") return "delivered";
  if (s === "error" || simple === "error") return "failed";
  return "pending"; // called, confirming, approving, approved, executing, insufficient_fee, ...
}

const AxelarMessage = z
  .object({
    status: str.optional(),
    simplified_status: str.optional(),
    is_insufficient_fee: z.boolean().optional(),
    call: z.object({ transactionHash: str.optional(), id: str.optional() }).passthrough().optional(),
    executed: z.object({ transactionHash: str.optional() }).passthrough().optional(),
    error: z.object({ error: z.object({ message: str.optional() }).passthrough().optional() }).passthrough().optional(),
  })
  .passthrough();

export async function trackAxelar(ref: BridgeRef, network: Network, deps: StatusDeps = {}): Promise<BridgeStatus> {
  const api = network === "mainnet" ? "https://api.axelarscan.io" : "https://testnet.api.axelarscan.io";
  const site = network === "mainnet" ? "https://axelarscan.io" : "https://testnet.axelarscan.io";
  const query = ref.txHash ? { txHash: ref.txHash } : ref.messageId ? { messageId: ref.messageId } : undefined;
  if (!query) throw new BridgeApiError("axelar tracking needs a txHash or a messageId");
  const { status, body } = await getJson(`${api}/gmp/searchGMP`, deps, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(query) });
  if (status !== 200) throw new BridgeApiError(`Axelarscan answered HTTP ${status}`, status);
  const parsed = z.object({ data: z.array(AxelarMessage) }).safeParse(body);
  if (!parsed.success) throw new BridgeApiError("Axelarscan returned an unexpected body");
  const m = parsed.data.data[0];
  const link = `${site}/gmp/${ref.txHash ?? ref.messageId}`;
  if (!m) return { protocol: "axelar", state: "pending", stage: "NOT_INDEXED", detail: "Axelarscan has not indexed the message yet", ...(ref.txHash ? { srcTxHash: ref.txHash } : {}), url: link };
  const stage = m.status ?? "unknown";
  const src = m.call?.transactionHash ?? ref.txHash;
  const dst = m.executed?.transactionHash;
  const detail = m.is_insufficient_fee ? "insufficient gas paid: top up the gas payment on Axelarscan" : m.error?.error?.message;
  return {
    protocol: "axelar",
    state: mapAxelarStatus(stage, m.simplified_status),
    stage,
    ...(src ? { srcTxHash: src } : {}),
    ...(dst ? { dstTxHash: dst } : {}),
    ...(m.call?.id ? { messageId: m.call.id } : {}),
    ...(detail ? { detail } : {}),
    url: link,
  };
}

export function trackerFor(protocol: BridgeProtocol): (ref: BridgeRef, network: Network, deps?: StatusDeps) => Promise<BridgeStatus> {
  return protocol === "layerzero" ? trackLayerZero : protocol === "ccip" ? trackCcip : trackAxelar;
}

/** Axelarscan fee estimate for an ITS transfer, in the source chain's 18-dp wei-style unit (Hedera: divide by 1e10 for tinybars). */
export async function estimateAxelarItsFeeWei(network: Network, sourceChain: string, destinationChain: string, deps: StatusDeps = {}): Promise<bigint> {
  const api = network === "mainnet" ? "https://api.axelarscan.io" : "https://testnet.api.axelarscan.io";
  const f = deps.fetchImpl ?? fetch;
  const res = await f(`${api}/gmp/estimateITSFee`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ sourceChain, destinationChain, event: "InterchainTransfer" }),
    signal: AbortSignal.timeout(deps.timeoutMs ?? 15_000),
  });
  const text = (await res.text()).trim();
  if (!res.ok) throw new BridgeApiError(`Axelarscan fee estimate answered HTTP ${res.status}`, res.status);
  // The endpoint returns a bare integer string; tolerate a JSON number or `{ "fee": "..." }` too.
  let raw: string = text;
  // A bare integer must not go through JSON.parse: 18-dp amounts exceed 2^53 and would lose precision as a JS number.
  if (!/^\d+$/.test(text)) {
    try {
      const j: unknown = JSON.parse(text);
      if (typeof j === "string") raw = j;
      else if (j && typeof j === "object" && "fee" in j) raw = String((j as { fee: unknown }).fee);
    } catch {
      /* not JSON: validated below */
    }
  }
  if (!/^\d+$/.test(raw)) throw new BridgeApiError(`Axelarscan fee estimate was not an integer: ${text.slice(0, 80)}`);
  return BigInt(raw);
}
