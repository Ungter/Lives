// Creates the agent's HCS topic (submit key: the operator) and publishes its IDENTITY record.
// Usage: npm run setup:hcs            (testnet, or the network in NETWORK)
//        npm run setup:hcs -- --network mainnet
// Mainnet needs LIVE_TX=1 (set it in the command's environment only) and writes HCS_AGENT_TOPIC_ID_MAINNET; testnet uses HCS_AGENT_TOPIC_ID.
// Reads .env from the project root. Never prints keys.
import {
  AccountId,
  Client,
  Hbar,
  PrivateKey,
  TopicCreateTransaction,
  TopicMessageSubmitTransaction,
} from "@hiero-ledger/sdk";

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

try {
  process.loadEnvFile();
} catch {
  fail("No .env file found in the project root.");
}

const flag = process.argv.indexOf("--network");
const network = flag >= 0 ? process.argv[flag + 1] : process.env.NETWORK?.trim() || "testnet";
if (network !== "testnet" && network !== "mainnet") fail(`Unknown network "${network}". Use testnet or mainnet.`);
const N = network.toUpperCase();
// A topic exists on one network only, so mainnet has its own variable.
const topicVar = network === "mainnet" ? "HCS_AGENT_TOPIC_ID_MAINNET" : "HCS_AGENT_TOPIC_ID";
if (network === "mainnet" && !/^(1|true|yes)$/i.test(process.env.LIVE_TX?.trim() ?? "")) {
  fail("Creating the mainnet topic costs real HBAR: run it with LIVE_TX=1 in the command's environment.");
}

function need(name: string): string {
  const value = process.env[name]?.trim();
  if (!value || value === "0.0." || value === "0x") fail(`${name} is not set in .env.`);
  return value;
}

const operatorId = AccountId.fromString(need(`HEDERA_${N}_OPERATOR_ID`));
const rawKey = need(`HEDERA_${N}_OPERATOR_KEY`).replace(/^0x/i, "");
if (!/^[0-9a-f]{64}$/i.test(rawKey)) {
  fail(`HEDERA_${N}_OPERATOR_KEY must be a 64-character hex ECDSA private key (with or without 0x).`);
}
const operatorKey = PrivateKey.fromStringECDSA(rawKey);
const mirror = need(`HEDERA_${N}_MIRROR_URL`).replace(/\/$/, "");

const existing = process.env[topicVar]?.trim();
if (existing && existing !== "0.0.") {
  const res = await fetch(`${mirror}/api/v1/topics/${existing}`);
  if (res.ok) {
    console.log(`${topicVar}=${existing} already exists on ${network}. Nothing to do.`);
    process.exit(0);
  }
  fail(`${topicVar}=${existing} was not found on ${network} (mirror node: ${res.status}). Clear it in .env to create a new topic.`);
}

const accountRes = await fetch(`${mirror}/api/v1/accounts/${operatorId}`);
if (!accountRes.ok) fail(`Account ${operatorId} was not found on ${network} (mirror node: ${accountRes.status}).`);
const account = (await accountRes.json()) as { key?: { _type: string; key: string } | null; balance?: { balance: number } };
if (account.key) {
  if (account.key._type !== "ECDSA_SECP256K1") {
    fail(`Account ${operatorId} uses a ${account.key._type} key. The operator must be an ECDSA account.`);
  }
  if (account.key.key.toLowerCase() !== operatorKey.publicKey.toStringRaw().toLowerCase()) {
    fail(`HEDERA_${N}_OPERATOR_KEY does not belong to account ${operatorId} on ${network}.`);
  }
}
const tinybars = account.balance?.balance ?? 0;
if (tinybars < 1e8) fail(`Account ${operatorId} has ${tinybars / 1e8} HBAR on ${network}; fund it with at least 1 HBAR first.`);

const client = network === "mainnet" ? Client.forMainnet() : Client.forTestnet();
client.setOperator(operatorId, operatorKey);
// Topic create + one message cost cents; cap each transaction's fee anyway.
client.setDefaultMaxTransactionFee(new Hbar(2));

try {
  const createTx = await new TopicCreateTransaction()
    .setTopicMemo("Living Takes agent topic")
    .setSubmitKey(operatorKey.publicKey)
    .setAdminKey(operatorKey.publicKey)
    .execute(client);
  const { topicId } = await createTx.getReceipt(client);
  if (!topicId) fail("Topic creation returned no topic ID.");

  const identity = {
    v: 1,
    type: "IDENTITY",
    ts: new Date().toISOString(),
    body: {
      name: "Living Takes agent",
      purpose: "Turns market takes into self-enforcing positions on Hedera and logs every decision here.",
      operator: operatorId.toString(),
      operatorEvm: `0x${operatorKey.publicKey.toEvmAddress()}`,
      network,
    },
  };
  const msgTx = await new TopicMessageSubmitTransaction()
    .setTopicId(topicId)
    .setMessage(JSON.stringify(identity))
    .execute(client);
  const msgReceipt = await msgTx.getReceipt(client);

  console.log(`Created topic ${topicId} on ${network}; IDENTITY published as message #${msgReceipt.topicSequenceNumber}.`);
  console.log(`https://hashscan.io/${network}/topic/${topicId}`);
  console.log("");
  console.log("Add this line to .env:");
  console.log(`${topicVar}=${topicId}`);
} catch (err) {
  fail(`Hedera transaction failed: ${err instanceof Error ? err.message : String(err)}`);
} finally {
  client.close();
}
