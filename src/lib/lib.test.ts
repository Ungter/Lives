import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { createManualClock } from "./clock.js";
import { canonicalJson, hashBytes, hashJson, sha256Hex } from "./hash.js";
import { HttpError, HttpTimeoutError, fetchJson, fetchWithRetry } from "./http.js";
import { createLogger, redact, redactString, registerSecrets, type LogRecord } from "./log.js";
import { createMirrorClient, toMirrorTransactionId } from "./mirror.js";
import {
  evmAddressToHederaId,
  formatUnitsString,
  hbarToTinybar,
  hederaIdToEvmAddress,
  isLongZeroAddress,
  parseUnitsString,
  tinybarToHbar,
  tinybarToWeibar,
  toEvmAddress,
  weibarToTinybar,
} from "./rpc.js";

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

describe("hash", () => {
  it("sorts keys and drops undefined", () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: undefined }], z: "x" })).toBe('{"a":[2,{"d":1}],"b":1,"z":"x"}');
  });

  it("matches a known sha256", () => {
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(hashBytes("abc")).toBe("sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(hashJson({ a: 1 })).toBe(`sha256:${sha256Hex('{"a":1}')}`);
    expect(hashJson({ a: 1 })).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("rejects non-JSON values", () => {
    expect(() => canonicalJson({ n: Number.NaN })).toThrow(TypeError);
    expect(() => canonicalJson({ n: 1n })).toThrow(TypeError);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => canonicalJson(cyclic)).toThrow(/cyclic/);
  });

  it("is invariant to key order (property)", () => {
    fc.assert(
      fc.property(fc.dictionary(fc.string({ maxLength: 6 }), fc.jsonValue(), { maxKeys: 8 }), (record) => {
        const reversed = Object.fromEntries(Object.entries(record).reverse());
        expect(hashJson(reversed)).toBe(hashJson(record));
      }),
    );
  });

  it("canonical form round-trips through JSON.parse (property)", () => {
    fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        const text = canonicalJson(value);
        expect(canonicalJson(JSON.parse(text))).toBe(text);
      }),
    );
  });
});

