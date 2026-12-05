// The vault template codehash for the registration file: keccak256 of the TakeVault runtime bytecode (lane V's contract), read from the
// Foundry artifact when `npm run contracts:build` produced one. Undefined when there is no artifact: the registration file then omits it.
import { readFileSync } from "node:fs";
import { keccak256, type Hex } from "viem";

const ARTIFACT = new URL("../../contracts/out/TakeVault.sol/TakeVault.json", import.meta.url);

export function vaultTemplateCodehash(artifactUrl: URL = ARTIFACT): string | undefined {
  try {
    const artifact = JSON.parse(readFileSync(artifactUrl, "utf8")) as { deployedBytecode?: { object?: string } };
    const code = artifact.deployedBytecode?.object;
    if (!code || !/^0x[0-9a-fA-F]+$/.test(code) || code.length <= 2) return undefined;
    return keccak256(code as Hex);
  } catch {
    return undefined;
  }
}
