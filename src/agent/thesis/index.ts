// Thesis compiler (M2, PROPOSAL 6.2): take text -> Thesis with >= 1 machine-checkable kill condition.
// The LLM drafts through the LlmClient port (zod-validated, assets constrained to the catalog); deterministic code in rules.ts enforces
// catalog membership, bearish sign inversion, the risk-dial short rule and falsifiability. Invalid model output: one retry, then reject.
import { createBm25 } from "../../catalog/bm25.js";
import { systemClock } from "../../lib/clock.js";
import { createLogger } from "../../lib/log.js";
import type { AgentTool, Clock, LlmClient } from "../../shared/ports.js";
import { CompileThesisInputSchema, type Catalog, type CatalogAsset, type CompileThesisInput, type ThesisResult } from "../../shared/schemas.js";
import { createDraftSchema } from "./draft.js";
import { fadeDraft } from "./fade.js";
import { buildThesisPrompt, buildThesisSystemPrompt, sanitizeInput } from "./prompt.js";
import { finalizeDraft } from "./rules.js";

export { sanitizeUntrusted, containsGraphMarkup, MAX_UNTRUSTED_CHARS } from "./sanitize.js";
export { createDraftSchema, type ThesisDraft } from "./draft.js";
export { fadeDraft } from "./fade.js";
export { buildThesisSystemPrompt, buildThesisPrompt } from "./prompt.js";
export { applyDefaultKillConditions, validateKillConditions, finalizeDraft, isCheckableOnChain, DEFAULT_CLARIFYING_QUESTIONS } from "./rules.js";

const log = createLogger("thesis");

export interface ThesisDeps {
  llm: LlmClient;
  /** Active network's allowlist; the LLM may only pick from it. */
  catalog: Catalog;
  clock?: Clock;
  /** Research tools (src/agent/tools): web search, page fetch, prices, for takes that depend on current facts. */
  tools?: readonly AgentTool[];
}

export interface CompileThesisOptions {
  /**
   * When no checkable kill condition can be derived: false (default) asks the user (needsClarification); true applies
   * timeAfter(now + horizonDays) + drawdownBelow(profile.maxDrawdownBps). Defaults are also applied when the input already
   * carries the user's answer to an earlier clarification (the user was asked once).
   */
  defaults?: boolean;
  /** Take the other side of the described view (X bot `fade`): the draft is inverted by code (see fade.ts) and default kill conditions apply. */
  fade?: boolean;
}

/** The result plus the compiler's notes (what was dropped or adjusted), for the evidence graph and logs. */
export type CompiledThesis = ThesisResult & { notes?: string[] };

/** Retrieval: keyword (BM25) matches over the catalog for the take text (long-tail names); the full catalog is in the system prompt. */
function keywordCandidates(catalog: Catalog, text: string, limit = 5): CatalogAsset[] {
  const index = createBm25(
    catalog.assets.map((item) => ({
      item,
      fields: [{ text: `${item.id} ${item.symbol}`, weight: 3 }, { text: item.name, weight: 2 }, { text: item.tags.join(" "), weight: 2 }],
    })),
  );
  return index.search(text, limit).map((h) => h.item);
}

function isSchemaError(error: unknown): error is Error {
  return error instanceof Error && error.name === "LlmSchemaError";
}

/**
 * Take text -> Thesis with >= 1 machine-checkable kill condition (6.2).
 * Returns { ok: true, thesis } | { ok: false, needsClarification } | { ok: false, rejected }.
 */
export async function compileThesis(input: CompileThesisInput, deps: ThesisDeps, options: CompileThesisOptions = {}): Promise<CompiledThesis> {
  const parsedInput = CompileThesisInputSchema.safeParse(input);
  if (!parsedInput.success) return { ok: false, rejected: { reason: `invalid input: ${parsedInput.error.issues.map((i) => i.message).join("; ")}` } };
  const request = parsedInput.data;
  if (deps.catalog.network !== request.network) return { ok: false, rejected: { reason: `catalog is for ${deps.catalog.network}, take is for ${request.network}` } };

  const parts = sanitizeInput(request);
  if (!parts.text) return { ok: false, rejected: { reason: "the take is empty after sanitizing" } };

  const clock = deps.clock ?? systemClock;
  const nowSec = Math.floor(clock.now() / 1000);
  const candidates = keywordCandidates(deps.catalog, parts.text);
  const schema = createDraftSchema(deps.catalog);

  let draft;
  try {
    draft = await deps.llm.generateObject({
      schema,
      schemaName: "Thesis",
      system: buildThesisSystemPrompt(deps.catalog),
      prompt: buildThesisPrompt(request, parts, nowSec, candidates),
      tier: "agent",
      // One retry with the validation error fed back, then reject.
      maxRetries: 1,
      activity: "Turning your hunch into a thesis",
      ...(deps.tools?.length ? { tools: deps.tools, maxSteps: 6 } : {}),
    });
  } catch (error) {
    if (isSchemaError(error)) {
      log.warn("thesis draft invalid after retry", { detail: error.message.slice(0, 300) });
      return { ok: false, rejected: { reason: `the model could not produce a valid thesis: ${error.message.slice(0, 300)}` } };
    }
    throw error;
  }

  if (options.fade) draft = fadeDraft(draft);

  const outcome = finalizeDraft(draft, {
    catalog: deps.catalog,
    profile: request.profile,
    riskDial: request.riskDial,
    nowSec,
    snapshot: request.snapshot,
    applyDefaults: options.defaults === true || options.fade === true || Boolean(parts.clarification),
  });
  switch (outcome.kind) {
    case "ok":
      return { ok: true, thesis: outcome.thesis, notes: outcome.notes };
    case "clarify":
      return { ok: false, needsClarification: { questions: outcome.questions }, notes: outcome.notes };
    case "reject":
      return { ok: false, rejected: { reason: outcome.reason }, notes: outcome.notes };
  }
}
