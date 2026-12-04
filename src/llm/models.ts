// AI SDK (Vercel) Anthropic factory, an LlmClient implementation and a mock for tests.
// agentModel(): AGENT_MODEL at AGENT_EFFORT (thesis, planning, evidence labelling). smallModel(): SMALL_MODEL at SMALL_EFFORT
// (mention classification, news relevance, fold summaries).
import { createAnthropic, type AnthropicProvider } from "@ai-sdk/anthropic";
import { NoObjectGeneratedError, NoOutputGeneratedError, Output, generateText, type LanguageModel } from "ai";
import { ZodError } from "zod";
import { EnvError, type Env } from "../config/env.js";
import { createLogger, redactString, type Logger } from "../lib/log.js";
import type { GenerateObjectOptions, GenerateTextOptions, LlmClient, ModelTier } from "../shared/ports.js";

export type Effort = Env["AGENT_EFFORT"];

/** A configured model plus the provider options (effort) to pass on every call: `generateText({ ...handle.callOptions, ... })`. */
export interface ModelHandle {
  tier: ModelTier;
  modelId: string;
  effort: Effort;
  model: LanguageModel;
  callOptions: { model: LanguageModel; providerOptions: { anthropic: { effort: Effort } } };
}

export function createAnthropicProvider(env: Env): AnthropicProvider {
  if (!env.ANTHROPIC_API_KEY) throw new EnvError(["ANTHROPIC_API_KEY"], ["ANTHROPIC_API_KEY is required for LLM calls"]);
  return createAnthropic({ apiKey: env.ANTHROPIC_API_KEY });
}

function handle(provider: AnthropicProvider, tier: ModelTier, modelId: string, effort: Effort): ModelHandle {
  const model = provider(modelId);
  return { tier, modelId, effort, model, callOptions: { model, providerOptions: { anthropic: { effort } } } };
}

export function agentModel(env: Env, provider: AnthropicProvider = createAnthropicProvider(env)): ModelHandle {
  return handle(provider, "agent", env.AGENT_MODEL, env.AGENT_EFFORT);
}

export function smallModel(env: Env, provider: AnthropicProvider = createAnthropicProvider(env)): ModelHandle {
  return handle(provider, "small", env.SMALL_MODEL, env.SMALL_EFFORT);
}

export class LlmSchemaError extends Error {
  readonly attempts: number;
  constructor(schemaName: string, attempts: number, detail: string) {
    super(`LLM output did not match schema "${schemaName}" after ${attempts} attempt(s): ${detail}`);
    this.name = "LlmSchemaError";
    this.attempts = attempts;
  }
}

export interface LlmClientDeps {
  env: Env;
  provider?: AnthropicProvider;
  logger?: Logger;
  /** Injection point for tests (default: the AI SDK's generateText; structured output uses its `output` setting). */
  generateTextFn?: typeof generateText;
}

function describeFailure(err: unknown): string | undefined {
  if (err instanceof ZodError) return err.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
  if (NoObjectGeneratedError.isInstance(err) || NoOutputGeneratedError.isInstance(err)) return err.message;
  return undefined;
}

/** LlmClient over the Anthropic provider. Schema violations are retried with the error fed back, then rejected with LlmSchemaError. */
export function createLlmClient(deps: LlmClientDeps): LlmClient {
  const logger = deps.logger ?? createLogger("llm");
  const provider = deps.provider ?? createAnthropicProvider(deps.env);
  const genText = deps.generateTextFn ?? generateText;
  const handles: Record<ModelTier, ModelHandle> = {
    agent: agentModel(deps.env, provider),
    small: smallModel(deps.env, provider),
  };

  return {
    async generateObject<T>(options: GenerateObjectOptions<T>): Promise<T> {
      const h = handles[options.tier ?? "agent"];
      const schemaName = options.schemaName ?? "output";
      const maxRetries = options.maxRetries ?? 2;
      let prompt = options.prompt;
      let lastDetail = "unknown";
      for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
        try {
          const result = await genText({
            ...h.callOptions,
            output: Output.object({ schema: options.schema, name: schemaName }),
            system: options.system,
            prompt,
            ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
          } as Parameters<typeof generateText>[0]);
          return options.schema.parse((result as { output: unknown }).output);
        } catch (err) {
          const detail = describeFailure(err);
          if (detail === undefined) throw err;
          lastDetail = detail;
          logger.warn("llm schema violation", { schemaName, attempt, detail: redactString(detail).slice(0, 500) });
          prompt = `${options.prompt}\n\nYour previous answer was rejected by validation: ${detail}\nReturn a corrected answer that satisfies the schema exactly.`;
        }
      }
      throw new LlmSchemaError(schemaName, maxRetries + 1, lastDetail.slice(0, 500));
    },

    async generateText(options: GenerateTextOptions): Promise<string> {
      const h = handles[options.tier ?? "agent"];
      const result = await genText({
        ...h.callOptions,
        system: options.system,
        prompt: options.prompt,
        ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      } as Parameters<typeof generateText>[0]);
      return (result as { text: string }).text;
    },
  };
}

// ---------------------------------------------------------------------------
// Mock
// ---------------------------------------------------------------------------

export type MockObjectResponse = unknown | ((options: GenerateObjectOptions<unknown>) => unknown | Promise<unknown>);
export type MockTextResponse = string | ((options: GenerateTextOptions) => string | Promise<string>);

export interface MockLlm extends LlmClient {
  readonly objectCalls: GenerateObjectOptions<unknown>[];
  readonly textCalls: GenerateTextOptions[];
  /** Queue more answers. */
  queueObject(...responses: MockObjectResponse[]): void;
  queueText(...responses: MockTextResponse[]): void;
}

/**
 * Deterministic LlmClient: answers come from queues, in order. Objects are validated with the caller's schema, and a
 * violation consumes the next answer exactly like the real client's retry. Running out of answers throws.
 */
export function createMockLlm(init: { objects?: MockObjectResponse[]; texts?: MockTextResponse[] } = {}): MockLlm {
  const objects = [...(init.objects ?? [])];
  const texts = [...(init.texts ?? [])];
  const objectCalls: GenerateObjectOptions<unknown>[] = [];
  const textCalls: GenerateTextOptions[] = [];
  return {
    objectCalls,
    textCalls,
    queueObject: (...r) => void objects.push(...r),
    queueText: (...r) => void texts.push(...r),
    async generateObject<T>(options: GenerateObjectOptions<T>): Promise<T> {
      objectCalls.push(options as GenerateObjectOptions<unknown>);
      const maxRetries = options.maxRetries ?? 2;
      let lastDetail = "unknown";
      for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
        if (objects.length === 0) throw new Error("mock LLM: no queued object response");
        const next = objects.shift();
        const value = typeof next === "function" ? await (next as (o: GenerateObjectOptions<unknown>) => unknown)(options as GenerateObjectOptions<unknown>) : next;
        const parsed = options.schema.safeParse(value);
        if (parsed.success) return parsed.data;
        lastDetail = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
      }
      throw new LlmSchemaError(options.schemaName ?? "output", maxRetries + 1, lastDetail);
    },
    async generateText(options) {
      textCalls.push(options);
      if (texts.length === 0) throw new Error("mock LLM: no queued text response");
      const next = texts.shift()!;
      return typeof next === "function" ? next(options) : next;
    },
  };
}
