import { describe, expect, it } from "vitest";
import { encodeAbiParameters, erc20Abi, encodeFunctionData, pad, toEventSelector, type Address, type Hex } from "viem";
import { createMirrorClient } from "../lib/mirror.js";
import { anvilArgs, startAnvil } from "./anvil.js";
import { accountNumFor, dealHts, htsBalanceSlot } from "./cheats.js";
import { parseBlockParam, patchBlockHeader, startHtsForwarder } from "./forwarder.js";
import { JsonRpcError, createJsonRpc, type JsonRpc } from "./jsonrpc.js";
import { createForkMirror, forkLogTimestamp } from "./mirror.js";
import { balanceChangesFromLogs, createForkSender } from "./sender.js";

const TRANSFER = toEventSelector("Transfer(address,address,uint256)");
const USDC = "0x0000000000000000000000000000000000001549";
const OPERATOR = "0x1178f263b564927705cCdB1eAB9966f7CA9B8a99" as Address;
const topic = (address: string) => pad(address as Hex, { size: 32 });

/** JSON-RPC double: answers from a handler table and records calls. */
function fakeRpc(handlers: Record<string, (params: unknown[]) => unknown>): JsonRpc & { calls: { method: string; params: unknown[] }[] } {
  const calls: { method: string; params: unknown[] }[] = [];
  return {
    url: "http://fork.test",
    calls,
    async call<T>(method: string, params: unknown[] = []): Promise<T> {
      calls.push({ method, params });
      const handler = handlers[method];
      if (!handler) throw new Error(`unexpected ${method}`);
      return handler(params) as T;
    },
  };
}

describe("forwarder helpers", () => {
  it("parses block parameters and leaves tags to the caller", () => {
    expect(parseBlockParam("0x29e7b9c")).toBe(43_940_764);
    expect(parseBlockParam(12)).toBe(12);
    expect(parseBlockParam({ blockNumber: "0x10" })).toBe(16);
    expect(parseBlockParam("latest")).toBeUndefined();
    expect(parseBlockParam({ blockHash: `0x${"ab".repeat(32)}` })).toBeUndefined();
  });

  it("adds the Cancun header fields and clears access lists", () => {
    const block = patchBlockHeader({ number: "0x1", transactions: [{ hash: "0x1", accessList: null }], blobGasUsed: "0x5" });
    expect(block).toMatchObject({ excessBlobGas: "0x0", blobGasUsed: "0x5", withdrawals: [], transactions: [{ accessList: [] }] });
    expect(patchBlockHeader(null)).toBeNull();
  });

  it("builds Hedera fork flags for anvil", () => {
    const args = anvilArgs({ forkUrl: "http://127.0.0.1:7546", chainId: 296 });
    expect(args).toEqual(expect.arrayContaining(["--fork-url", "http://127.0.0.1:7546", "--chain-id", "296", "--hardfork", "cancun", "--no-storage-caching"]));
  });
});

describe("cheats", () => {
  it("computes the emulation's balance slot", () => {
    expect(htsBalanceSlot(11_706_336n)).toBe(`0x70a08231${"0".repeat(48)}00b29fe0`);
  });

  it("resolves account numbers: long-zero, mirror, then the address suffix", async () => {
    const fetchImpl = (async (url: string) =>
      url.includes(OPERATOR) ? new Response(JSON.stringify({ account: "0.0.11706336" })) : new Response("", { status: 404 })) as unknown as typeof fetch;
    expect(await accountNumFor("https://mirror", USDC, fetchImpl)).toBe(5449n);
    expect(await accountNumFor("https://mirror", OPERATOR, fetchImpl)).toBe(11_706_336n);
    expect(await accountNumFor("https://mirror", "0x1111111111111111111111111111111111111111", fetchImpl)).toBe(0x11111111n);
  });

  it("warms the slot before writing a balance", async () => {
    const rpc = fakeRpc({ eth_call: () => "0x0", anvil_setStorageAt: () => true });
    await dealHts(rpc, USDC, OPERATOR, 11_706_336n, 5n);
    expect(rpc.calls.map((c) => c.method)).toEqual(["eth_call", "anvil_setStorageAt"]);
    expect(rpc.calls[1]!.params).toEqual([USDC, htsBalanceSlot(11_706_336n), pad("0x05", { size: 32 })]);
  });
});

describe("fork mirror", () => {
  it("orders fork log timestamps by block and log index", () => {
    const a = forkLogTimestamp(1_000n, 101n, 100n, 3);
    const b = forkLogTimestamp(1_000n, 102n, 100n, 0);
    expect(a).toBe("1000.000001003");
    expect(b > a).toBe(true);
    expect(() => forkLogTimestamp(1_000n, 99n, 100n, 0)).toThrow();
  });

  it("reads logs from the fork with exclusive cursors and maps them to mirror logs", async () => {
    const log = (block: string, index: string) => ({ address: "0xf67dbe9bd1b331ca379c44b5562eaa1ce831ebc2", topics: ["0xaa"], data: "0x", blockNumber: block, transactionHash: "0xh", transactionIndex: "0x0", logIndex: index });
    const rpc = fakeRpc({
      eth_getLogs: () => [log("0x65", "0x0"), log("0x66", "0x1")],
      eth_getBlockByNumber: ([n]) => ({ timestamp: n === "0x65" ? "0x3e8" : "0x3e9" }),
    });
    const mirror = createForkMirror({ rpc, upstream: createMirrorClient("https://unused"), fromBlock: 100n });
    const all = await mirror.getContractLogs("0xf67DBe9bD1B331cA379c44b5562EAa1CE831EbC2", { topic0: "0xaa" });
    expect(all.map((l) => l.timestamp)).toEqual(["1000.000001000", "1001.000002001"]);
    const later = await mirror.getContractLogs("0xf67DBe9bD1B331cA379c44b5562EAa1CE831EbC2", { fromTimestamp: all[0]!.timestamp });
    expect(later).toHaveLength(1);
    expect(rpc.calls[0]!.params[0]).toMatchObject({ fromBlock: "0x64", topics: ["0xaa"] });
  });

  it("returns reverts from contract calls instead of throwing", async () => {
    const rpc = fakeRpc({
      eth_estimateGas: () => {
        throw new JsonRpcError("eth_estimateGas", { code: 3, message: "execution reverted", data: "0x24a01144" });
      },
      eth_call: () => "0x01",
    });
    const mirror = createForkMirror({ rpc, upstream: createMirrorClient("https://unused"), fromBlock: 1n });
    expect(await mirror.callContract({ to: USDC, data: "0x", estimate: true })).toMatchObject({ ok: false, revertData: "0x24a01144" });
    expect(await mirror.callContract({ to: USDC, data: "0x", value: 100n })).toEqual({ ok: true, result: "0x01" });
    expect(rpc.calls[1]!.params[0]).toMatchObject({ value: "0x64" });
  });
});

