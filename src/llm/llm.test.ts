import { NoObjectGeneratedError, type generateText } from "ai";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { EnvError, parseEnv } from "../config/env.js";
import { createFakeEmbeddings, createOpenRouterEmbeddings } from "./embeddings.js";
import { LlmSchemaError, agentModel, createLlmClient, createMockLlm, smallModel } from "./models.js";

const env = parseEnv({ ANTHROPIC_API_KEY: "sk-ant-test-key-not-real-0000", OPENROUTER_API_KEY: "or-test-key-not-real" });
const Schema = z.object({ answer: z.number() });

type SdkCall = Record<string, unknown> & { providerOptions?: unknown; system?: unknown; prompt?: unknown };
const sdkFn = () => vi.fn<(options: SdkCall) => Promise<unknown>>();
const asTextFn = (fn: ReturnType<typeof sdkFn>) => fn as unknown as typeof generateText;

describe("model handles", () => {
  it("use AGENT_/SMALL_ model and effort from env", () => {
    const custom = parseEnv({ ANTHROPIC_API_KEY: "k-k-k-k-k-k-k-k", AGENT_MODEL: "m-agent", AGENT_EFFORT: "high", SMALL_MODEL: "m-small", SMALL_EFFORT: "low" });
    const agent = agentModel(custom);
    const small = smallModel(custom);
    expect([agent.modelId, agent.effort, agent.tier]).toEqual(["m-agent", "high", "agent"]);
    expect([small.modelId, small.effort, small.tier]).toEqual(["m-small", "low", "small"]);
    expect(agent.callOptions.providerOptions).toEqual({ anthropic: { effort: "high" } });
  });

  it("defaults match env.example", () => {
    expect(agentModel(env)).toMatchObject({ modelId: "claude-sonnet-5-5", effort: "medium" });
    expect(smallModel(env)).toMatchObject({ modelId: "claude-haiku-5-5", effort: "high" });
  });

  it("requires ANTHROPIC_API_KEY", () => {
    expect(() => agentModel(parseEnv({}))).toThrow(EnvError);
  });
});

describe("createLlmClient (mocked AI SDK)", () => {
  it("returns the validated object and routes tier to the right model", async () => {
    const fn = sdkFn();
    fn.mockResolvedValue({ output: { answer: 42 } });
    const llm = createLlmClient({ env, generateTextFn: asTextFn(fn) });
    expect(await llm.generateObject({ schema: Schema, system: "s", prompt: "p", tier: "small" })).toEqual({ answer: 42 });
    const call = fn.mock.calls[0]?.[0];
    expect(call?.providerOptions).toEqual({ anthropic: { effort: "high" } });
    expect(call?.system).toBe("s");
  });

  it("retries schema violations with the error fed back, then succeeds", async () => {
    const fn = sdkFn();
    fn.mockRejectedValueOnce(new NoObjectGeneratedError({ message: "bad json", response: {}, usage: {}, finishReason: "stop" } as never))
      .mockResolvedValueOnce({ output: { answer: "nope" } })
      .mockResolvedValueOnce({ output: { answer: 7 } });
    const llm = createLlmClient({ env, generateTextFn: asTextFn(fn) });
    expect(await llm.generateObject({ schema: Schema, system: "s", prompt: "p" })).toEqual({ answer: 7 });
    expect(fn).toHaveBeenCalledTimes(3);
    expect(String(fn.mock.calls[2]?.[0]?.prompt)).toContain("rejected by validation");
  });

  it("rejects after maxRetries and rethrows non-schema errors", async () => {
    const bad = sdkFn();
    bad.mockResolvedValue({ output: { answer: "x" } });
    await expect(
      createLlmClient({ env, generateTextFn: asTextFn(bad) }).generateObject({ schema: Schema, system: "s", prompt: "p", maxRetries: 1 }),
    ).rejects.toBeInstanceOf(LlmSchemaError);
    expect(bad).toHaveBeenCalledTimes(2);
    const boom = sdkFn();
    boom.mockRejectedValue(new Error("network down"));
    await expect(createLlmClient({ env, generateTextFn: asTextFn(boom) }).generateObject({ schema: Schema, system: "s", prompt: "p" })).rejects.toThrow("network down");
    expect(boom).toHaveBeenCalledTimes(1);
  });

  it("generates text", async () => {
    const fn = sdkFn();
    fn.mockResolvedValue({ text: "hello" });
    const llm = createLlmClient({ env, generateTextFn: asTextFn(fn) });
    expect(await llm.generateText({ system: "s", prompt: "p" })).toBe("hello");
  });
});

describe("createMockLlm", () => {
  it("answers in order, validating with the schema and retrying like the real client", async () => {
    const llm = createMockLlm({ objects: [{ answer: "bad" }, { answer: 1 }, (o: { prompt: string }) => ({ answer: o.prompt.length })], texts: ["t1"] });
    expect(await llm.generateObject({ schema: Schema, system: "s", prompt: "p" })).toEqual({ answer: 1 });
    expect(await llm.generateObject({ schema: Schema, system: "s", prompt: "four" })).toEqual({ answer: 4 });
    expect(await llm.generateText({ system: "s", prompt: "p" })).toBe("t1");
    expect(llm.objectCalls).toHaveLength(2);
    await expect(llm.generateObject({ schema: Schema, system: "s", prompt: "p" })).rejects.toThrow(/no queued/);
    llm.queueObject({ answer: "x" }, { answer: "x" });
    await expect(llm.generateObject({ schema: Schema, system: "s", prompt: "p", maxRetries: 1 })).rejects.toBeInstanceOf(LlmSchemaError);
  });
});

describe("embeddings", () => {
  const vec = (n: number) => Array.from({ length: n }, (_, i) => i / n);

  it("OpenRouter: sends model and dimensions, orders results, validates size", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { input: string[] };
      return new Response(JSON.stringify({ data: body.input.map((_, index) => ({ index, embedding: vec(1536) })).reverse() }), { status: 200 });
    });
    const embeddings = createOpenRouterEmbeddings(env, { fetchImpl });
    const out = await embeddings.embed(["a", "b", "c"]);
    expect(out).toHaveLength(3);
    expect(out[0]).toHaveLength(1536);
    const init = fetchImpl.mock.calls[0]?.[1];
    expect(JSON.parse(String(init?.body))).toMatchObject({ model: "google/gemini-embedding-2", dimensions: 1536 });
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer or-test-key-not-real");
  });

  it("OpenRouter: rejects a wrong dimension and a missing key", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ data: [{ index: 0, embedding: vec(768) }] }), { status: 200 }));
    await expect(createOpenRouterEmbeddings(env, { fetchImpl }).embed(["a"])).rejects.toThrow(/768 dimensions, expected 1536/);
    expect(() => createOpenRouterEmbeddings(parseEnv({}))).toThrow(EnvError);
  });

  it("fake embeddings are unit-length, deterministic and word-overlap aware", async () => {
    const fake = createFakeEmbeddings(64);
    const [a, b, c] = await fake.embed(["hbar rally fades", "hbar rally ends", "completely different topic"]);
    const dot = (x: number[], y: number[]) => x.reduce((s, v, i) => s + v * y[i]!, 0);
    expect(Math.hypot(...a!)).toBeCloseTo(1, 6);
    expect((await fake.embed(["hbar rally fades"]))[0]).toEqual(a);
    expect(dot(a!, b!)).toBeGreaterThan(dot(a!, c!));
  });
});
