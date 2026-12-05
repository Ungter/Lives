// Dependency-free constants of the tokenized-stock feature (imported by the catalog, the planner and the policy engine).

/**
 * minRiskDial of every tokenized stock: 1. Equities gap overnight and over weekends while the token trades 24/7 against a solver, so they are
 * not offered at dial 0 (spot crypto only). No borrowing or leverage exists for them (the SODAX money market lists USDC and HBAR only), so
 * stocks are spot-only legs at any dial.
 */
export const STOCK_MIN_RISK_DIAL = 1;

/**
 * Planning floor for a SODAX stock-swap leg, USD. The SDK (@sodax/sdk 2.3) exposes no minimum-notional field and the solver is the
 * authority, so this is a conservative documented floor (matches venueMinimumUsd("sodax", "stock")). [verify against solver rejections]
 */
export const STOCK_QUOTE_MIN_USD = 5;

/** What to do with a stock leg's funds when the leg fails after earlier steps settled. */
export type StockFailureMode = "reroute" | "cash";
export const DEFAULT_STOCK_FAILURE_MODE: StockFailureMode = "reroute";

/**
 * Jurisdictions (ISO 3166-1 alpha-2) from which a stock attestation is refused outright. Tokenized equities are securities in many places;
 * this list is a conservative default (US persons are excluded from most tokenized-stock offerings) and needs legal review before mainnet use.
 */
export const BLOCKED_STOCK_JURISDICTIONS: readonly string[] = ["US", "CU", "IR", "KP", "SY", "RU", "BY"];

/** Curated search tags for well-known tickers; every stock also gets the generic equity tags. */
export const STOCK_TAGS: Readonly<Record<string, string[]>> = {
  NVDA: ["us-tech", "ai", "semiconductors"],
  AAPL: ["us-tech", "consumer-tech"],
  TSLA: ["us-tech", "ev", "autos"],
  MSFT: ["us-tech", "software", "ai"],
  SPY: ["index-etf", "us-large-cap", "broad-market"],
  QQQ: ["index-etf", "us-tech", "nasdaq"],
  GLD: ["commodities", "gold", "safe-haven", "index-etf"],
  SLV: ["commodities", "silver", "index-etf"],
  USO: ["commodities", "oil", "energy", "index-etf"],
  SGOV: ["treasuries", "cash-like", "index-etf"],
  COIN: ["crypto-equities", "exchanges"],
  MSTR: ["crypto-equities", "bitcoin-treasury"],
  CRCL: ["crypto-equities", "stablecoins"],
};
