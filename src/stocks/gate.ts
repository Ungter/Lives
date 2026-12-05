// The deterministic stock-access rule used by the policy engine (preTool, postNormalize, postCore). Pure apart from the eligibility lookup.
//   - Any reference to a tokenized stock needs STOCKS_ENABLED and an eligible user.
//   - Selling a stock the user already holds (a risk-reducing exit whose assetIn is that stock) is always allowed: eligibility changes must
//     never trap funds. Buying a stock is never exempt, even inside an exit.
//   - No gate configured means disabled (fail closed); a lookup that throws means not eligible.
export interface StockGate {
  /** STOCKS_ENABLED. */
  enabled: boolean;
  eligible(userId: string): boolean | Promise<boolean>;
}

export type StockRule = "stocks_disabled" | "stocks_not_eligible";

export interface StockVerdict {
  allowed: boolean;
  rule?: StockRule;
  message?: string;
  /** Catalog ids of the stocks the request touches (before the exit exemption). */
  stocks: string[];
}

export interface StockAccessRequest {
  /** Catalog ids of the stock assets the request references. */
  stocks: readonly string[];
  /** The stock being sold by a risk-reducing action (assetIn of an exit/trim), exempt from the gate. */
  sellingStock?: string;
  userId: string;
  gate: StockGate | undefined;
}

export async function evaluateStockAccess(req: StockAccessRequest): Promise<StockVerdict> {
  const stocks = [...new Set(req.stocks.map((s) => s.toUpperCase()))].sort();
  const selling = req.sellingStock?.toUpperCase();
  const gated = stocks.filter((s) => s !== selling);
  if (gated.length === 0) return { allowed: true, stocks };
  if (!req.gate?.enabled) {
    return { allowed: false, rule: "stocks_disabled", message: `tokenized stocks (${gated.join(", ")}) are disabled (STOCKS_ENABLED=0)`, stocks };
  }
  let eligible = false;
  try {
    eligible = (await req.gate.eligible(req.userId)) === true;
  } catch {
    eligible = false;
  }
  if (!eligible) {
    return { allowed: false, rule: "stocks_not_eligible", message: `${gated.join(", ")} need a signed jurisdiction attestation (stocksEligible) for this account`, stocks };
  }
  return { allowed: true, stocks };
}
