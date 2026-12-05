// Payer side of x402 on Hedera: builds and signs the `exact` payment transaction with the operator key and hands it back as base64.
// The transaction is NEVER submitted from here: the facilitator adds its fee-payer signature and broadcasts it (and a transaction that
// is never retried with the PAYMENT-SIGNATURE header is never broadcast by anyone). Building a client and freezing sends nothing.
import { PrivateKey, createClientHederaSigner, type ClientHederaSigner } from "@x402/hedera";
import { operatorFor, type Env } from "../config/env.js";
import type { Network } from "../shared/schemas.js";

export const caip2For = (network: Network): `hedera:${Network}` => `hedera:${network}`;

/** Signer over the operator account of `network`, or undefined when the operator is not configured. */
export function createOperatorX402Signer(env: Env, network: Network = env.NETWORK): ClientHederaSigner | undefined {
  const operator = operatorFor(env, network);
  if (!operator) return undefined;
  const raw = operator.privateKeyHex.trim();
  if (!/^[0-9a-fA-F]{64}$/.test(raw)) throw new Error("the operator key must be a 64-character hex ECDSA private key");
  return createClientHederaSigner(operator.accountId, PrivateKey.fromStringECDSA(raw), { network: caip2For(network) });
}
