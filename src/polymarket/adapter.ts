// Polymarket as a plan step (venue "polymarket", action "trade", async intent). The step carries the thesis event and the leg's budget;
// when the executor submits it (live runs only: a dry run records the step as simulated and never calls this), the adapter runs the whole
// module: price-blind forecast -> edge -> Kelly size -> policy -> limit order. It NEVER fails the plan: a leg without edge, an ineligible
// account or a policy deny is a settled step with zero amounts, because failing it would make the executor unwind the take's other legs.
// The outcome is recorded in poly_orders and the POLY_* envelopes, and returned in the intent detail.
import { sha256Hex } from "../lib/hash.js";
import type { IntentStatus, VenueAdapter } from "../shared/ports.js";
import { ExitRouteSchema, type BuildTxRequest } from "../shared/schemas.js";
import type { PolymarketService } from "./service.js";
import { POLYMARKET_STEP_ACTION, StepParams, zeroQuote } from "./step.js";

export { POLYMARKET_STEP_ACTION, zeroQuote } from "./step.js";

export function createPolymarketAdapter(options: { service: () => PolymarketService | undefined }): VenueAdapter {
  const outcomes = new Map<string, IntentStatus>();
  return {
    id: "polymarket",
    networks: ["mainnet"],
    actions: [POLYMARKET_STEP_ACTION],
    executionKind: "asyncIntent",
    async quote() {
      return zeroQuote();
    },
    async buildTx(): Promise<never> {
      throw new Error("Polymarket orders are CLOB messages signed by the Session Key, not Hedera transactions");
    },
    async exitRoute() {
      // Nothing is held on Hedera: positions are unwound by src/polymarket (exitTake), not through a vault route.
      return ExitRouteSchema.parse({ venue: "polymarket", assets: ["USDC"], maxSlippageBps: 0 });
    },
    intent: {
      async submit(request: BuildTxRequest) {
        const key = typeof request.params?.idempotencyKey === "string" ? request.params.idempotencyKey : undefined;
        const takeId = key?.split(":")[0];
        const intentId = `poly:${sha256Hex(key ?? JSON.stringify(request.params ?? {})).slice(0, 20)}`;
        if (outcomes.has(intentId)) return { intentId };
        const settled = (detail: string): void => void outcomes.set(intentId, { state: "settled", detail });
        const service = options.service();
        const params = StepParams.safeParse(request.params);
        if (!service || !takeId || !/^0x[0-9a-fA-F]{64}$/.test(takeId) || !params.success) {
          settled("no_trade: Polymarket is not configured for this step");
          return { intentId };
        }
        try {
          const result = await service.trade({ takeId, event: { question: params.data.question, side: params.data.side }, thesisText: params.data.thesisText, budgetUsd: params.data.budgetUsd, ...(key ? { key } : {}) });
          settled(`${result.status}: ${result.reason}${result.order ? ` (order ${result.order.id})` : ""}`.slice(0, 400));
        } catch (err) {
          settled(`no_trade: ${err instanceof Error ? err.message.slice(0, 200) : "error"}`);
        }
        return { intentId };
      },
      async status(intentId) {
        // Submit runs to completion before the executor polls, so an unknown id means the process restarted: the outcome is in poly_orders.
        return outcomes.get(intentId) ?? { state: "settled", detail: "result not retained after a restart; see poly_orders" };
      },
    },
  };
}
