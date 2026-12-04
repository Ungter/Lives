// Route path encodings.
//  - V1: address[] (passed as a plain array to the router); for committed exit routes we use the packed concatenation of the addresses.
//  - V2: Uniswap-V3-style packed path: token (20 bytes) | fee (3 bytes) | token | fee | token ... (docs.saucerswap.finance V2 swap-quote).
import { concatHex, getAddress, hexToBigInt, numberToHex, size, slice, type Hex as ViemHex } from "viem";
import type { EvmAddress, Hex } from "../../shared/schemas.js";

const asHex = (value: string): ViemHex => value as ViemHex;

export function encodeV1PackedPath(tokens: readonly EvmAddress[]): Hex {
  if (tokens.length < 2) throw new RangeError("a V1 path needs at least two tokens");
  return concatHex(tokens.map((t) => asHex(t.toLowerCase())));
}

export function encodeV2Path(tokens: readonly EvmAddress[], fees: readonly number[]): Hex {
  if (tokens.length < 2) throw new RangeError("a V2 path needs at least two tokens");
  if (fees.length !== tokens.length - 1) throw new RangeError(`a V2 path of ${tokens.length} tokens needs ${tokens.length - 1} fees, got ${fees.length}`);
  const parts: ViemHex[] = [];
  for (let i = 0; i < tokens.length; i++) {
    parts.push(asHex(tokens[i]!.toLowerCase()));
    if (i < fees.length) {
      const fee = fees[i]!;
      if (!Number.isInteger(fee) || fee <= 0 || fee >= 2 ** 24) throw new RangeError(`invalid V2 fee ${fee}`);
      parts.push(numberToHex(fee, { size: 3 }));
    }
  }
  return concatHex(parts);
}

export function decodeV2Path(path: Hex): { tokens: EvmAddress[]; fees: number[] } {
  const hex = asHex(path);
  const bytes = size(hex);
  if (bytes < 43 || (bytes - 20) % 23 !== 0) throw new RangeError(`malformed V2 path (${bytes} bytes)`);
  const tokens: EvmAddress[] = [];
  const fees: number[] = [];
  for (let offset = 0; offset < bytes; offset += 23) {
    tokens.push(getAddress(slice(hex, offset, offset + 20)));
    if (offset + 20 < bytes) fees.push(Number(hexToBigInt(slice(hex, offset + 20, offset + 23))));
  }
  return { tokens, fees };
}

export function decodeV1PackedPath(path: Hex): EvmAddress[] {
  const hex = asHex(path);
  const bytes = size(hex);
  if (bytes < 40 || bytes % 20 !== 0) throw new RangeError(`malformed V1 packed path (${bytes} bytes)`);
  const out: EvmAddress[] = [];
  for (let offset = 0; offset < bytes; offset += 20) out.push(getAddress(slice(hex, offset, offset + 20)));
  return out;
}
