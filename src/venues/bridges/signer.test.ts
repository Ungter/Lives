import { decodeFunctionData, encodeFunctionResult, erc20Abi, getAddress, type Address, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { parseEnv } from "../../config/env.js";
import { createManualClock } from "../../lib/clock.js";
import { VenueRevertError } from "../common.js";
import { itsAbi } from "./abi.js";
import { createAxelarAdapter, weiToTinybar } from "./index.js";
import { bridgeOptionsFromEnv, createLocalRemoteSigner, RemoteSignerError, type RemoteChainClient } from "./signer.js";
import type { RemoteTx } from "./types.js";

// Hardhat/anvil account #0: a public test key, never funded anywhere real.
const TEST_KEY = "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const TEST_ADDRESS = getAddress("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
const TOKEN = getAddress("0x9999999999999999999999999999999999999999");
const SPENDER = getAddress("0x8888888888888888888888888888888888888888");
const ITS = getAddress("0xB5FB4BE02232B1bBA4dC8f81dc24C26980dE9e3C");

function fakeClient(state: { allowance: bigint; revert?: "approve" | "send" }) {
  const sent: { to: Address; data: Hex; value: bigint }[] = [];
  const client: RemoteChainClient = {
    allowance: async (token, owner, spender) => {
      expect([token, owner, spender]).toEqual([TOKEN, TEST_ADDRESS, SPENDER]);
      return state.allowance;
    },
    send: async (tx) => {
      sent.push(tx);
      return `0x${String(sent.length).padStart(64, "0")}` as Hex;
    },
    wait: async (hash) => {
      const i = Number(BigInt(hash)) - 1;
      const isApprove = sent[i]!.to === TOKEN;
      return (state.revert === "approve" && isApprove) || (state.revert === "send" && !isApprove) ? "reverted" : "success";
    },
  };
  return { client, sent };
}

const remoteTx = (over: Partial<RemoteTx> = {}): RemoteTx => ({
  chain: "base",
  evmChainId: 8453,
  to: ITS,
  data: "0xdeadbeef",
  value: "228400227237297670",
  description: "test",
  approve: { token: TOKEN, spender: SPENDER, amount: "1000000" },
  ...over,
});

describe("bridge-in remote signer", () => {
  it("derives the operator's EVM address and approves only when the allowance is short, then sends the bridge call with its wei value", async () => {
    const f = fakeClient({ allowance: 0n });
    const { address, signer } = createLocalRemoteSigner({ privateKeyHex: `0x${TEST_KEY}`, network: "mainnet", liveTx: () => true, clientFor: () => f.client });
    expect(address).toBe(TEST_ADDRESS);
    const { txHash } = await signer(remoteTx());
    expect(f.sent).toHaveLength(2);
    expect(f.sent[0]!.to).toBe(TOKEN);
    expect(decodeFunctionData({ abi: erc20Abi, data: f.sent[0]!.data })).toMatchObject({ functionName: "approve", args: [SPENDER, 1_000_000n] });
    expect(f.sent[1]).toEqual({ to: ITS, data: "0xdeadbeef", value: 228_400_227_237_297_670n });
    expect(txHash).toBe(`0x${"2".padStart(64, "0")}`);

    const enough = fakeClient({ allowance: 1_000_000n });
    await createLocalRemoteSigner({ privateKeyHex: TEST_KEY, network: "mainnet", liveTx: () => true, clientFor: () => enough.client }).signer(remoteTx());
    expect(enough.sent.map((s) => s.to)).toEqual([ITS]);
  });

  it("refuses without LIVE_TX, on unknown or mismatched chains, and when either transaction reverts", async () => {
    const f = fakeClient({ allowance: 0n });
    const off = createLocalRemoteSigner({ privateKeyHex: TEST_KEY, network: "mainnet", liveTx: () => false, clientFor: () => f.client }).signer;
    await expect(off(remoteTx())).rejects.toThrow(/LIVE_TX is not enabled/);
    const on = createLocalRemoteSigner({ privateKeyHex: TEST_KEY, network: "mainnet", liveTx: () => true, clientFor: () => f.client }).signer;
    await expect(on(remoteTx({ evmChainId: 84532 }))).rejects.toThrow(RemoteSignerError);
    await expect(on(remoteTx({ chain: "solana" }))).rejects.toThrow(/not a mainnet bridge chain/);
    expect(f.sent).toHaveLength(0);

    const badApprove = fakeClient({ allowance: 0n, revert: "approve" });
    await expect(createLocalRemoteSigner({ privateKeyHex: TEST_KEY, network: "mainnet", liveTx: () => true, clientFor: () => badApprove.client }).signer(remoteTx())).rejects.toThrow(/approve on base reverted/);
    expect(badApprove.sent).toHaveLength(1);
    const badSend = fakeClient({ allowance: 5_000_000n, revert: "send" });
    await expect(createLocalRemoteSigner({ privateKeyHex: TEST_KEY, network: "mainnet", liveTx: () => true, clientFor: () => badSend.client }).signer(remoteTx())).rejects.toThrow(/bridge-in transaction on base reverted/);
  });

  it("bridgeOptionsFromEnv: off by default, operator key when BRIDGE_REMOTE_SIGNER=operator, LIVE_TX read from env on every send", async () => {
    const keys = { HEDERA_MAINNET_OPERATOR_ID: "0.0.10976106", HEDERA_MAINNET_OPERATOR_KEY: `0x${TEST_KEY}` };
    expect(bridgeOptionsFromEnv(parseEnv(keys), "mainnet", {})).toBeUndefined();
    expect(bridgeOptionsFromEnv(parseEnv(keys), "mainnet", { BRIDGE_REMOTE_SIGNER: "none" })).toBeUndefined();
    expect(bridgeOptionsFromEnv(parseEnv({}), "mainnet", { BRIDGE_REMOTE_SIGNER: "operator" })).toBeUndefined();
    expect(() => bridgeOptionsFromEnv(parseEnv(keys), "mainnet", { BRIDGE_REMOTE_SIGNER: "metamask" })).toThrow(/must be "operator" or "none"/);

    const f = fakeClient({ allowance: 10n ** 30n });
    const dry = bridgeOptionsFromEnv(parseEnv(keys), "mainnet", { BRIDGE_REMOTE_SIGNER: "Operator" }, () => f.client)!;
    expect(dry.remoteSender).toBe(TEST_ADDRESS);
    await expect(dry.remoteSigner!(remoteTx())).rejects.toThrow(/LIVE_TX/);
    const live = bridgeOptionsFromEnv(parseEnv({ ...keys, LIVE_TX: "1" }), "mainnet", { BRIDGE_REMOTE_SIGNER: "operator" }, () => f.client)!;
    await live.remoteSigner!(remoteTx());
    expect(f.sent).toHaveLength(1);
    // the testnet operator key is not borrowed for mainnet and vice versa
    expect(bridgeOptionsFromEnv(parseEnv(keys), "testnet", { BRIDGE_REMOTE_SIGNER: "operator" })).toBeUndefined();
  });

  it("bridge-in defaults the source-chain sender to the signer address and submits through it", async () => {
    const remoteRead = async (_c: { key: string }, _to: string, data: Hex): Promise<Hex> => {
      const d = decodeFunctionData({ abi: itsAbi, data });
      const result = d.functionName === "registeredTokenAddress" ? TOKEN : SPENDER;
      return encodeFunctionResult({ abi: itsAbi, functionName: d.functionName, result } as never) as Hex;
    };
    const fetchImpl = (async (url: string | URL | Request) => (String(url).includes("estimateITSFee") ? new Response("228400227237297670") : new Response("{}", { status: 404 }))) as typeof fetch;
    const f = fakeClient({ allowance: 0n });
    const { address, signer } = createLocalRemoteSigner({ privateKeyHex: TEST_KEY, network: "mainnet", liveTx: () => true, clientFor: () => f.client });
    const a = createAxelarAdapter({ env: parseEnv({}), evmRead: async () => { throw new VenueRevertError("unused"); }, clock: createManualClock(1_800_000_000_000), bridges: { fetchImpl, remoteRead, remoteSigner: signer, remoteSender: address } });
    const q = await a.quote({ network: "mainnet", action: "bridgeIn", assetIn: "SAUCE", amountIn: "1000000", params: { srcChain: "base" } });
    const tx = await a.buildRemoteTx({ network: "mainnet", action: "bridgeIn", account: TEST_ADDRESS, quote: q });
    expect(tx).toMatchObject({ chain: "base", to: ITS, approve: { token: TOKEN, spender: SPENDER } });
    const { intentId } = await a.intent!.submit({ network: "mainnet", action: "bridgeIn", account: TEST_ADDRESS, quote: q });
    expect(intentId).toMatch(/^axelar:0x/);
    expect(f.sent.map((s) => s.to)).toEqual([TOKEN, ITS]);
  });

  it("Axelar fee scaling matches a real Hedera ITS send: msg.value 77444426 tinybar shows as 774444260000000000 on Axelarscan", () => {
    // mainnet tx 0xff25053b20a040ad0af7c630d4c3c643995f72a839ad74b45434a5d6e32b92ec: mirror node amount 77444426, Axelarscan gas_paid 7.7444426e17
    expect(weiToTinybar(774_444_260_000_000_000n)).toBe(77_444_426n);
  });
});
