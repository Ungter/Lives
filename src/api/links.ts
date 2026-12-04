// HashScan links per network (PROPOSAL 6.16: the app links to HashScan instead of posting URLs).
import type { Network } from "../shared/schemas.js";

const BASE = "https://hashscan.io";

/** Accepts "0.0.123@1700000000.123456789" transaction IDs and 0x EVM transaction hashes. */
export function hashscanTxUrl(network: Network, txId: string): string | undefined {
  return /^(0x[0-9a-fA-F]{64}|\d+\.\d+\.\d+@\d+\.\d+|\d+\.\d+\.\d+-\d+-\d+)$/.test(txId) ? `${BASE}/${network}/transaction/${txId}` : undefined;
}

export function hashscanTopicUrl(network: Network, topicId: string): string | undefined {
  return /^\d+\.\d+\.\d+$/.test(topicId) ? `${BASE}/${network}/topic/${topicId}` : undefined;
}
