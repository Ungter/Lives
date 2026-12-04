// STUB (lane A, M3): replaced by the basket planner.
import type { Clock, LlmClient, VenueAdapter } from "../../shared/ports.js";
import type { BasketPlan, Catalog, PlanBasketInput } from "../../shared/schemas.js";

export interface PlannerDeps {
  llm: LlmClient;
  catalog: Catalog;
  venues: readonly VenueAdapter[];
  clock?: Clock;
}

/** Thesis -> legs (with exit routes) and a DAG Plan of steps (6.3). Weights are normalized deterministically. */
export async function planBasket(input: PlanBasketInput, deps: PlannerDeps): Promise<BasketPlan> {
  throw new Error(`not implemented: lane A (planner) planBasket(${input.takeId}, ${Object.keys(deps).length} deps)`);
}
