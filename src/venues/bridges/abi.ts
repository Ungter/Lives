// ABIs of the bridge entry points: LayerZero V2 OFT, Chainlink CCIP Router (1.2.0 interface, also served by the CCIP 2.0 router on Hedera)
// and the Axelar Interchain Token Service. Signatures checked against the live Hedera contracts with eth_call on 2026-12-05.
import { encodeAbiParameters, parseAbi, type Hex } from "viem";

const SEND_PARAM = "(uint32 dstEid, bytes32 to, uint256 amountLD, uint256 minAmountLD, bytes extraOptions, bytes composeMsg, bytes oftCmd)";
const MSG_FEE = "(uint256 nativeFee, uint256 lzTokenFee)";

export const oftAbi = parseAbi([
  "function token() view returns (address)",
  "function approvalRequired() view returns (bool)",
  "function sharedDecimals() view returns (uint8)",
  "function peers(uint32 eid) view returns (bytes32)",
  `function quoteSend(${SEND_PARAM} sendParam, bool payInLzToken) view returns (${MSG_FEE} fee)`,
  `function quoteOFT(${SEND_PARAM} sendParam) view returns ((uint256 minAmountLD, uint256 maxAmountLD) limit, (int256 feeAmountLD, string description)[] oftFeeDetails, (uint256 amountSentLD, uint256 amountReceivedLD) receipt)`,
  `function send(${SEND_PARAM} sendParam, ${MSG_FEE} fee, address refundAddress) payable returns ((bytes32 guid, uint64 nonce, ${MSG_FEE} fee) msgReceipt, (uint256 amountSentLD, uint256 amountReceivedLD) oftReceipt)`,
]);

const CCIP_MESSAGE = "(bytes receiver, bytes data, (address token, uint256 amount)[] tokenAmounts, address feeToken, bytes extraArgs)";

export const ccipRouterAbi = parseAbi([
  "function typeAndVersion() view returns (string)",
  "function isChainSupported(uint64 chainSelector) view returns (bool)",
  `function getFee(uint64 destinationChainSelector, ${CCIP_MESSAGE} message) view returns (uint256 fee)`,
  `function ccipSend(uint64 destinationChainSelector, ${CCIP_MESSAGE} message) payable returns (bytes32 messageId)`,
]);

export const itsAbi = parseAbi([
  "function chainName() view returns (string)",
  "function tokenManagerAddress(bytes32 tokenId) view returns (address)",
  "function registeredTokenAddress(bytes32 tokenId) view returns (address)",
  "function interchainTransfer(bytes32 tokenId, string destinationChain, bytes destinationAddress, uint256 amount, bytes metadata, uint256 gasValue) payable",
]);

export const erc20ApproveAbi = parseAbi(["function approve(address spender, uint256 amount) returns (bool)"]);

/** CCIP `EVMExtraArgsV2` tag (bytes4(keccak256("CCIP EVMExtraArgsV2"))). */
export const CCIP_EXTRA_ARGS_V2_TAG: Hex = "0x181dcf10";

/**
 * extraArgs for a token-only transfer to an EOA / our own account: no destination execution (gasLimit 0) and out-of-order delivery, so a
 * stuck earlier message cannot block this one. Fee quoting and sending use the same bytes.
 */
export function ccipExtraArgsV2(gasLimit = 0n, allowOutOfOrderExecution = true): Hex {
  const body = encodeAbiParameters([{ type: "uint256" }, { type: "bool" }], [gasLimit, allowOutOfOrderExecution]);
  return `${CCIP_EXTRA_ARGS_V2_TAG}${body.slice(2)}` as Hex;
}
