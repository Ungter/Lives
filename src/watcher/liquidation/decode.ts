// Decoding of Bonzo LendingPool Deposit / Borrow logs (Aave v2 events) delivered by the mirror node.
import { decodeEventLog, getAddress, toEventSelector, type Address, type Hex } from "viem";
import { lendingPoolAbi } from "../../flash/abis.js";
import type { MirrorContractLog } from "../../lib/mirror.js";

export const DEPOSIT_TOPIC = toEventSelector("Deposit(address,address,address,uint256,uint16)");
export const BORROW_TOPIC = toEventSelector("Borrow(address,address,address,uint256,uint256,uint256,uint16)");

export interface PositionEvent {
  kind: "deposit" | "borrow";
  reserve: Address;
  /** Who initiated the call (a vault, router or the user). */
  caller: Address;
  /** The account whose position changes: the one to watch. */
  borrower: Address;
  amount: bigint;
  /** Mirror consensus timestamp "seconds.nanos". */
  timestamp: string;
  transactionHash: string;
}

const isHex = (value: string): value is Hex => /^0x[0-9a-fA-F]*$/.test(value);

/** Decodes one mirror log; undefined for any other event or a malformed log (never throws). */
export function decodeBonzoLog(log: MirrorContractLog): PositionEvent | undefined {
  const topic0 = log.topics[0]?.toLowerCase();
  if (topic0 !== DEPOSIT_TOPIC.toLowerCase() && topic0 !== BORROW_TOPIC.toLowerCase()) return undefined;
  if (!log.topics.every(isHex) || !isHex(log.data)) return undefined;
  try {
    const decoded = decodeEventLog({ abi: lendingPoolAbi, topics: log.topics as [Hex, ...Hex[]], data: log.data });
    if (decoded.eventName === "Deposit") {
      return {
        kind: "deposit",
        reserve: getAddress(decoded.args.reserve),
        caller: getAddress(decoded.args.user),
        borrower: getAddress(decoded.args.onBehalfOf),
        amount: decoded.args.amount,
        timestamp: log.timestamp,
        transactionHash: log.transaction_hash,
      };
    }
    if (decoded.eventName === "Borrow") {
      return {
        kind: "borrow",
        reserve: getAddress(decoded.args.reserve),
        caller: getAddress(decoded.args.user),
        borrower: getAddress(decoded.args.onBehalfOf),
        amount: decoded.args.amount,
        timestamp: log.timestamp,
        transactionHash: log.transaction_hash,
      };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** Larger of two mirror timestamps ("seconds.nanos", compared numerically). */
export function laterTimestamp(a: string | undefined, b: string): string {
  if (!a) return b;
  const [as = "0", an = "0"] = a.split(".");
  const [bs = "0", bn = "0"] = b.split(".");
  const cmp = BigInt(as) === BigInt(bs) ? BigInt(an.padEnd(9, "0")) - BigInt(bn.padEnd(9, "0")) : BigInt(as) - BigInt(bs);
  return cmp >= 0n ? a : b;
}