describe("fork sender", () => {
  const transferLog = (from: string, to: string, amount: bigint) => ({ address: USDC, topics: [TRANSFER, topic(from), topic(to)], data: encodeAbiParameters([{ type: "uint256" }], [amount]) });

  it("maps HTS Transfer logs to Hedera balance changes", () => {
    const changes = balanceChangesFromLogs([transferLog(OPERATOR, "0x0000000000000000000000000000000000004b40", 7n), { address: "0xabc", topics: [TRANSFER], data: "0x" }], (a) =>
      a.toLowerCase() === OPERATOR.toLowerCase() ? "0.0.11706336" : `x:${a}`,
    );
    expect(changes).toEqual([
      { account: "0.0.11706336", asset: "0.0.5449", amount: "-7" },
      { account: "x:0x0000000000000000000000000000000000004b40", asset: "0.0.5449", amount: "7" },
    ]);
  });

  it("sends as the impersonated operator and records the result", async () => {
    const rpc = fakeRpc({
      anvil_impersonateAccount: () => null,
      eth_sendTransaction: () => "0xhash",
      eth_getTransactionReceipt: () => ({ status: "0x1", transactionHash: "0xhash", gasUsed: "0x5208", logs: [transferLog("0x0000000000000000000000000000000000004b40", OPERATOR, 9n)] }),
    });
    const sender = createForkSender({ rpc, accountId: "0.0.11706336", address: OPERATOR });
    const id = sender.newTransactionId();
    expect(id).toMatch(/^0\.0\.11706336@\d+\.\d{9}$/);
    const data = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [OPERATOR, 1n] });
    const result = await sender.sendEvm({ target: USDC, calldata: data, value: "0" }, { gas: 100_000, transactionId: id });
    expect(result).toMatchObject({ success: true, status: "SUCCESS", txId: id });
    expect(result.balanceChanges).toContainEqual({ account: "0.0.11706336", asset: "0.0.5449", amount: "9" });
    expect(sender.hashOf(id)).toBe("0xhash");
    expect(await sender.lookup(id)).toBe(result);
    expect(rpc.calls[1]!.params[0]).toMatchObject({ from: OPERATOR, to: USDC, gas: "0x186a0" });
    expect((await sender.sendNative({ kind: "submitMessage", topicId: "0.0.1", message: "x" }, { transactionId: "t" })).success).toBe(false);
  });
});

// Live: forwarder + anvil against Hedera testnet (reads the relay and mirror node; transactions stay local). FORK_TESTS=1, needs anvil.
describe.skipIf(!process.env.FORK_TESTS)("HTS fork end to end", () => {
  it("serves real token balances and lets a dealt balance move on the fork", async () => {
    const mirrorUrl = "https://testnet.mirrornode.hedera.com";
    const forwarder = await startHtsForwarder({ forkUrl: "https://testnet.hashio.io/api", mirrorUrl, chainId: 296 });
    const anvil = await startAnvil({ forkUrl: forwarder.url, chainId: 296, port: 8547 });
    try {
      const rpc = createJsonRpc(anvil.url);
      const balanceOf = async (holder: Address) =>
        BigInt(await rpc.call<string>("eth_call", [{ to: USDC, data: encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [holder] }) }, "latest"]));
      const operatorNum = await accountNumFor(mirrorUrl, OPERATOR);
      const real = await createMirrorClient(mirrorUrl).getTokenBalance("0.0.11706336", "0.0.5449");
      expect(await balanceOf(OPERATOR)).toBe(real);
      await dealHts(rpc, USDC, OPERATOR, operatorNum, 1_000_000n);
      expect(await balanceOf(OPERATOR)).toBe(1_000_000n);
      const sender = createForkSender({ rpc, accountId: "0.0.11706336", address: OPERATOR });
      const to = "0x0000000000000000000000000000000000004b40";
      const sent = await sender.sendEvm({ target: USDC, calldata: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, 250_000n] }), value: "0" }, { gas: 1_000_000, transactionId: sender.newTransactionId() });
      expect(sent.success).toBe(true);
      expect(sent.balanceChanges).toContainEqual({ account: "0.0.11706336", asset: "0.0.5449", amount: "-250000" });
      expect(await balanceOf(OPERATOR)).toBe(750_000n);
    } finally {
      await anvil.stop();
      await forwarder.close();
    }
  }, 180_000);
});
