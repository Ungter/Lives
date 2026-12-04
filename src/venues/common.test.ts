import { describe, expect, it, vi } from "vitest";
import { parseEnv } from "../config/env.js";
import type { MirrorClient } from "../lib/mirror.js";
import type { HederaPublicClient } from "../lib/rpc.js";
import { VenueRevertError, createEvmReader, deadlineSeconds, paramBigint, paramBool, paramNumber, paramString, settleReads } from "./common.js";
import { createManualClock } from "../lib/clock.js";

const env = parseEnv({});
const TO = "0x00000000000000000000000000000000003c4370";
const DATA = "0x1234";

function setup(rpcCall: ReturnType<typeof vi.fn>, mirrorCall?: ReturnType<typeof vi.fn>) {
  const rpc = { call: rpcCall } as unknown as HederaPublicClient;
  const mirror = { callContract: mirrorCall ?? vi.fn() } as unknown as MirrorClient;
  return createEvmReader("mainnet", { env, rpc, mirror });
}

describe("createEvmReader (JSON-RPC first, mirror fallback)", () => {
  it("returns the RPC result", async () => {
    const rpcCall = vi.fn().mockResolvedValue({ data: "0xabcd" });
    const mirrorCall = vi.fn();
    await expect(setup(rpcCall, mirrorCall)(TO, DATA)).resolves.toBe("0xabcd");
    expect(mirrorCall).not.toHaveBeenCalled();
  });

  it("reports a revert without falling back (a missing pool reverts on both)", async () => {
    const rpcCall = vi.fn().mockRejectedValue(new Error("execution reverted: CONTRACT_REVERT_EXECUTED"));
    const mirrorCall = vi.fn();
    await expect(setup(rpcCall, mirrorCall)(TO, DATA)).rejects.toBeInstanceOf(VenueRevertError);
    expect(mirrorCall).not.toHaveBeenCalled();
  });

  it("falls back to the mirror node when the relay blacklists the contract, and then skips the relay for that target", async () => {
    const rpcCall = vi.fn().mockRejectedValue(new Error(`Error occurred during transaction simulation: contract ${TO} is blacklisted`));
    const mirrorCall = vi.fn().mockResolvedValue({ ok: true, result: "0x01" });
    const read = setup(rpcCall, mirrorCall);
    await expect(read(TO, DATA)).resolves.toBe("0x01");
    await expect(read(TO, DATA)).resolves.toBe("0x01");
    expect(rpcCall).toHaveBeenCalledTimes(1);
    expect(mirrorCall).toHaveBeenCalledTimes(2);
  });

  it("falls back on transport errors and retries mirror rate limits", async () => {
    const rpcCall = vi.fn().mockRejectedValue(new Error("fetch failed"));
    const mirrorCall = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: "Too Many Requests", detail: "Invalid request" })
      .mockResolvedValueOnce({ ok: true, result: "0x02" });
    await expect(setup(rpcCall, mirrorCall)(TO, DATA)).resolves.toBe("0x02");
    expect(mirrorCall).toHaveBeenCalledTimes(2);
  });

  it("maps a mirror revert to VenueRevertError and other mirror failures to a plain error", async () => {
    const rpcCall = vi.fn().mockRejectedValue(new Error("fetch failed"));
    await expect(setup(rpcCall, vi.fn().mockResolvedValue({ ok: false, error: "CONTRACT_REVERT_EXECUTED" }))(TO, DATA)).rejects.toBeInstanceOf(VenueRevertError);
    const other = setup(rpcCall, vi.fn().mockResolvedValue({ ok: false, error: "Bad Gateway" }));
    await expect(other(TO, DATA)).rejects.toThrow(/read failed on mainnet: Bad Gateway/);
  });

  it("uses an injected reader as is", async () => {
    const evmRead = vi.fn().mockResolvedValue("0x03");
    const read = createEvmReader("testnet", { env, evmRead });
    expect(read).toBe(evmRead);
  });
});

describe("settleReads", () => {
  it("drops reverts and keeps the rest in order", async () => {
    const out = await settleReads([1, 2, 3], async (n) => {
      if (n === 2) throw new VenueRevertError("no pool");
      return n * 10;
    });
    expect(out).toEqual([
      { item: 1, value: 10 },
      { item: 3, value: 30 },
    ]);
  });

  it("rethrows anything that is not a revert", async () => {
    await expect(
      settleReads([1], async () => {
        throw new Error("network down");
      }),
    ).rejects.toThrow("network down");
  });
});

describe("param helpers", () => {
  it("read typed values and reject wrong types", () => {
    const p = { a: "12", b: 5, c: "x", d: true, e: -1 };
    expect(paramBigint(p, "a")).toBe(12n);
    expect(paramBigint(p, "b")).toBe(5n);
    expect(paramBigint(p, "missing")).toBeUndefined();
    expect(() => paramBigint(p, "c")).toThrow(TypeError);
    expect(() => paramBigint(p, "e")).toThrow(TypeError);
    expect(paramNumber(p, "b")).toBe(5);
    expect(() => paramNumber(p, "c")).toThrow(TypeError);
    expect(paramString(p, "c")).toBe("x");
    expect(() => paramString(p, "b")).toThrow(TypeError);
    expect(paramBool(p, "d")).toBe(true);
    expect(() => paramBool(p, "a")).toThrow(TypeError);
  });

  it("deadlineSeconds is now + 20 minutes unless given", () => {
    const clock = createManualClock(1_800_000_000_000);
    expect(deadlineSeconds(clock)).toBe(1_800_001_200n);
    expect(deadlineSeconds(clock, { deadline: 42 })).toBe(42n);
  });
});
