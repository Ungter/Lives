// Asset <-> router address resolution shared by the V1 and V2 adapters. Native HBAR is represented by WHBAR inside router paths.
import { assetEvmAddress, getCatalog, requireAsset } from "../../catalog/index.js";
import type { CatalogAsset, EvmAddress, Network, VenueId } from "../../shared/schemas.js";
import { VenueError } from "../common.js";

export interface ResolvedToken {
  asset: CatalogAsset;
  /** Address used in router paths (WHBAR for native HBAR). */
  address: EvmAddress;
  /** True for native HBAR: msg.value in / unwrap out. */
  native: boolean;
}

export function resolveToken(venue: VenueId, network: Network, id: string, whbar: EvmAddress): ResolvedToken {
  const catalog = getCatalog(network);
  let asset: CatalogAsset;
  try {
    asset = requireAsset(catalog, id);
  } catch {
    throw new VenueError(venue, "unknown_asset", `asset ${id} is not in the ${network} catalog`);
  }
  if (!asset.venues.includes(venue)) throw new VenueError(venue, "unsupported_asset", `${id} is not tradable on ${venue} (${network})`);
  if (asset.kind === "native") return { asset, address: whbar, native: true };
  const address = assetEvmAddress(asset, network);
  if (!address) throw new VenueError(venue, "unknown_asset", `asset ${id} has no token address on ${network}`);
  return { asset, address, native: false };
}

/** Asset ID for a router-path address, preferring catalog keys (HBAR is shown for the WHBAR hop only when `nativeEnds` says so). */
export function assetIdForAddress(network: Network, address: EvmAddress): string {
  const lower = address.toLowerCase();
  for (const asset of getCatalog(network).assets) {
    const a = assetEvmAddress(asset, network);
    if (a && a.toLowerCase() === lower) return asset.id;
  }
  return address;
}
