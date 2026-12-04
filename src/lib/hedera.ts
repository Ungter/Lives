// @hiero-ledger/sdk Client factory from the operator env. ECDSA keys parsed as in scripts/setup/create-hcs-topic.ts.
// Creating a client sends nothing; transactions are only sent by code that checks LIVE_TX=1.
import { AccountId, Client, Hbar, PrivateKey } from "@hiero-ledger/sdk";
import { operatorFor, requireOperator, type Env, type OperatorCredentials } from "../config/env.js";
import type { Network } from "../shared/schemas.js";

/** Parses a 64-hex ECDSA secp256k1 key (0x prefix optional). */
export function parseEcdsaKey(hex: string): PrivateKey {
  const raw = hex.trim().replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(raw)) throw new Error("expected a 64-character hex ECDSA private key");
  return PrivateKey.fromStringECDSA(raw);
}

export interface OperatorContext {
  client: Client;
  accountId: AccountId;
  privateKey: PrivateKey;
  network: Network;
}

function baseClient(network: Network): Client {
  const client = network === "mainnet" ? Client.forMainnet() : Client.forTestnet();
  client.setDefaultMaxTransactionFee(new Hbar(20));
  client.setDefaultMaxQueryPayment(new Hbar(2));
  return client;
}

/** Client with the network's operator set from credentials. Caller must `client.close()` when done. */
export function createHederaClientFromCredentials(network: Network, credentials: OperatorCredentials): OperatorContext {
  const privateKey = parseEcdsaKey(credentials.privateKeyHex);
  const accountId = AccountId.fromString(credentials.accountId);
  const client = baseClient(network);
  client.setOperator(accountId, privateKey);
  return { client, accountId, privateKey, network };
}

/** Client for `network` using HEDERA_<NETWORK>_OPERATOR_ID/KEY. Throws EnvError when unset. */
export function createHederaClient(env: Env, network: Network = env.NETWORK): OperatorContext {
  return createHederaClientFromCredentials(network, requireOperator(env, network));
}

/** Like createHederaClient but returns undefined when no operator is configured. */
export function tryCreateHederaClient(env: Env, network: Network = env.NETWORK): OperatorContext | undefined {
  const credentials = operatorFor(env, network);
  return credentials ? createHederaClientFromCredentials(network, credentials) : undefined;
}
