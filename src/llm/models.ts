// AI SDK (Vercel) Anthropic factory, an LlmClient implementation and a mock for tests.
// agentModel(): AGENT_MODEL at AGENT_EFFORT (thesis, planning, evidence labelling). smallModel(): SMALL_MODEL at SMALL_EFFORT
// (mention classification, news relevance, fold summaries).
// The harness: every system prompt gets the current date and time (context.ts); calls may carry tools (src/agent/tools), which run
// in a bounded multi-step loop; each call and tool run is recorded as an activity step for the web's live view (src/agent/activity.ts).
import { createAnthropic, type AnthropicProvider } from "@ai-sdk/anthropic";
import { NoObjectGeneratedError, NoOutputGeneratedError, Output, generateText, isStepCount, tool, type LanguageModel, type ToolSet } from "ai";
import { ZodError } from "zod";
import { activityStep, type StepHandle } from "../agent/activity.js";
import { EnvError, type Env } from "../config/env.js";
import { systemClock } from "../lib/clock.js";
import { createLogger, redactString, type Logger } from "../lib/log.js";
import type { AgentTool, Clock, GenerateObjectOptions, GenerateTextOptions, GenerationTooling, LlmClient, ModelTier } from "../shared/ports.js";
import { toolsNote, withTimeContext } from "./context.js";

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
  /** The "now" stamped into every system prompt. */
  clock?: Pick<Clock, "now">;
}

const DEFAULT_MAX_STEPS = 6;
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const preview = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value) ?? "");

/** Runs one tool call for the model: an activity step around it, errors returned to the model instead of thrown. */
async function runTool(t: AgentTool, input: unknown, logger: Logger): Promise<unknown> {
  const step = activityStep({ kind: "tool", title: t.title(input), tool: { name: t.name, input: preview(input) } });
  try {
    const output = await t.run(input);
    step.done({ ...(t.summarize ? { summary: t.summarize(output) } : {}), tool: { name: t.name, output: preview(output) } });
    return t.toModel ? t.toModel(output) : output;
  } catch (err) {
    logger.warn("tool failed", { tool: t.name, error: redactString(messageOf(err)).slice(0, 300) });
    step.fail(err);
    return { error: messageOf(err) };
  }
}

/** The AI SDK settings for a call's tools: the tool set, the step budget, and the model's notes between steps on the activity. */
function toolSettings(options: GenerationTooling, thinking: StepHandle | undefined, logger: Logger): Record<string, unknown> {
  const tools = options.tools ?? [];
  if (tools.length === 0) return {};
  const set: ToolSet = Object.fromEntries(
    tools.map((t) => [t.name, tool({ description: t.description, inputSchema: t.input, execute: (input: unknown) => runTool(t, input, logger) } as never)]),
  );
  return {
    tools: set,
    stopWhen: isStepCount(options.maxSteps ?? DEFAULT_MAX_STEPS),
    onStepEnd: (step: { text?: string; toolCalls?: unknown[] }) => {
      const note = step.text?.trim();
      if (note && (step.toolCalls?.length ?? 0) > 0) thinking?.update({ summary: note });
    },
  };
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
  const clock = deps.clock ?? systemClock;
  const thinkingStep = (options: GenerationTooling): StepHandle | undefined => (options.activity ? activityStep({ kind: "thinking", title: options.activity }) : undefined);
  const systemOf = (options: GenerationTooling & { system: string }): string =>
    withTimeContext(options.tools?.length ? `${options.system}\n\n${toolsNote(options.tools.map((t) => t.name))}` : options.system, clock);
  const handles: Record<ModelTier, ModelHandle> = {
    agent: agentModel(deps.env, provider),
    small: smallModel(deps.env, provider),
  };

  return {
    async generateObject<T>(options: GenerateObjectOptions<T>): Promise<T> {
      const h = handles[options.tier ?? "agent"];
      const schemaName = options.schemaName ?? "output";
      const maxRetries = options.maxRetries ?? 2;
      const thinking = thinkingStep(options);
      let prompt = options.prompt;
      let lastDetail = "unknown";
      try {
        for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
          try {
            const result = await genText({
              ...h.callOptions,
              output: Output.object({ schema: options.schema, name: schemaName }),
              system: systemOf(options),
              prompt,
              ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
              ...toolSettings(options, thinking, logger),
            } as Parameters<typeof generateText>[0]);
            const parsed = options.schema.parse((result as { output: unknown }).output);
            thinking?.done();
            return parsed;
          } catch (err) {
            const detail = describeFailure(err);
            if (detail === undefined) throw err;
            lastDetail = detail;
            logger.warn("llm schema violation", { schemaName, attempt, detail: redactString(detail).slice(0, 500) });
            prompt = `${options.prompt}\n\nYour previous answer was rejected by validation: ${detail}\nReturn a corrected answer that satisfies the schema exactly.`;
          }
        }
        throw new LlmSchemaError(schemaName, maxRetries + 1, lastDetail.slice(0, 500));
      } catch (err) {
        thinking?.fail(err);
        throw err;
      }
    },

    async generateText(options: GenerateTextOptions): Promise<string> {
      const h = handles[options.tier ?? "agent"];
      const thinking = thinkingStep(options);
      try {
        const result = await genText({
          ...h.callOptions,
          system: systemOf(options),
          prompt: options.prompt,
          ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
          ...toolSettings(options, thinking, logger),
        } as Parameters<typeof generateText>[0]);
        thinking?.done();
        return (result as { text: string }).text;
      } catch (err) {
        thinking?.fail(err);
        throw err;
      }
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
