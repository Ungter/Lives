// STUB (lane A, M2/M3): replaced by the catalog lane. Signatures are the contract in docs/modules.md.
import type { Catalog, CatalogAsset, Network } from "../shared/schemas.js";

/** The fixed asset/venue allowlist for a network (assets absent from the network's capability matrix are omitted). */
export function getCatalog(network: Network): Catalog {
  throw new Error(`not implemented: lane A (catalog) getCatalog(${network})`);
}

/** Keyword (BM25-style) lookup for long-tail assets; `limit` defaults to 8. */
export function searchCatalog(network: Network, query: string, limit = 8): CatalogAsset[] {
  throw new Error(`not implemented: lane A (catalog) searchCatalog(${network}, ${query}, ${limit})`);
}
