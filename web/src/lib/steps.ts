// Agent step logs: a step is re-sent when it changes (running → done/error), so lists are upserted by id and kept in run order.
import type { AgentStep } from "./api";

export function sortSteps(steps: AgentStep[]): AgentStep[] {
  return steps.sort((a, b) => (a.runId === b.runId ? a.seq - b.seq : Date.parse(a.ts) - Date.parse(b.ts) || a.seq - b.seq));
}

export function upsertStep(steps: readonly AgentStep[], step: AgentStep): AgentStep[] {
  const i = steps.findIndex((s) => s.id === step.id);
  if (i >= 0) {
    const next = steps.slice();
    next[i] = { ...steps[i], ...step };
    return next;
  }
  return sortSteps([...steps, step]);
}

export function mergeSteps(steps: readonly AgentStep[], more: readonly AgentStep[]): AgentStep[] {
  return more.reduce<AgentStep[]>((acc, s) => upsertStep(acc, s), steps.slice());
}
