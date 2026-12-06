// Shared types of the additional bridge adapters (N10): LayerZero V2 OFT, Chainlink CCIP and Axelar ITS.
// Units: token amounts are base units; native fees are TINYBARS (8 dp, what a contract sees as msg.value on Hedera), never weibars.
import type { VenueAdapter } from "../../shared/ports.js";
import type { Address as EvmAddress, Hex } from "viem";
import type { BuildTxRequest, Network, TxRequest } from "../../shared/schemas.js";

export type BridgeProtocol = "layerzero" | "ccip" | "axelar";
export const BRIDGE_PROTOCOLS: readonly BridgeProtocol[] = ["layerzero", "ccip", "axelar"];

/** A chain a bridge can reach, with the identifier each protocol uses for it. */
export interface BridgeChain {
  /** Stable key used in params and policy (`ethereum`, `base`, ...). The same key names the matching testnet (Sepolia, ...) on testnet. */
  key: string;
  name: string;
  evmChainId: number;
  /** LayerZero V2 endpoint id. */
  lzEid?: number;
  /** CCIP chain selector (decimal string). */
  ccipSelector?: string;
  /** Axelar chain name as ITS spells it (case matters). */
  axelarName?: string;
  /** Public JSON-RPC used only for read-only remote quotes (bridge-in). Overridable through `BridgeOptions.remoteRead`. */
  rpcUrl?: string;
}

export interface BridgeToken {
  /** Catalog asset id (or bridge-catalog id for tokens outside the planner catalog). */
  symbol: string;
  protocol: BridgeProtocol;
  network: Network;
  decimals: number;
  /** The token on Hedera as an EVM address (HTS long-zero facade or an ERC-20 contract). */
  address: EvmAddress;
  hederaTokenId?: string;
  /** LayerZero: the OFT contract on Hedera that `send`s this token, and its shared decimals. */
  oft?: EvmAddress;
  sharedDecimals?: number;
  /** Axelar: the ITS token id and the token manager that pulls the tokens (the ERC-20 spender). */
  itsTokenId?: Hex;
  tokenManager?: EvmAddress;
  /** Destination chain keys the lane exists for. */
  remotes: readonly string[];
  /** The token is not in the planner catalog; the policy catalog is extended with it (`bridgeCatalogAssets`). */
  bridgeOnly?: boolean;
  /** Price alias used for USD valuation (a stable pegged to USD). */
  priceAs?: string;
  name?: string;
}

export type BridgeFeeToken = "HBAR" | "WHBAR" | "LINK";

export interface BridgeFee {
  token: BridgeFeeToken;
  /** Fee in base units of `token` (tinybar for HBAR and WHBAR). */
  amount: string;
  /** Native value to attach to the transaction, tinybar ("0" when the fee is paid in an ERC-20). */
  nativeValue: string;
  /** Where the number came from: the protocol contract (eth_call) or the protocol's public API. */
  source: "contract" | "api";
}

export interface BridgeFeeRequest {
  network: Network;
  direction: "out" | "in";
  /** Registry symbol (catalog id) of the token. */
  asset: string;
  amount: bigint;
  /** Destination chain key (out). */
  dstChain?: string;
  /** Source chain key (in). */
  srcChain?: string;
  feeToken?: BridgeFeeToken;
}

export interface BridgeFeeQuote {
  protocol: BridgeProtocol;
  direction: "out" | "in";
  network: Network;
  token: BridgeToken;
  /** Chain keys; Hedera is `hedera`. */
  srcChain: string;
  dstChain: string;
  amountIn: bigint;
  amountOut: bigint;
  fee: BridgeFee;
  /** Heuristic delivery time (seconds); the live status is authoritative. */
  estimatedSeconds: number;
  /** ERC-20 spender that must hold an allowance for the send (OFT, CCIP router, ITS token manager). */
  spender?: EvmAddress;
  /** Protocol-specific values the transaction builder needs again. */
  details: Record<string, string | number | boolean>;
}

/** A bridge message to look up: the source transaction hash or the protocol message id (CCIP messageId, LayerZero guid, Axelar message id). */
export interface BridgeRef {
  txHash?: string;
  messageId?: string;
}

export type BridgeState = "pending" | "delivered" | "failed";

export interface BridgeStatus {
  protocol: BridgeProtocol;
  state: BridgeState;
  /** The protocol's own status word, verbatim. */
  stage: string;
  srcTxHash?: string;
  dstTxHash?: string;
  messageId?: string;
  detail?: string;
  /** Public explorer link for humans. */
  url?: string;
}

/** A transaction on a non-Hedera chain (bridge-in). Built and described here, never signed or sent by this module. */
export interface RemoteTx {
  chain: string;
  evmChainId: number;
  to: EvmAddress;
  data: Hex;
  /** Native value in WEI (the remote chain's 18-dp unit). */
  value: string;
  description: string;
  /** Allowance the remote wallet must grant first: [token, spender, amount]. */
  approve?: { token: EvmAddress; spender: EvmAddress; amount: string };
}

export type RemoteSigner = (tx: RemoteTx) => Promise<{ txHash: string }>;
export type RemoteReader = (chain: BridgeChain, to: EvmAddress, data: Hex) => Promise<Hex>;

export interface BridgeOptions {
  /** Replaces the JSON-RPC read on the SOURCE chain of a bridge-in (LayerZero fee on the remote OFT). */
  remoteRead?: RemoteReader;
  /** Signs and sends a bridge-in transaction with the user's wallet on the remote chain. Absent: bridge-in stops at the built transaction. */
  remoteSigner?: RemoteSigner;
  /** The remote signer's address: the default bridge-in `sender` (refund address on the source chain) when the request names none. */
  remoteSender?: EvmAddress;
  /** Public-API overrides (tests). */
  fetchImpl?: typeof fetch;
}

export interface BridgeAdapter extends VenueAdapter {
  readonly protocol: BridgeProtocol;
  tokens(network: Network): readonly BridgeToken[];
  quoteFee(request: BridgeFeeRequest): Promise<BridgeFeeQuote>;
  /** `approve(spender, amount)` on the token (HTS facade or ERC-20), or undefined when the lane needs none. */
  buildApproval(quote: BridgeFeeQuote): TxRequest | undefined;
  /** Bridge-in: the transaction the user's wallet sends on the source chain. */
  buildRemoteTx(request: BuildTxRequest): Promise<RemoteTx>;
  track(ref: BridgeRef, network?: Network): Promise<BridgeStatus>;
}

export class BridgeSignerRequiredError extends Error {
  readonly tx: RemoteTx;
  constructor(tx: RemoteTx) {
    super(
      `bridge-in needs the funding wallet on ${tx.chain} to sign: send ${tx.to} (chain ${tx.evmChainId}) calldata ${tx.data.slice(0, 18)}... with value ${tx.value} wei` +
        `${tx.approve ? ` after approving ${tx.approve.spender} for ${tx.approve.amount} of ${tx.approve.token}` : ""}. No remote signer is configured.`,
    );
    this.name = "BridgeSignerRequiredError";
    this.tx = tx;
  }
}
