// Plan DAG ordering and HIP-551 batch grouping.
import type { PlanStep } from "../shared/schemas.js";

export class PlanGraphError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlanGraphError";
  }
}

/** Topological order (Kahn), stable in plan order. Throws on duplicate IDs, unknown dependencies and cycles. */
export function orderSteps(steps: readonly PlanStep[]): PlanStep[] {
  const byId = new Map<string, PlanStep>();
  for (const s of steps) {
    if (byId.has(s.id)) throw new PlanGraphError(`duplicate step id ${s.id}`);
    byId.set(s.id, s);
  }
  const keys = new Set<string>();
  for (const s of steps) {
    if (keys.has(s.idempotencyKey)) throw new PlanGraphError(`duplicate idempotency key ${s.idempotencyKey}`);
    keys.add(s.idempotencyKey);
    for (const dep of s.dependsOn) {
      if (!byId.has(dep)) throw new PlanGraphError(`step ${s.id} depends on unknown step ${dep}`);
      if (dep === s.id) throw new PlanGraphError(`step ${s.id} depends on itself`);
    }
  }
  const done = new Set<string>();
  const out: PlanStep[] = [];
  while (out.length < steps.length) {
    const next = steps.find((s) => !done.has(s.id) && s.dependsOn.every((d) => done.has(d)));
    if (!next) throw new PlanGraphError("plan has a dependency cycle");
    done.add(next.id);
    out.push(next);
  }
  return out;
}

/**
 * Splits an ordered plan into execution groups. Consecutive native steps that do not depend on each other form one group
 * (an atomic HIP-551 batch when the sender supports it); every other step is its own group.
 */
export function groupSteps(ordered: readonly PlanStep[], batching: boolean): PlanStep[][] {
  const groups: PlanStep[][] = [];
  let current: PlanStep[] = [];
  const flush = () => {
    if (current.length > 0) groups.push(current);
    current = [];
  };
  for (const step of ordered) {
    if (batching && step.kind === "native" && step.venue === "hedera_core") {
      const inGroup = new Set(current.map((s) => s.id));
      if (step.dependsOn.some((d) => inGroup.has(d))) flush();
      current.push(step);
    } else {
      flush();
      groups.push([step]);
    }
  }
  flush();
  return groups;
}
