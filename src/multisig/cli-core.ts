// Command logic of the multisig CLI (N8), separate from process wiring so it is testable with fakes.
import { operatorFor, type Env } from "../config/env.js";
import { parseEcdsaKey } from "../lib/hedera.js";
import { toEvmAddress } from "../lib/rpc.js";
import type { Network } from "../shared/schemas.js";
import { toBase64 } from "../approvals/schedule.js";
import { vaultAddressFor } from "../vault/client.js";
import { freezeCreateAccount, ownerEvmAddress, type AccountSubmitter, type CreateAccountSpec } from "./account.js";
import { OwnerActionSchema, describeOwnerAction, encodeOwnerAction, type OwnerAction } from "./actions.js";
import { ThresholdKeyError, buildThresholdKey } from "./keys.js";
import { PREVIEW_OPERATOR, buildOwnerSchedule, type MultisigService } from "./service.js";

export const USAGE_TEXT = `usage:
  multisig create --threshold <t> --keys <pub1,pub2,...> [--hbar 1] [--assoc -1] [--dry]
      builds and freezes the threshold-key AccountCreate; sends only with LIVE_TX=1 and no --dry
  multisig propose <owner-action> [--owner 0.0.x] [--vault <0x|0.0.x>] [--dry] [action flags]
      set-limits --token <addr|0.0.x> --per-tx <units> --per-day <units>
      set-adapter --adapter <addr> --allowed true|false
      approve-rule-template --codehash 0x<32 bytes> --allowed true|false
      withdraw --token <addr|0.0.x> --amount <units>          (0x000...0 is HBAR in tinybars)
      revoke-operator | pause [--paused false] | set-operator --operator <addr>
      set-feed --token <addr> --feed <addr> --max-staleness <sec>
      transfer-ownership --to <0.0.x> | accept-ownership
      --dry prints the frozen ScheduleCreate without a database; without it the approval is stored (still dry unless LIVE_TX=1)
  multisig status <scheduleId|approvalId>     signatures collected vs the key's threshold, from the mirror node
  multisig sign <approvalId> --signer 0.0.x   frozen ScheduleSign bytes for one key holder (they sign and submit in their wallet)
  multisig register --account 0.0.x --threshold <t> --keys <pub1,...> [--user <id>] [--vault <ref>]   record an existing threshold account
`;

export interface CliArgs {
  command?: "create" | "propose" | "status" | "sign" | "register";
  positional: string[];
  flags: Record<string, string | true>;
}

const COMMANDS = new Set(["create", "propose", "status", "sign", "register"]);

export function parseArgs(argv: readonly string[]): CliArgs {
  const flags: Record<string, string | true> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) {
      rest.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    if (eq > 0) {
      flags[a.slice(2, eq)] = a.slice(eq + 1);
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (key !== "dry" && next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i += 1;
    } else flags[key] = true;
  }
  const [cmd, ...positional] = rest;
  return { ...(cmd && COMMANDS.has(cmd) ? { command: cmd as CliArgs["command"] } : {}), positional, flags };
}

const str = (v: string | true | undefined): string | undefined => (typeof v === "string" ? v : undefined);
const need = (flags: CliArgs["flags"], name: string): string => {
  const v = str(flags[name]);
  if (v === undefined) throw new CliUsageError(`missing --${name}\n${USAGE_TEXT}`);
  return v;
};
const bool = (v: string | true | undefined, fallback: boolean): boolean => (v === undefined ? fallback : v === true ? true : !/^(false|0|no)$/i.test(v));

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

