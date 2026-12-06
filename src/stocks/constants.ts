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
 * Why each blocked jurisdiction (ISO 3166-1 alpha-2) is refused. The stocks SODAX lists on Hedera are Robinhood Stock Tokens issued by
 * Robinhood Assets (Jersey) Ltd; Robinhood does not offer them to US persons and restricts them in Canada, the United Kingdom and Switzerland
 * (Robinhood stock-token terms / EU launch notes, 2025). The comprehensively sanctioned countries are blocked too. Conservative default:
 * needs legal review before mainnet use. A blocked attestation is still stored, as `eligible: false`.
 */
export const STOCK_JURISDICTION_BLOCK_REASONS: Readonly<Record<string, string>> = {
  US: "Robinhood Stock Tokens are not offered to US persons",
  CA: "Robinhood restricts its stock tokens in Canada",
  GB: "Robinhood restricts its stock tokens in the United Kingdom",
  CH: "Robinhood restricts its stock tokens in Switzerland",
  CU: "Sanctioned jurisdiction",
  IR: "Sanctioned jurisdiction",
  KP: "Sanctioned jurisdiction",
  SY: "Sanctioned jurisdiction",
  RU: "Sanctioned jurisdiction",
  BY: "Sanctioned jurisdiction",
};

/** Jurisdictions from which a stock attestation never makes the user eligible (the keys of STOCK_JURISDICTION_BLOCK_REASONS). */
export const BLOCKED_STOCK_JURISDICTIONS: readonly string[] = ["US", "CA", "GB", "CH", "CU", "IR", "KP", "SY", "RU", "BY"];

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
