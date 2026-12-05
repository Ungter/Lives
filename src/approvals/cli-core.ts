// Command logic of the approvals CLI, separated from process wiring so it is testable with a fake service.
import { Transaction } from "@hiero-ledger/sdk";
import { borrowerFor, type Env } from "../config/env.js";
import { createHederaClientFromCredentials, parseEcdsaKey } from "../lib/hedera.js";
import type { Network } from "../shared/schemas.js";
import { signBytes } from "./schedule.js";
import { ApprovalNotFoundError, type ApprovalService } from "./service.js";
import { ApprovalStatusSchema } from "./types.js";

export const USAGE_TEXT = `usage:
  approvals list [--status=pending|executed|expired|deleted|rejected] [--take=<takeId>]
  approvals show <id>
  approvals sign <id> [--dry] [--preview]    sign with HEDERA_TESTNET_BORROWER_KEY (stand-in owner); sends only with LIVE_TX=1 and no --dry
  approvals reject <id> [--dry]              ScheduleDelete; sends only with LIVE_TX=1 and no --dry
  approvals sync                             refresh pending approvals and resume resolved sagas
`;

export interface CliArgs {
  command?: "list" | "show" | "sign" | "reject" | "sync";
  id?: string;
  flags: Record<string, string | true>;
}

export function parseArgs(argv: readonly string[]): CliArgs {
  const flags: Record<string, string | true> = {};
  const rest: string[] = [];
  for (const a of argv) {
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2);
      flags[k!] = v ?? true;
    } else rest.push(a);
  }
  const [cmd, id] = rest;
  const command = cmd === "list" || cmd === "show" || cmd === "sign" || cmd === "reject" || cmd === "sync" ? cmd : undefined;
  return { ...(command ? { command } : {}), ...(id ? { id } : {}), flags };
}

export interface CliContext {
  approvals: ApprovalService;
  env: Env;
  network: Network;
  print(value: unknown): void;
  /** Submits a signed transaction (tests inject a fake). Default: SDK client built from the borrower credentials. */
  submit?: (signedBytes: Uint8Array) => Promise<{ status: string; transactionId: string }>;
}

export async function runCommand(args: CliArgs, ctx: CliContext): Promise<number> {
  const { approvals, env } = ctx;
  const dry = args.flags.dry === true;
  const need = (): string => {
    if (!args.id) throw new Error(`missing approval id\n${USAGE_TEXT}`);
    return args.id;
  };
  try {
    switch (args.command) {
      case "list": {
        const status = typeof args.flags.status === "string" ? ApprovalStatusSchema.parse(args.flags.status) : undefined;
        const takeId = typeof args.flags.take === "string" ? args.flags.take : undefined;
        const rows = await approvals.list({ ...(status ? { status } : {}), ...(takeId ? { takeId } : {}) });
        ctx.print({ approvals: rows.map((r) => approvals.view(r)).map((v) => ({ id: v.id, takeId: v.takeId, stepId: v.stepId, status: v.status, dryRun: v.dryRun, scheduleId: v.scheduleId, owner: v.owner, usdValue: v.usdValue, expiresAt: v.expiresAt })) });
        return 0;
      }
      case "show": {
        ctx.print({ approval: approvals.view(await approvals.refresh(need())) });
        return 0;
      }
      case "sync": {
        ctx.print(await approvals.sync());
        return 0;
      }
      case "reject": {
        const out = await approvals.reject(need(), { dryRun: dry });
        ctx.print({ approval: approvals.view(out.record), submitted: out.submitted, dryRun: out.dryRun, ...(out.delete ? { delete: out.delete } : {}) });
        return 0;
      }
      case "sign": {
        const id = need();
        const record = await approvals.refresh(id);
        const out = await approvals.bytes(id, { preview: args.flags.preview === true || dry });
        const creds = borrowerFor(env);
        if (!creds) throw new Error("no signer: set HEDERA_TESTNET_BORROWER_ID and HEDERA_TESTNET_BORROWER_KEY (the stand-in owner account)");
        if (creds.accountId !== record.payload.owner) {
          throw new Error(`approval ${id} must be signed by ${record.payload.owner}; the configured stand-in owner is ${creds.accountId}`);
        }
        const signed = await signBytes(Buffer.from(out.bytes, "base64"), parseEcdsaKey(creds.privateKeyHex));
        const live = env.LIVE_TX && !dry && !out.preview;
        const base = { approvalId: id, scheduleId: out.scheduleId, signer: creds.accountId, signatures: signed.signatures, signedHash: signed.hash, preview: out.preview };
        if (!live) {
          ctx.print({ ...base, submitted: false, dryRun: true, reason: out.preview ? "preview approval (no schedule on the network)" : dry ? "--dry" : "LIVE_TX is not 1" });
          return 0;
        }
        const submit = ctx.submit ?? ((bytes) => submitWithBorrower(ctx.network, env, bytes));
        const sent = await submit(signed.bytes);
        const after = await approvals.refresh(id);
        ctx.print({ ...base, submitted: true, dryRun: false, status: sent.status, transactionId: sent.transactionId, approval: approvals.view(after) });
        return sent.status === "SUCCESS" ? 0 : 1;
      }
      default:
        process.stderr.write(USAGE_TEXT);
        return 2;
    }
  } catch (err) {
    if (err instanceof ApprovalNotFoundError) {
      process.stderr.write(`${err.message}\n`);
      return 1;
    }
    throw err;
  }
}

async function submitWithBorrower(network: Network, env: Env, signed: Uint8Array): Promise<{ status: string; transactionId: string }> {
  const creds = borrowerFor(env);
  if (!creds) throw new Error("no signer configured");
  const { client } = createHederaClientFromCredentials(network, creds);
  try {
    const tx = Transaction.fromBytes(signed);
    const response = await tx.execute(client);
    const receipt = await response.getReceipt(client);
    return { status: receipt.status.toString(), transactionId: response.transactionId.toString() };
  } finally {
    client.close();
  }
}
