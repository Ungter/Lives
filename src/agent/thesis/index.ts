// STUB (lane A, M2): replaced by the thesis compiler.
import type { Clock, LlmClient } from "../../shared/ports.js";
import type { Catalog, CompileThesisInput, ThesisResult } from "../../shared/schemas.js";

export interface ThesisDeps {
  llm: LlmClient;
  /** Active network's allowlist; the LLM may only pick from it. */
  catalog: Catalog;
  clock?: Clock;
}

/**
 * Take text -> Thesis with >= 1 machine-checkable kill condition (6.2).
 * Returns { ok: true, thesis } | { ok: false, needsClarification } | { ok: false, rejected }.
 */
export async function compileThesis(input: CompileThesisInput, deps: ThesisDeps): Promise<ThesisResult> {
  throw new Error(`not implemented: lane A (thesis) compileThesis(${input.network}, ${Object.keys(deps).length} deps)`);
}
