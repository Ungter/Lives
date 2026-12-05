// Deterministic choice of the mechanism that watches a conditional take's entry price.
// A native SODAX limit order (swap intent, deadline = 0) is used only when every one of these holds:
//   mainnet, a plain price entry "buy when <ASSET>/USD < level", the asset is tradable on SODAX and is not the funding asset itself.
// Everything else (testnet, ">" breakouts, non-USD pairs, non-SODAX assets) is watched by the price trigger loop.
import type { Catalog, Network } from "../shared/schemas.js";
import { baseOfPair, quoteOfPair, type Mechanism, type TriggerSpec } from "./spec.js";

export type SelectionReason =
  | "sodax_limit_order"
  | "not_mainnet"
  | "not_usd_pair"
  | "not_buy_below"
  | "unknown_asset"
  | "not_sodax_asset"
  | "funding_asset"
  | "funding_not_sodax";

export interface Selection {
  mechanism: Mechanism;
  reason: SelectionReason;
}

export interface SelectInput {
  network: Network;
  spec: Pick<TriggerSpec, "pair" | "op">;
  catalog: Catalog;
  /** Asset the take is funded with (mainnet default USDC). */
  fundingAsset?: string;
}

export function selectMechanism(input: SelectInput): Selection {
  const watcher = (reason: SelectionReason): Selection => ({ mechanism: "watcher", reason });
  const { network, spec, catalog } = input;
  const funding = input.fundingAsset ?? "USDC";
  if (network !== "mainnet" || catalog.network !== "mainnet") return watcher("not_mainnet");
  if (quoteOfPair(spec.pair) !== "USD") return watcher("not_usd_pair");
  // A limit order fills at the limit price or better, so it can only express "buy below".
  if (spec.op !== "<") return watcher("not_buy_below");
  const base = baseOfPair(spec.pair);
  const asset = catalog.assets.find((a) => a.id === base);
  if (!asset) return watcher("unknown_asset");
  if (!asset.venues.includes("sodax")) return watcher("not_sodax_asset");
  if (asset.id === funding || asset.kind === "stable") return watcher("funding_asset");
  const fundingAsset = catalog.assets.find((a) => a.id === funding);
  if (!fundingAsset || !fundingAsset.venues.includes("sodax")) return watcher("funding_not_sodax");
  return { mechanism: "sodax_limit", reason: "sodax_limit_order" };
}
