// Minimal JSON-RPC client for the local fork: raw results and revert data, without viem's error wrapping.

export class JsonRpcError extends Error {
  readonly code: number;
  /** Revert data (hex) when the node returns it. */
  readonly data?: string;
  constructor(method: string, error: { code?: number; message?: string; data?: unknown }) {
    super(`${method}: ${error.message ?? "JSON-RPC error"}`);
    this.name = "JsonRpcError";
    this.code = error.code ?? -32603;
    const data = typeof error.data === "string" ? error.data : (error.data as { data?: unknown } | undefined)?.data;
    if (typeof data === "string") this.data = data;
  }
}

export interface JsonRpc {
  readonly url: string;
  call<T = unknown>(method: string, params?: unknown[]): Promise<T>;
}

export function createJsonRpc(url: string, fetchImpl: typeof fetch = fetch): JsonRpc {
  let id = 0;
  return {
    url,
    async call<T>(method: string, params: unknown[] = []): Promise<T> {
      const res = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
      const body = (await res.json()) as { result?: T; error?: { code?: number; message?: string; data?: unknown } };
      if (body.error) throw new JsonRpcError(method, body.error);
      return body.result as T;
    },
  };
}

export const toQuantity = (value: bigint | number): `0x${string}` => `0x${BigInt(value).toString(16)}`;
