// signs a text message with a Hedera wallet (HashPack and others) over WalletConnect, per HIP-820 (hedera_signMessage).
// written against @walletconnect/sign-client directly: @hashgraph/hedera-wallet-connect pulls in the full Hedera SDK,
// ethers and Reown AppKit (24 audit findings) for what is one JSON-RPC call here.
import type { SessionTypes } from "@walletconnect/types";
import type { Network } from "./api";

const PROJECT_ID = process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID ?? "";
// the full HIP-820 method list, as @hashgraph/hedera-wallet-connect asks for it; wallets are tested against this proposal
const METHODS = ["hedera_getNodeAddresses", "hedera_executeTransaction", "hedera_signMessage", "hedera_signAndExecuteQuery", "hedera_signAndExecuteTransaction", "hedera_signTransaction"];

/** False until NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID is set (a free Reown / WalletConnect project id). */
export const walletConfigured = () => PROJECT_ID !== "";

type SignClientT = Awaited<ReturnType<(typeof import("@walletconnect/sign-client"))["SignClient"]["init"]>>;
let clientP: Promise<SignClientT> | null = null;

function client(): Promise<SignClientT> {
  clientP ??= import("@walletconnect/sign-client").then(({ SignClient }) =>
    SignClient.init({
      projectId: PROJECT_ID,
      metadata: { name: "Hunch", description: "Trade what you believe, on Hedera.", url: location.origin, icons: [`${location.origin}/favicon.ico`] },
    }),
  );
  return clientP;
}

// browser extensions (HashPack) answer this window message; same protocol as @hashgraph/hedera-wallet-connect's extensionController
function findExtension(waitMs = 700): Promise<{ id: string; name?: string } | null> {
  return new Promise((resolve) => {
    const found: { id: string; name?: string }[] = [];
    const onMessage = (e: MessageEvent) => {
      if (e.source !== window || e.data?.type !== "hedera-extension-response" || !e.data.metadata?.id) return;
      found.push(e.data.metadata);
    };
    window.addEventListener("message", onMessage);
    window.postMessage({ type: "hedera-extension-query" }, "*");
    setTimeout(() => {
      window.removeEventListener("message", onMessage);
      resolve(found.find((x) => /hashpack/i.test(x.name ?? "")) ?? found[0] ?? null);
    }, waitMs);
  });
}

const accountOf = (session: SessionTypes.Struct, chain: string) =>
  session.namespaces.hedera?.accounts.find((a) => a.startsWith(`${chain}:`))?.split(":").pop();

async function sessionFor(chain: string): Promise<{ session: SessionTypes.Struct; extensionId?: string }> {
  const c = await client();
  const existing = c.session.getAll().find((s) => accountOf(s, chain) && s.expiry * 1000 > Date.now());
  if (existing) return { session: existing, extensionId: existing.sessionProperties?.extensionId };

  const { uri, approval } = await c.connect({ requiredNamespaces: { hedera: { chains: [chain], methods: METHODS, events: [] } } });
  if (!uri) throw new Error("Could not start a wallet connection.");
  const ext = await findExtension();
  if (ext) {
    window.postMessage({ type: `hedera-extension-connect-${ext.id}`, pairingString: uri }, "*");
    const session = await approval();
    await c.session.update(session.topic, { sessionProperties: { ...session.sessionProperties, extensionId: ext.id } });
    return { session, extensionId: ext.id };
  }
  // no extension: QR code for the HashPack app (or any WalletConnect wallet on Hedera)
  const { WalletConnectModal } = await import("@walletconnect/modal");
  const modal = new WalletConnectModal({ projectId: PROJECT_ID, chains: [chain] });
  await modal.openModal({ uri });
  let unsubscribe = () => {};
  // closing the QR code without scanning would otherwise leave approval() pending forever
  const closed = new Promise<never>((_, reject) => {
    unsubscribe = modal.subscribeModal((s) => !s.open && reject(new Error("Wallet connection cancelled.")));
  });
  try {
    return { session: await Promise.race([approval(), closed]) };
  } finally {
    unsubscribe();
    modal.closeModal();
  }
}

/** Connects a wallet (extension first, else a QR code) and signs `message`. The signature is the wallet's base64 SignatureMap. */
export async function signWithWallet(message: string, network: Network): Promise<{ accountId: string; signature: string }> {
  if (!walletConfigured()) throw new Error("Wallet sign-in is not set up yet (NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID).");
  const chain = `hedera:${network}`;
  const { session, extensionId } = await sessionFor(chain);
  const accountId = accountOf(session, chain);
  if (!accountId) throw new Error(`The wallet has no ${network} account.`);
  // brings the extension's approval popup forward
  if (extensionId) window.postMessage({ type: `hedera-extension-open-${extensionId}` }, "*");
  const c = await client();
  const res = await c.request<{ signatureMap: string }>({
    topic: session.topic,
    chainId: chain,
    request: { method: "hedera_signMessage", params: { signerAccountId: `${chain}:${accountId}`, message } },
  });
  if (!res?.signatureMap) throw new Error("The wallet returned no signature.");
  return { accountId, signature: res.signatureMap };
}
