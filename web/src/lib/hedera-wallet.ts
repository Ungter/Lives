// Browser-wallet signing for the profile's "Trade from X" wallet step. Finds a Hedera wallet extension (HashPack, Kabila, Blade…)
// and asks it over WalletConnect to sign the bind challenge: hedera_signMessage returns a base64 SignatureMap, which the API checks
// against the account key on the mirror node. Same protocol as @hashgraph/hedera-wallet-connect (extension discovery by
// window.postMessage, the `hedera` namespace, HIP-820 methods) without its SDK and Reown peers.
// Needs a WalletConnect project id (free at cloud.reown.com): WALLETCONNECT_PROJECT_ID in the repo's .env (see next.config.mjs).

export const WALLETCONNECT_PROJECT_ID = process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID ?? "";

export interface WalletExtension {
  id: string;
  name?: string;
  icon?: string;
  url?: string;
}

export class WalletError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WalletError";
  }
}

const EV = {
  query: "hedera-extension-query",
  response: "hedera-extension-response",
  connect: "hedera-extension-connect-",
  open: "hedera-extension-open-",
} as const;

const METHODS = [
  "hedera_getNodeAddresses",
  "hedera_executeTransaction",
  "hedera_signMessage",
  "hedera_signAndExecuteQuery",
  "hedera_signAndExecuteTransaction",
  "hedera_signTransaction",
];
const EVENTS = ["chainChanged", "accountsChanged"];

function asExtension(data: unknown): WalletExtension | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { type, metadata } = data as { type?: unknown; metadata?: unknown };
  if (type !== EV.response || typeof metadata !== "object" || metadata === null) return undefined;
  const m = metadata as Record<string, unknown>;
  if (typeof m.id !== "string" || m.id.length === 0) return undefined;
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  return { id: m.id, name: str(m.name), icon: str(m.icon), url: str(m.url) };
}

/** Calls back with every Hedera wallet extension that answers the discovery message; returns an unsubscribe function. */
export function watchWalletExtensions(onChange: (found: WalletExtension[]) => void): () => void {
  const found = new Map<string, WalletExtension>();
  const onMessage = (e: MessageEvent) => {
    const ext = asExtension(e.data);
    if (!ext || found.has(ext.id)) return;
    found.set(ext.id, ext);
    onChange([...found.values()]);
  };
  window.addEventListener("message", onMessage);
  const query = () => window.postMessage({ type: EV.query }, "*");
  // extensions inject their content script around page load: ask now and once more a moment later
  const timers = [setTimeout(query, 200), setTimeout(query, 1500)];
  return () => {
    timers.forEach(clearTimeout);
    window.removeEventListener("message", onMessage);
  };
}

/** HashPack first, then any other answering wallet. */
export function preferredExtension(found: readonly WalletExtension[]): WalletExtension | undefined {
  return found.find((e) => /hashpack/i.test(e.name ?? e.id)) ?? found[0];
}

type SignClientModule = typeof import("@walletconnect/sign-client");
type Client = Awaited<ReturnType<SignClientModule["SignClient"]["init"]>>;
type Session = ReturnType<Client["session"]["getAll"]>[number];

let clientPromise: Promise<Client> | null = null;

function signClient(): Promise<Client> {
  if (!WALLETCONNECT_PROJECT_ID) throw new WalletError("Wallet signing is not set up: add WALLETCONNECT_PROJECT_ID to .env (free at cloud.reown.com) and restart the web app.");
  clientPromise ??= import("@walletconnect/sign-client")
    // the named export: `default` is the class in ESM builds but the whole module under CommonJS interop
    .then(({ SignClient }) =>
      SignClient.init({
        projectId: WALLETCONNECT_PROJECT_ID,
        metadata: {
          name: "Hunch",
          description: "Hunch on Hedera: link your wallet to trade from X",
          url: window.location.origin,
          icons: [`${window.location.origin}/favicon.ico`],
        },
      }),
    )
    .catch((err: unknown) => {
      clientPromise = null;
      throw err;
    });
  return clientPromise;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new WalletError(message)), ms);
    }),
  ]);
}

const accountOn = (session: Session, chain: string): string | undefined => session.namespaces.hedera?.accounts.find((a) => a.startsWith(`${chain}:`));

/** WalletConnect errors are plain objects ({ code, message }); keep their message. */
function walletMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err !== null && typeof (err as { message?: unknown }).message === "string") return (err as { message: string }).message;
  return String(err);
}

export type WalletStage = "connecting" | "signing";

/**
 * Connects to the extension (one approval in the wallet) and has it sign `message` with the chosen account.
 * The WalletConnect session is closed afterwards, so the next link starts with a fresh account choice.
 */
export async function signWithWallet(input: {
  network: "testnet" | "mainnet";
  message: string;
  extension: WalletExtension;
  onStage?: (stage: WalletStage) => void;
}): Promise<{ accountId: string; signatureMap: string }> {
  const client = await signClient();
  const chain = `hedera:${input.network}`;
  const now = Date.now() / 1000;
  let session = client.session.getAll().find((s) => s.expiry > now && accountOn(s, chain));
  if (!session) {
    input.onStage?.("connecting");
    const { uri, approval } = await client.connect({ requiredNamespaces: { hedera: { chains: [chain], methods: METHODS, events: EVENTS } } });
    if (!uri) throw new WalletError("WalletConnect gave no pairing link; try again.");
    window.postMessage({ type: EV.connect + input.extension.id, pairingString: uri }, "*");
    try {
      session = await withTimeout(approval(), 5 * 60_000, "The wallet did not answer. Open it, unlock it and try again.");
    } catch (err) {
      throw new WalletError(walletMessage(err));
    }
  }
  const account = accountOn(session, chain);
  if (!account) throw new WalletError(`The wallet shared no ${input.network} account. Switch it to ${input.network} and try again.`);
  input.onStage?.("signing");
  window.postMessage({ type: EV.open + input.extension.id }, "*");
  try {
    const result = await client.request<{ signatureMap?: string }>({
      topic: session.topic,
      chainId: chain,
      request: { method: "hedera_signMessage", params: { signerAccountId: account, message: input.message } },
    });
    if (!result?.signatureMap) throw new WalletError("The wallet returned no signature.");
    return { accountId: account.split(":").pop() ?? "", signatureMap: result.signatureMap };
  } catch (err) {
    throw err instanceof WalletError ? err : new WalletError(walletMessage(err));
  } finally {
    void client.disconnect({ topic: session.topic, reason: { code: 6000, message: "User disconnected." } }).catch(() => undefined);
  }
}
