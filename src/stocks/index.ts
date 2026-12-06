// Tokenized stock legs via SODAX (N2, mainnet, eligibility-gated). Entry module: see docs/modules.md.
import type { Db } from "../db/client.js";
import type { Env } from "../config/env.js";
import { createPgEligibilityStore, isStocksEligible } from "./eligibility.js";
import type { StockGate } from "./gate.js";

export * from "./constants.js";
export { discoverSodaxStocks, lookupPythEquityFeed, renderStocksModule, type DiscoveredStock, type SodaxTokenLike } from "./discover.js";
export {
  StockEligibilityError,
  attestStocksEligibility,
  attestationText,
  createMemoryEligibilityStore,
  createPgEligibilityStore,
  isStocksEligible,
  revokeStocksEligibility,
  type AttestationSigner,
  type EligibilityStore,
  type LinkedWallet,
  type StockEligibilityRecord,
} from "./eligibility.js";
export { evaluateStockAccess, type StockGate, type StockVerdict } from "./gate.js";
export { applyStockMinimum, type MinimumAdjustment, type StockLegWeight } from "./minimum.js";
export { checkEquityEntitlement, createSodaxStockQuoter, stockFeedIds, withStockPrices, type Entitlement, type StockPriceDeps } from "./pricing.js";

/** The policy engine's stock gate over the Postgres attestation table: off unless STOCKS_ENABLED=1. */
export function stockGateFromEnv(env: Pick<Env, "STOCKS_ENABLED">, db: Db): StockGate {
  const store = createPgEligibilityStore(db);
  return { enabled: env.STOCKS_ENABLED, eligible: (userId) => isStocksEligible({ store, enabled: env.STOCKS_ENABLED }, userId) };
}