/** `propose <name>` + flags -> a validated owner action. */
export function actionFromArgs(name: string | undefined, flags: CliArgs["flags"]): OwnerAction {
  const f = (k: string): string => need(flags, k);
  let raw: unknown;
  switch (name) {
    case "set-limits":
      raw = { kind: "setLimits", token: f("token"), perTx: f("per-tx"), perDay: f("per-day") };
      break;
    case "set-adapter":
      raw = { kind: "setAdapter", adapter: f("adapter"), allowed: bool(flags.allowed, true) };
      break;
    case "approve-rule-template":
      raw = { kind: "approveRuleTemplate", codehash: f("codehash"), allowed: bool(flags.allowed, true) };
      break;
    case "withdraw":
      raw = { kind: "withdraw", token: f("token"), amount: f("amount") };
      break;
    case "revoke-operator":
      raw = { kind: "revokeOperator" };
      break;
    case "pause":
      raw = { kind: "pause", paused: bool(flags.paused, true) };
      break;
    case "set-operator":
      raw = { kind: "setOperator", operator: f("operator") };
      break;
    case "set-feed":
      raw = { kind: "setFeed", token: f("token"), feed: f("feed"), maxStalenessSec: Number(f("max-staleness")) };
      break;
    case "transfer-ownership":
      raw = { kind: "transferOwnership", newOwner: f("to") };
      break;
    case "accept-ownership":
      raw = { kind: "acceptOwnership" };
      break;
    default:
      throw new CliUsageError(`unknown owner action "${name ?? ""}"\n${USAGE_TEXT}`);
  }
  return OwnerActionSchema.parse(raw);
}

export interface CliContext {
  env: Env;
  network: Network;
  print(value: unknown): void;
  /** Epoch ms (tests pin it). */
  now?: () => number;
  /** Live account creation (tests inject a fake). Default: the SDK submitter, built lazily. */
  accountSubmitter?: () => Promise<AccountSubmitter>;
  /** Needs a database: loaded lazily so `create` and `propose --dry` work without one. */
  service?: () => Promise<MultisigService>;
}