describe("http", () => {
  it("retries 5xx then succeeds", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(json({}, 503)).mockResolvedValueOnce(json({ ok: 1 }));
    const sleep = vi.fn(async () => undefined);
    const body = await fetchJson<{ ok: number }>("https://x.test/a", { fetchImpl, sleep, retries: 2 });
    expect(body.ok).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it("does not retry 4xx and throws HttpError without leaking the api key", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(json({ error: "no" }, 404));
    const err = await fetchJson("https://x.test/a?api_key=SUPERSECRETVALUE", { fetchImpl }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(404);
    expect((err as HttpError).message).not.toContain("SUPERSECRETVALUE");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("returns the last response when retries are exhausted", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => json({}, 500));
    const res = await fetchWithRetry("https://x.test", { fetchImpl, retries: 1, sleep: async () => undefined });
    expect(res.status).toBe(500);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("times out", async () => {
    const fetchImpl: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    await expect(fetchWithRetry("https://x.test", { fetchImpl, timeoutMs: 10, retries: 0 })).rejects.toBeInstanceOf(HttpTimeoutError);
  });
});

describe("log", () => {
  it("redacts sensitive keys, registered secrets and api-key shapes", () => {
    registerSecrets([`0x${"cd".repeat(32)}`]);
    const records: LogRecord[] = [];
    const logger = createLogger("t", { level: "debug", sink: (r) => records.push(r) });
    logger.info(`using key 0x${"cd".repeat(32)}`, { privateKey: "abc", nested: { apiKey: "k", txHash: "ab".repeat(32) }, note: "sk-ant-abcdefghijklmnopqrstuv" });
    const out = JSON.stringify(records);
    expect(out).not.toContain("cd".repeat(32));
    expect(out).not.toContain("sk-ant-abcdefghijkl");
    expect(out).toContain("ab".repeat(32)); // tx hashes stay readable
    expect(records[0]?.data).toMatchObject({ privateKey: "[redacted]", nested: { apiKey: "[redacted]" } });
  });

  it("redacts postgres passwords, bearer tokens and cycles", () => {
    expect(redactString("postgres://u:hunter2@h/db")).toBe("postgres://u:[redacted]@h/db");
    expect(redactString("Authorization: Bearer abcdefgh12345")).toContain("Bearer [redacted]");
    const cyc: Record<string, unknown> = { a: 1 };
    cyc.me = cyc;
    expect(redact(cyc)).toEqual({ a: 1, me: "[cycle]" });
  });

  it("respects the level", () => {
    const records: LogRecord[] = [];
    const logger = createLogger("t", { level: "warn", sink: (r) => records.push(r) });
    logger.info("no");
    logger.warn("yes");
    expect(records.map((r) => r.msg)).toEqual(["yes"]);
  });
});

describe("rpc helpers", () => {
  it("converts Hedera IDs to long-zero addresses and back", () => {
    expect(hederaIdToEvmAddress("0.0.4999355").toLowerCase()).toBe("0x00000000000000000000000000000000004c48bb");
    expect(evmAddressToHederaId("0x00000000000000000000000000000000004c48bb")).toBe("0.0.4999355");
    expect(isLongZeroAddress("0x00000000000000000000000000000000004c48bb")).toBe(true);
    expect(isLongZeroAddress("0xf67DBe9bD1B331cA379c44b5562EAa1CE831EbC2")).toBe(false);
    expect(() => evmAddressToHederaId("0xf67DBe9bD1B331cA379c44b5562EAa1CE831EbC2")).toThrow(/long-zero/);
    expect(toEvmAddress("0xf67DBe9bD1B331cA379c44b5562EAa1CE831EbC2")).toBe("0xf67DBe9bD1B331cA379c44b5562EAa1CE831EbC2");
  });

  it("round-trips IDs (property)", () => {
    fc.assert(
      fc.property(fc.nat({ max: 2 ** 31 }), (num) => {
        expect(evmAddressToHederaId(hederaIdToEvmAddress(`0.0.${num}`))).toBe(`0.0.${num}`);
      }),
    );
  });

  it("handles tinybar / weibar / WHBAR 8-dp units", () => {
    expect(hbarToTinybar("1")).toBe(100_000_000n);
    expect(hbarToTinybar("0.00000001")).toBe(1n);
    expect(() => hbarToTinybar("0.000000001")).toThrow(RangeError);
    expect(tinybarToHbar(150_000_000n)).toBe("1.5");
    expect(tinybarToWeibar(1n)).toBe(10_000_000_000n);
    expect(weibarToTinybar(10_000_000_000n)).toBe(1n);
    expect(() => weibarToTinybar(1n)).toThrow(RangeError);
    expect(weibarToTinybar(15_000_000_000n, { exact: false })).toBe(1n);
    expect(parseUnitsString("12.5", 6)).toBe(12_500_000n);
    expect(formatUnitsString(12_500_000n, 6)).toBe("12.5");
    expect(formatUnitsString(5n, 8)).toBe("0.00000005");
  });

  it("format and parse are inverse (property)", () => {
    fc.assert(fc.property(fc.bigInt({ min: 0n, max: 10n ** 20n }), fc.integer({ min: 0, max: 18 }), (n, d) => {
      expect(parseUnitsString(formatUnitsString(n, d), d)).toBe(n);
    }));
  });
});

describe("mirror client (mocked)", () => {
  const base = "https://mirror.test";

  it("decodes topic messages and follows pagination", async () => {
    const msg = (seq: number, text: string) => ({
      consensus_timestamp: `1.${seq}`,
      message: Buffer.from(text).toString("base64"),
      sequence_number: seq,
      topic_id: "0.0.1",
    });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ messages: [msg(1, '{"v":1}')], links: { next: "/api/v1/topics/0.0.1/messages?limit=1&timestamp=gt:1.1" } }))
      .mockResolvedValueOnce(json({ messages: [msg(2, "plain")], links: { next: null } }));
    const client = createMirrorClient(base, { fetchImpl });
    const messages = await client.getTopicMessages("0.0.1", { limit: 1 });
    expect(messages.map((m) => m.sequenceNumber)).toEqual([1, 2]);
    expect(messages[0]?.json).toEqual({ v: 1 });
    expect(messages[1]?.json).toBeUndefined();
    expect(messages[1]?.text).toBe("plain");
    expect(String(fetchImpl.mock.calls[0]?.[0])).toContain("/api/v1/topics/0.0.1/messages?limit=1&order=asc");
  });

  it("builds contract log queries with a timestamp range and topic0", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(json({ logs: [], links: { next: null } }));
    await createMirrorClient(base, { fetchImpl }).getContractLogs("0.0.5", { topic0: "0xabc", fromTimestamp: "10.1", toTimestamp: "20.2" });
    const url = String(fetchImpl.mock.calls[0]?.[0]);
    expect(url).toContain("topic0=0xabc");
    expect(url).toContain("timestamp=gt%3A10.1");
    expect(url).toContain("timestamp=lte%3A20.2");
  });

  it("returns call results and revert errors without throwing", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ result: "0x2a" }))
      .mockResolvedValueOnce(json({ _status: { messages: [{ message: "CONTRACT_REVERT_EXECUTED", detail: "boom", data: "0x08c379a0" }] } }, 400));
    const client = createMirrorClient(base, { fetchImpl });
    const ok = await client.callContract({ to: "0x00000000000000000000000000000000004c4b3b", data: "0x1234", estimate: true });
    expect(ok).toMatchObject({ ok: true, result: "0x2a", gasEstimate: 42n });
    const bad = await client.callContract({ to: "0x00000000000000000000000000000000004c4b3b", data: "0x1234" });
    expect(bad).toEqual({ ok: false, error: "CONTRACT_REVERT_EXECUTED", detail: "boom", revertData: "0x08c379a0" });
    const body = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;
    expect(body).toMatchObject({ estimate: true, block: "latest", data: "0x1234" });
  });

  it("converts SDK transaction ids", () => {
    expect(toMirrorTransactionId("0.0.1234@1700000000.123456789")).toBe("0.0.1234-1700000000-123456789");
    expect(toMirrorTransactionId("0.0.1234-1-2")).toBe("0.0.1234-1-2");
  });
});

describe("mirror client (live read)", () => {
  it.skipIf(!process.env.LIVE_READ)("reads the agent topic IDENTITY message and a token", async () => {
    const client = createMirrorClient("https://testnet.mirrornode.hedera.com");
    const [first] = await client.getTopicMessages("0.0.11722570", { limit: 1, maxPages: 1 });
    expect(first?.sequenceNumber).toBe(1);
    expect((first?.json as { type?: string } | undefined)?.type).toBe("IDENTITY");
    expect((await client.getToken("0.0.5449")).symbol).toBe("USDC");
  });
});

describe("manual clock", () => {
  it("wakes sleepers on advance", async () => {
    const clock = createManualClock(1000);
    let woke = false;
    const sleeping = clock.sleep(50).then(() => (woke = true));
    clock.advance(49);
    await Promise.resolve();
    expect(woke).toBe(false);
    clock.advance(1);
    await sleeping;
    expect(woke).toBe(true);
    expect(clock.now()).toBe(1050);
  });
});
