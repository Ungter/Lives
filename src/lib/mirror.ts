// Typed Hedera mirror-node client (read-only GETs plus POST /api/v1/contracts/call for simulation).
import { z } from "zod";
import type { Env } from "../config/env.js";
import { resolveNetwork } from "../config/networks.js";
import type { Network } from "../shared/schemas.js";
import { HttpError, fetchJson, type HttpOptions } from "./http.js";

const Links = z.object({ next: z.string().nullable().optional() }).partial().optional();

export const MirrorAccountSchema = z
  .object({
    account: z.string(),
    alias: z.string().nullable().optional(),
    evm_address: z.string().nullable().optional(),
    key: z.object({ _type: z.string(), key: z.string() }).nullable().optional(),
    balance: z.object({
      balance: z.number(),
      timestamp: z.string().optional(),
      tokens: z.array(z.object({ token_id: z.string(), balance: z.number() })).optional(),
    }),
    max_automatic_token_associations: z.number().optional(),
    deleted: z.boolean().optional(),
  })
  .passthrough();
export type MirrorAccount = z.infer<typeof MirrorAccountSchema>;

export const MirrorTokenSchema = z
  .object({
    token_id: z.string(),
    name: z.string(),
    symbol: z.string(),
    decimals: z.union([z.string(), z.number()]).transform((v) => Number(v)),
    total_supply: z.string().optional(),
    type: z.string(),
    deleted: z.boolean().optional(),
  })
  .passthrough();
export type MirrorToken = z.infer<typeof MirrorTokenSchema>;

export const MirrorContractLogSchema = z
  .object({
    address: z.string(),
    contract_id: z.string(),
    data: z.string(),
    index: z.number(),
    topics: z.array(z.string()),
    block_number: z.number().optional(),
    timestamp: z.string(),
    transaction_hash: z.string(),
    transaction_index: z.number().nullable().optional(),
  })
  .passthrough();
export type MirrorContractLog = z.infer<typeof MirrorContractLogSchema>;

const TopicMessageRaw = z
  .object({
    consensus_timestamp: z.string(),
    message: z.string(),
    sequence_number: z.number(),
    topic_id: z.string(),
    running_hash: z.string().optional(),
    payer_account_id: z.string().optional(),
    chunk_info: z
      .object({
        number: z.number(),
        total: z.number(),
        initial_transaction_id: z
          .object({ account_id: z.string(), transaction_valid_start: z.string() })
          .passthrough()
          .optional(),
      })
      .nullable()
      .optional(),
  })
  .passthrough();

export interface MirrorTopicMessage {
  topicId: string;
  sequenceNumber: number;
  consensusTimestamp: string;
  payer?: string;
  /** UTF-8 text of the (reassembled) message. */
  text: string;
  /** Parsed JSON when the text is JSON, otherwise undefined. */
  json?: unknown;
  /** Present on every chunk. Messages above 1,024 bytes arrive as several entries sharing `initialTxId`; hcs/reader.ts reassembles them. */
  chunk?: { number: number; total: number; initialTxId?: string };
}

export const MirrorTopicSchema = z
  .object({ topic_id: z.string(), memo: z.string().optional(), submit_key: z.unknown().optional(), deleted: z.boolean().optional() })
  .passthrough();
export type MirrorTopic = z.infer<typeof MirrorTopicSchema>;

export const MirrorTransactionSchema = z
  .object({
    transaction_id: z.string(),
    consensus_timestamp: z.string(),
    name: z.string(),
    result: z.string(),
    entity_id: z.string().nullable().optional(),
    charged_tx_fee: z.number().optional(),
  })
  .passthrough();
export type MirrorTransaction = z.infer<typeof MirrorTransactionSchema>;

export interface ContractCallRequest {
  /** 0x address or Hedera ID-derived address. Must be funded (HIP-1217: even simulations need a balance). */
  from?: string;
  to: string;
  data: string;
  /** Tinybars (the mirror node's `value` is in tinybars). */
  value?: bigint;
  gas?: number;
  gasPrice?: number;
  /** estimate=true returns the gas estimate instead of executing a read. */
  estimate?: boolean;
  block?: "latest" | "pending" | number;
}

export type ContractCallResult =
  | { ok: true; result: string; gasEstimate?: bigint }
  | { ok: false; error: string; detail?: string; revertData?: string };

export interface PageOptions {
  limit?: number;
  /** Safety bound on followed `links.next`. Default 10. */
  maxPages?: number;
  order?: "asc" | "desc";
}