export async function runCommand(args: CliArgs, ctx: CliContext): Promise<number> {
  const { flags } = args;
  const now = ctx.now ?? Date.now;
  const dry = flags.dry === true;
  try {
    switch (args.command) {
      case "create": {
        const keys = need(flags, "keys").split(",").map((k) => k.trim()).filter(Boolean);
        const spec: CreateAccountSpec = {
          threshold: Number(need(flags, "threshold")),
          keys,
          ...(str(flags.hbar) !== undefined ? { initialHbar: Number(str(flags.hbar)) } : {}),
          ...(str(flags.assoc) !== undefined ? { maxAutoAssociations: Number(str(flags.assoc)) } : {}),
        };
        const operator = operatorFor(ctx.env, ctx.network);
        const payer = operator?.accountId ?? PREVIEW_OPERATOR;
        const frozen = freezeCreateAccount(spec, payer, now());
        const live = ctx.env.LIVE_TX && !dry;
        const base = {
          threshold: frozen.built.key.threshold,
          keys: frozen.built.key.rawKeys,
          warnings: frozen.built.key.warnings,
          initialHbar: frozen.built.initialHbar,
          maxAutomaticTokenAssociations: frozen.built.maxAutoAssociations,
          memo: frozen.built.memo,
          payer,
          ...(operator ? {} : { note: "no operator configured: the payer is a placeholder" }),
          transactionId: frozen.transactionId,
          hash: frozen.hash,
          bytes: toBase64(frozen.bytes),
          ownerAddress: "the long-zero EVM address of the new account id (known after creation; npm run multisig -- register)",
        };
        if (!live) {
          ctx.print({ ...base, submitted: false, dryRun: true, reason: dry ? "--dry" : "LIVE_TX is not 1" });
          return 0;
        }
        if (!operator) throw new Error(`no operator configured for ${ctx.network}: cannot pay for the account`);
        const submitter = await (ctx.accountSubmitter ?? (async () => (await import("./account.js")).createSdkAccountSubmitter(ctx.env, ctx.network)))();
        const created = await submitter.create(spec);
        ctx.print({ ...base, submitted: true, dryRun: false, accountId: created.accountId, ownerAddress: created.evmAddress, createTransactionId: created.transactionId });
        return 0;
      }
      case "propose": {
        const action = actionFromArgs(args.positional[0], flags);
        const owner = str(flags.owner);
        if (dry) {
          if (!owner) throw new CliUsageError(`--dry needs --owner <threshold account 0.0.x>\n${USAGE_TEXT}`);
          const vaultRef = str(flags.vault) ?? vaultAddressFor(ctx.env, ctx.network);
          if (!vaultRef) throw new CliUsageError(`no vault: pass --vault or set TAKE_VAULT_${ctx.network.toUpperCase()}`);
          const op = operatorFor(ctx.env, ctx.network);
          const built = buildOwnerSchedule({
            vault: toEvmAddress(vaultRef),
            owner,
            action,
            nowMs: now(),
            ...(op ? { operator: { accountId: op.accountId, adminKey: parseEcdsaKey(op.privateKeyHex).publicKey } } : {}),
          });
          ctx.print({
            mode: "scheduled",
            dryRun: true,
            action: action.kind,
            summary: describeOwnerAction(action),
            owner,
            vault: toEvmAddress(vaultRef),
            calldata: encodeOwnerAction(action),
            gas: built.spec.action.kind === "evm" ? built.spec.action.gas : undefined,
            scheduleCreateHash: built.hash,
            innerTxHash: built.innerHash,
            schedule: built.decoded,
            expiresAt: new Date(built.spec.expiresAtMs).toISOString(),
            ...(built.placeholderOperator ? { note: "no operator configured: operator and admin key are placeholders" } : {}),
          });
          return 0;
        }
        const service = await need2(ctx);
        const ownerAccount = owner ?? (await defaultOwner(service, ctx));
        const out = await service.route(action, { owner: ownerAccount, ...(str(flags.vault) ? { vault: str(flags.vault)! } : {}), dryRun: false });
        ctx.print(out);
        return 0;
      }
      case "status": {
        const ref = args.positional[0];
        if (!ref) throw new CliUsageError(`missing schedule or approval id\n${USAGE_TEXT}`);
        ctx.print(await (await need2(ctx)).status(ref));
        return 0;
      }
      case "sign": {
        const id = args.positional[0];
        if (!id) throw new CliUsageError(`missing approval id\n${USAGE_TEXT}`);
        ctx.print(await (await need2(ctx)).signBytesFor(id, need(flags, "signer")));
        return 0;
      }
      case "register": {
        const accountId = need(flags, "account");
        const key = buildThresholdKey(Number(need(flags, "threshold")), need(flags, "keys").split(",").map((k) => k.trim()).filter(Boolean));
        const service = await need2(ctx);
        const rec = await service.registerOwner({
          userId: str(flags.user) ?? "default",
          network: ctx.network,
          accountId,
          evmAddress: ownerEvmAddress(accountId),
          threshold: key.threshold,
          keys: key.rawKeys,
          ...(str(flags.vault) ? { vault: toEvmAddress(str(flags.vault)!) } : {}),
          status: "created",
        });
        ctx.print({ owner: rec });
        return 0;
      }
      default:
        process.stderr.write(USAGE_TEXT);
        return 2;
    }
  } catch (err) {
    if (err instanceof CliUsageError || err instanceof ThresholdKeyError) {
      process.stderr.write(`${err.message}\n`);
      return 2;
    }
    throw err;
  }
}

async function need2(ctx: CliContext): Promise<MultisigService> {
  if (!ctx.service) throw new CliUsageError("this command needs the database-backed runtime");
  return ctx.service();
}

async function defaultOwner(service: MultisigService, ctx: CliContext): Promise<string> {
  const rec = await service.owners.forUser("default", ctx.network);
  if (!rec) throw new CliUsageError("no threshold owner registered for this network: pass --owner or run `multisig register`");
  return rec.accountId;
}
