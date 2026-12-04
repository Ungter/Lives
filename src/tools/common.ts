import { hashJson } from "../lib/hash.js";
import { systemClock } from "../lib/clock.js";
import { usdValueOf } from "../executor/pricing.js";
import { TOOL_NAMES, toolAvailable } from "../router/index.js";
import type { VenueAdapter } from "../shared/ports.js";
import type { ExecutionReport, Network, StepResult, VenueId } from "../shared/schemas.js";
import type { ToolDeps } from "./types.js";

export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolInputError";
  }
}

/** First adapter (in `preferred` order, restricted to `requested` when given) that exists on the network and supports `action`. */
export function pickAdapter(deps: ToolDeps, preferred: readonly VenueId[], action: string, requested?: VenueId): VenueAdapter {
  if (requested && !preferred.includes(requested)) throw new ToolInputError(`venue ${requested} is not valid for this tool (use one of ${preferred.join(", ")})`);
  const candidates = requested ? [requested] : preferred;
  for (const id of candidates) {
    const adapter = deps.venues.find((v) => v.id === id && v.networks.includes(deps.network) && v.actions.includes(action));
    if (adapter) return adapter;
  }
  throw new ToolInputError(`no venue adapter for ${action} (${candidates.join(", ")}) on ${deps.network}`);
}

export function requireTakeId(deps: ToolDeps, given: string | undefined): string {
  const id = given ?? deps.getTakeId?.();
  if (!id) throw new ToolInputError("takeId is required");
  return id;
}

export async function usdOf(deps: ToolDeps, asset: string, amount: string): Promise<number | undefined> {
  return usdValueOf({ prices: deps.prices, catalog: deps.catalog, nowMs: () => (deps.clock ?? systemClock).now() }, asset, BigInt(amount));
}

/** Deterministic step ID: the same call (same parameters and requestId) maps to the same idempotency key, so a retried tool call never double-spends. */
export function stepIdFor(method: string, payload: Record<string, unknown>): string {
  return `tool:${method}:${hashJson(payload).slice("sha256:".length, "sha256:".length + 12)}`;
}

export interface ToolOutput {
  raw: Record<string, unknown>;
  humanMessage: string;
}

/** Result of an executor run in the HAK `{ raw, humanMessage }` envelope. */
export function outputFromReport(report: ExecutionReport, step: StepResult | undefined, label: string): ToolOutput {
  const done = step?.status === "settled" || step?.status === "simulated";
  if (done) {
    return {
      raw: {
        status: "SUCCESS",
        transactionId: step.txId,
        dryRun: report.dryRun,
        takeStatus: report.status,
        amounts: step.amounts ?? {},
        // the executor records spend itself once a step settles; the post-tool hook must not count it again
        spendRecorded: true,
      },
      humanMessage: report.dryRun
        ? `${label}: simulated only (dry run); nothing was sent.`
        : `${label}: settled${step.txId ? ` in ${step.txId}` : ""}.`,
    };
  }
  const needsApproval = step?.error?.startsWith("needs_approval") ?? report.status === "armed";
  return {
    raw: {
      status: "ERROR",
      error: step?.error ?? `execution ended as ${report.status}`,
      errorCode: needsApproval ? "NEEDS_APPROVAL" : (step?.status ?? report.status).toUpperCase(),
      takeStatus: report.status,
    },
    humanMessage: `${label} did not execute: ${step?.error ?? report.status}`,
  };
}

/** Tool names that exist for `network` (router table) and have a backing adapter. */
export function availableOnNetwork(name: string, network: Network): boolean {
  return toolAvailable(name, network);
}

export { TOOL_NAMES };