export interface MirrorClient {
  readonly baseUrl: string;
  getAccount(idOrAlias: string): Promise<MirrorAccount>;
  getTokenBalance(accountId: string, tokenId: string): Promise<bigint>;
  getToken(tokenId: string): Promise<MirrorToken>;
  getTopic(topicId: string): Promise<MirrorTopic>;
  /** Contract logs with `links.next` pagination. `fromTimestamp` is "seconds.nanos" exclusive. */
  getContractLogs(
    contractId: string,
    options?: PageOptions & { topic0?: string; fromTimestamp?: string; toTimestamp?: string },
  ): Promise<MirrorContractLog[]>;
  getTopicMessages(topicId: string, options?: PageOptions & { sequenceNumberGt?: number; fromTimestamp?: string }): Promise<MirrorTopicMessage[]>;
  /** Transaction by SDK id ("0.0.x@sec.nanos") or mirror id ("0.0.x-sec-nanos"). Returns every record (parent and children). */
  getTransaction(transactionId: string): Promise<MirrorTransaction[]>;
  /** POST /api/v1/contracts/call. Revert/validation errors are returned, not thrown. */
  callContract(request: ContractCallRequest): Promise<ContractCallResult>;
}

export interface MirrorClientOptions extends Pick<HttpOptions, "fetchImpl" | "sleep" | "timeoutMs" | "retries"> {}

/** SDK transaction ID to mirror format: 0.0.1234@1700000000.123456789 -> 0.0.1234-1700000000-123456789. */
export function toMirrorTransactionId(id: string): string {
  const m = /^(\d+\.\d+\.\d+)@(\d+)\.(\d+)$/.exec(id);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : id;
}

function decodeTopicMessage(raw: z.infer<typeof TopicMessageRaw>): MirrorTopicMessage {
  const text = Buffer.from(raw.message, "base64").toString("utf8");
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return {
    topicId: raw.topic_id,
    sequenceNumber: raw.sequence_number,
    consensusTimestamp: raw.consensus_timestamp,
    payer: raw.payer_account_id,
    text,
    json,
    chunk: raw.chunk_info
      ? {
          number: raw.chunk_info.number,
          total: raw.chunk_info.total,
          initialTxId: raw.chunk_info.initial_transaction_id
            ? `${raw.chunk_info.initial_transaction_id.account_id}@${raw.chunk_info.initial_transaction_id.transaction_valid_start}`
            : undefined,
        }
      : undefined,
  };
}

const CallErrorBody = z
  .object({ _status: z.object({ messages: z.array(z.object({ message: z.string().optional(), detail: z.string().optional(), data: z.string().optional() })) }).optional() })
  .passthrough();

