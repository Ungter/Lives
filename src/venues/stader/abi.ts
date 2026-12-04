// Stader HBARX contracts and ABI (hedera-dev/hak-stader-plugin v1.0.1 defaults, verified read-only on 2026-12-04).
import { parseAbi } from "viem";
import type { HederaId } from "../../shared/schemas.js";

export const STADER_MAINNET = {
  /** stake() payable, unStake(uint256 hbarx) [needs an HTS allowance of HBARX], isStakePaused(), isUnstakePaused(). */
  stakingContractId: "0.0.1027588" as HederaId,
  /** withdraw(uint256 index) after the ~1 day unbonding period. */
  undelegationContractId: "0.0.1027587" as HederaId,
  hbarxTokenId: "0.0.834116" as HederaId,
  /** Account whose HBAR balance backs HBARX: rate = treasury / HBARX supply. */
  treasuryAccountId: "0.0.1412503" as HederaId,
} as const;

export const staderAbi = parseAbi([
  "function stake() payable",
  "function unStake(uint256 amount)",
  "function isStakePaused() view returns (bool)",
  "function isUnstakePaused() view returns (bool)",
  "function withdraw(uint256 index)",
]);
