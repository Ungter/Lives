// Owner actions of a TakeVault (N8): what a threshold-key owner approves through a scheduled ContractExecuteTransaction. Pure: the ABI
// encoding comes from src/vault/encode.ts, so the schedule payload is exactly what the vault's `onlyOwner` functions take.
import { z } from "zod";
import { AmountSchema, EvmAddressSchema, HederaIdSchema, type TxRequest } from "../shared/schemas.js";
import { hederaIdToEvmAddress } from "../lib/rpc.js";
import {
  encodeAcceptOwnership,
  encodeApproveRuleTemplate,
  encodeRevokeOperator,
  encodeSetAdapter,
  encodeSetFeed,
  encodeSetLimits,
  encodeSetOperator,
  encodeSetPaused,
  encodeTransferOwnership,
  encodeWithdraw,
} from "../vault/encode.js";
import type { ScheduledAction } from "../approvals/types.js";

const Address = z.union([EvmAddressSchema, HederaIdSchema]).transform((v) => (v.startsWith("0x") ? v : hederaIdToEvmAddress(v)));
const Bytes32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "expected a 32-byte 0x hash");

export const OwnerActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("setLimits"), token: Address, perTx: AmountSchema, perDay: AmountSchema }),
  z.object({ kind: z.literal("setAdapter"), adapter: Address, allowed: z.boolean() }),
  z.object({ kind: z.literal("approveRuleTemplate"), codehash: Bytes32, allowed: z.boolean() }),
  z.object({ kind: z.literal("withdraw"), token: Address, amount: AmountSchema }),
  z.object({ kind: z.literal("revokeOperator") }),
  z.object({ kind: z.literal("pause"), paused: z.boolean() }),
  z.object({ kind: z.literal("setOperator"), operator: Address }),
  z.object({ kind: z.literal("setFeed"), token: Address, feed: Address, maxStalenessSec: z.number().int().positive() }),
  z.object({ kind: z.literal("transferOwnership"), newOwner: Address }),
  z.object({ kind: z.literal("acceptOwnership") }),
]);
export type OwnerAction = z.infer<typeof OwnerActionSchema>;
export type OwnerActionInput = z.input<typeof OwnerActionSchema>;
export type OwnerActionKind = OwnerAction["kind"];

export const OWNER_ACTION_KINDS: readonly OwnerActionKind[] = [
  "setLimits",
  "setAdapter",
  "approveRuleTemplate",
  "withdraw",
  "revokeOperator",
  "pause",
  "setOperator",
  "setFeed",
  "transferOwnership",
  "acceptOwnership",
];

/** The TakeVault function each action calls. */
export const VAULT_FUNCTION: Record<OwnerActionKind, string> = {
  setLimits: "setLimits",
  setAdapter: "setAdapter",
  approveRuleTemplate: "approveRuleTemplate",
  withdraw: "withdraw",
  revokeOperator: "revokeOperator",
  pause: "setPaused",
  setOperator: "setOperator",
  setFeed: "setFeed",
  transferOwnership: "transferOwnership",
  acceptOwnership: "acceptOwnership",
};

/** Gas limits of the scheduled ContractExecute (HTS transfers, feed decimals reads and associations need more than a storage write). */
export const OWNER_ACTION_GAS: Record<OwnerActionKind, number> = {
  setLimits: 150_000,
  setAdapter: 150_000,
  approveRuleTemplate: 120_000,
  withdraw: 400_000,
  revokeOperator: 100_000,
  pause: 100_000,
  setOperator: 100_000,
  setFeed: 300_000,
  transferOwnership: 100_000,
  acceptOwnership: 100_000,
};

export function parseOwnerAction(input: unknown): OwnerAction {
  return OwnerActionSchema.parse(input);
}

export function encodeOwnerAction(action: OwnerAction): `0x${string}` {
  switch (action.kind) {
    case "setLimits":
      return encodeSetLimits(action.token, BigInt(action.perTx), BigInt(action.perDay));
    case "setAdapter":
      return encodeSetAdapter(action.adapter, action.allowed);
    case "approveRuleTemplate":
      return encodeApproveRuleTemplate(action.codehash as `0x${string}`, action.allowed);
    case "withdraw":
      return encodeWithdraw(action.token, BigInt(action.amount));
    case "revokeOperator":
      return encodeRevokeOperator();
    case "pause":
      return encodeSetPaused(action.paused);
    case "setOperator":
      return encodeSetOperator(action.operator);
    case "setFeed":
      return encodeSetFeed(action.token, action.feed, action.maxStalenessSec);
    case "transferOwnership":
      return encodeTransferOwnership(action.newOwner);
    case "acceptOwnership":
      return encodeAcceptOwnership();
  }
}

/** The call a threshold owner schedules: the vault, the calldata, no value. */
export function ownerActionTx(vault: string, action: OwnerAction): { tx: TxRequest; gas: number } {
  return { tx: { target: vault, calldata: encodeOwnerAction(action), value: "0" }, gas: OWNER_ACTION_GAS[action.kind] };
}

/** The inner action of the ScheduleCreate (N7's ScheduledAction shape). */
export function ownerScheduledAction(vault: string, action: OwnerAction): ScheduledAction {
  const { tx, gas } = ownerActionTx(vault, action);
  return { kind: "evm", tx, gas };
}

const short = (a: string): string => `${a.slice(0, 8)}...${a.slice(-4)}`;

/** One line for the approval card. */
export function describeOwnerAction(action: OwnerAction): string {
  switch (action.kind) {
    case "setLimits":
      return `set limits for ${short(action.token)}: ${action.perTx} per tx, ${action.perDay} per day`;
    case "setAdapter":
      return `${action.allowed ? "allow" : "disallow"} adapter ${short(action.adapter)}`;
    case "approveRuleTemplate":
      return `${action.allowed ? "approve" : "revoke"} rule template ${short(action.codehash)}`;
    case "withdraw":
      return `withdraw ${action.amount} of ${action.token === "0x0000000000000000000000000000000000000000" ? "HBAR (tinybars)" : short(action.token)} to the owner`;
    case "revokeOperator":
      return "revoke the agent (operator)";
    case "pause":
      return action.paused ? "pause the vault (agent stops trading)" : "unpause the vault";
    case "setOperator":
      return `set the agent (operator) to ${short(action.operator)}`;
    case "setFeed":
      return `set the price feed of ${short(action.token)} to ${short(action.feed)} (max staleness ${action.maxStalenessSec}s)`;
    case "transferOwnership":
      return `start the ownership transfer to ${short(action.newOwner)}`;
    case "acceptOwnership":
      return "accept the vault ownership";
  }
}
