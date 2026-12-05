// Quote-minimum handling for stock legs (N2). A SODAX stock swap below the solver's minimum is rejected, so after the deterministic weight
// normalizer the planner merges a sub-minimum stock leg into a sibling that expresses the same exposure (same factor and sign) when the
// sibling has headroom under maxLegWeight, and otherwise drops it (its weight stays cash). Pure and deterministic.
export interface StockLegWeight {
  id: string;
  weight: number;
  /** True for tokenized-stock legs; other legs are never touched. */
  stock: boolean;
  /** Legs merge only within a group (same exposure factor and sign). */
  group: string;
}

export interface MinimumAdjustment {
  weights: Record<string, number>;
  merged: Array<{ from: string; into: string; weight: number }>;
  dropped: Array<{ id: string; weight: number; reason: string }>;
}

const EPS = 1e-9;

export function applyStockMinimum(legs: readonly StockLegWeight[], options: { amountUsd: number; minUsd: number; maxLegWeight: number }): MinimumAdjustment {
  const weights: Record<string, number> = Object.fromEntries(legs.map((l) => [l.id, l.weight]));
  const merged: MinimumAdjustment["merged"] = [];
  const dropped: MinimumAdjustment["dropped"] = [];
  const usd = (id: string): number => (weights[id] ?? 0) * options.amountUsd;
  const stockIds = legs.filter((l) => l.stock).map((l) => l.id);
  const groupOf = new Map(legs.map((l) => [l.id, l.group]));

  for (let guard = 0; guard <= stockIds.length * 2; guard++) {
    const small = stockIds.filter((id) => (weights[id] ?? 0) > EPS && usd(id) + EPS < options.minUsd).sort((a, b) => (weights[a]! - weights[b]!) || a.localeCompare(b))[0];
    if (small === undefined) break;
    const w = weights[small]!;
    const target = stockIds
      .filter((id) => id !== small && groupOf.get(id) === groupOf.get(small) && (weights[id] ?? 0) > EPS && (weights[id] ?? 0) + w <= options.maxLegWeight + EPS)
      .sort((a, b) => (weights[b]! - weights[a]!) || a.localeCompare(b))[0];
    weights[small] = 0;
    if (target !== undefined) {
      weights[target] = weights[target]! + w;
      merged.push({ from: small, into: target, weight: w });
    } else {
      dropped.push({ id: small, weight: w, reason: `$${(w * options.amountUsd).toFixed(2)} is below the stock swap minimum of $${options.minUsd} and no sibling leg can absorb it` });
    }
  }
  return { weights, merged, dropped };
}