export function createMirrorClient(baseUrl: string, options: MirrorClientOptions = {}): MirrorClient {
  const root = baseUrl.replace(/\/+$/, "");
  const http = (extra: HttpOptions = {}): HttpOptions => ({ ...options, ...extra });
  const getParsed = <T>(url: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>): Promise<T> =>
    fetchJson<T>(url, { ...http(), schema });

  async function getPaged<R>(
    path: string,
    params: Record<string, string | number | string[] | undefined>,
    key: string,
    item: z.ZodType<R, z.ZodTypeDef, unknown>,
    maxPages: number,
  ): Promise<R[]> {
    const query = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined) continue;
      for (const value of Array.isArray(v) ? v : [v]) query.append(k, String(value));
    }
    let next: string | null = `${path}?${query.toString()}`;
    const out: R[] = [];
    const page = z.object({ links: Links }).passthrough();
    for (let i = 0; next && i < maxPages; i++) {
      const body: Record<string, unknown> = await fetchJson<Record<string, unknown>>(`${root}${next}`, http());
      out.push(...z.array(item).parse(body[key] ?? []));
      next = page.parse(body).links?.next ?? null;
    }
    return out;
  }

  return {
    baseUrl: root,
    getAccount: (idOrAlias) => getParsed(`${root}/api/v1/accounts/${encodeURIComponent(idOrAlias)}`, MirrorAccountSchema),
    async getTokenBalance(accountId, tokenId) {
      const body = await fetchJson<{ tokens?: { token_id: string; balance: number }[] }>(
        `${root}/api/v1/accounts/${encodeURIComponent(accountId)}/tokens?token.id=${encodeURIComponent(tokenId)}`,
        http(),
      );
      return BigInt(body.tokens?.find((t) => t.token_id === tokenId)?.balance ?? 0);
    },
    getToken: (tokenId) => getParsed(`${root}/api/v1/tokens/${encodeURIComponent(tokenId)}`, MirrorTokenSchema),
    getTopic: (topicId) => getParsed(`${root}/api/v1/topics/${encodeURIComponent(topicId)}`, MirrorTopicSchema),
    getContractLogs(contractId, o = {}) {
      return getPaged(
        `/api/v1/contracts/${encodeURIComponent(contractId)}/results/logs`,
        {
          limit: o.limit ?? 100,
          order: o.order ?? "asc",
          topic0: o.topic0,
          // The mirror node accepts repeated `timestamp` params for a range.
          timestamp: [
            ...(o.fromTimestamp ? [`gt:${o.fromTimestamp}`] : []),
            ...(o.toTimestamp ? [`lte:${o.toTimestamp}`] : []),
          ],
        },
        "logs",
        MirrorContractLogSchema,
        o.maxPages ?? 10,
      );
    },
    async getTopicMessages(topicId, o = {}) {
      const raw = await getPaged(
        `/api/v1/topics/${encodeURIComponent(topicId)}/messages`,
        {
          limit: o.limit ?? 100,
          order: o.order ?? "asc",
          "sequencenumber": o.sequenceNumberGt !== undefined ? `gt:${o.sequenceNumberGt}` : undefined,
          timestamp: o.fromTimestamp ? `gt:${o.fromTimestamp}` : undefined,
        },
        "messages",
        TopicMessageRaw,
        o.maxPages ?? 10,
      );
      return raw.map(decodeTopicMessage);
    },
    async getTransaction(transactionId) {
      const body = await fetchJson<{ transactions?: unknown[] }>(
        `${root}/api/v1/transactions/${encodeURIComponent(toMirrorTransactionId(transactionId))}`,
        http(),
      );
      return z.array(MirrorTransactionSchema).parse(body.transactions ?? []);
    },
    async callContract(request) {
      const payload: Record<string, unknown> = {
        block: String(request.block ?? "latest"),
        data: request.data,
        to: request.to,
        estimate: request.estimate ?? false,
      };
      if (request.from) payload.from = request.from;
      if (request.value !== undefined) payload.value = Number(request.value);
      if (request.gas !== undefined) payload.gas = request.gas;
      if (request.gasPrice !== undefined) payload.gasPrice = request.gasPrice;
      try {
        const body = await fetchJson<{ result?: string }>(`${root}/api/v1/contracts/call`, {
          ...http({ retries: 0 }),
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        const result = body.result ?? "0x";
        return {
          ok: true,
          result,
          gasEstimate: request.estimate && result !== "0x" ? BigInt(result) : undefined,
        };
      } catch (err) {
        if (err instanceof HttpError && err.status >= 400 && err.status < 500) {
          const parsed = CallErrorBody.safeParse(safeJson(err.body));
          const first = parsed.success ? parsed.data._status?.messages[0] : undefined;
          return {
            ok: false,
            error: first?.message ?? `HTTP ${err.status}`,
            detail: first?.detail,
            revertData: first?.data,
          };
        }
        throw err;
      }
    },
  };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function mirrorClientFor(env: Env, network: Network = env.NETWORK, options: MirrorClientOptions = {}): MirrorClient {
  return createMirrorClient(resolveNetwork(env, network).mirrorUrl, options);
}

/** GET /api/v1/schedules/{id} (N7 approvals). `executed_timestamp` is set once the scheduled transaction ran; `deleted` after ScheduleDelete. */
export const MirrorScheduleSchema = z
  .object({
    schedule_id: z.string(),
    creator_account_id: z.string().optional(),
    payer_account_id: z.string().optional(),
    memo: z.string().optional(),
    executed_timestamp: z.string().nullable().optional(),
    deleted: z.boolean().optional(),
    expiration_time: z.string().nullable().optional(),
    wait_for_expiry: z.boolean().optional(),
    transaction_body: z.string().optional(),
    signatures: z.array(z.object({ public_key_prefix: z.string().optional(), type: z.string().optional() }).passthrough()).optional(),
  })
  .passthrough();
export type MirrorSchedule = z.infer<typeof MirrorScheduleSchema>;

/** The schedule, or undefined while the mirror node does not know it yet (404). */
export async function getMirrorSchedule(baseUrl: string, scheduleId: string, options: MirrorClientOptions = {}): Promise<MirrorSchedule | undefined> {
  try {
    return await fetchJson<MirrorSchedule>(`${baseUrl.replace(/\/+$/, "")}/api/v1/schedules/${encodeURIComponent(scheduleId)}`, { ...options, schema: MirrorScheduleSchema });
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) return undefined;
    throw err;
  }
}
