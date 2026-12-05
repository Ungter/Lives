// Command logic of the identity CLI, separate from process wiring so it is testable with a fake service.
import { canonicalizeAgentData } from "./uaid.js";
import { IdentityError, type IdentityService } from "./service.js";

export const USAGE_TEXT = `usage:
  identity show [--key=agent|skeptic] [--chain]   registries, UAID, agentURI, agent id (--chain: read owner / tokenURI / feedback from the registries)
  identity uaid [--key=agent|skeptic]             the HCS-14 uaid:aid and its canonical inputs
  identity register [--key=..] [--dry]            ERC-8004 register(agentURI) calldata + policy verdict; sends only with LIVE_TX=1 and no --dry
  identity publish [--key=..] [--dry]             signed IDENTITY record on the agent topic (--dry: sign and print only)
  identity verify [--key=..] [--topic=0.0.x]      verify the signed IDENTITY record (stored one, or the first on the topic via the mirror node)
  identity sync [--key=..]                        adopt the agent id from the Registered event on the mirror node
  identity reputation --take <takeId> [--key=..] [--dry]   record outcome feedback for a closed take (calldata + REPUTATION envelope)
  identity reputation [--list] [--sweep]          list stored records / record every closed take that has none
`;

export type Command = "show" | "uaid" | "register" | "publish" | "verify" | "sync" | "reputation";
const COMMANDS: readonly string[] = ["show", "uaid", "register", "publish", "verify", "sync", "reputation"];

export interface CliArgs {
  command?: Command;
  flags: Record<string, string | true>;
}

const VALUE_FLAGS = new Set(["key", "take", "topic"]);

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
    const name = a.slice(2);
    const next = argv[i + 1];
    if (VALUE_FLAGS.has(name) && next !== undefined && !next.startsWith("--")) {
      flags[name] = next;
      i += 1;
    } else flags[name] = true;
  }
  const cmd = rest[0];
  return { ...(cmd && COMMANDS.includes(cmd) ? { command: cmd as Command } : {}), flags };
}

export interface CliContext {
  identity: IdentityService;
  print(value: unknown): void;
}

const str = (v: string | true | undefined): string | undefined => (typeof v === "string" ? v : undefined);

export async function runCommand(args: CliArgs, ctx: CliContext): Promise<number> {
  const { identity } = ctx;
  const dry = args.flags.dry === true;
  const key = str(args.flags.key) ?? "agent";
  try {
    switch (args.command) {
      case "show": {
        const registries = identity.registries();
        const views = str(args.flags.key) ? [await identity.describe(key)] : await identity.list();
        const chain = args.flags.chain === true ? Object.fromEntries(await Promise.all(views.map(async (v) => [v.key, await identity.chainStatus(v.key).catch((e: unknown) => ({ error: String(e) }))] as const))) : undefined;
        ctx.print({
          network: identity.network,
          registries: registries ?? null,
          identities: views.map((v) => ({
            key: v.key,
            name: v.name,
            uaid: v.uaid,
            agentUri: v.agentUri.length > 160 ? `${v.agentUri.slice(0, 80)}… (${v.agentUri.length} chars)` : v.agentUri,
            registrationHash: v.registrationHash,
            operatorAccount: v.operatorAccount,
            operatorAddress: v.operatorAddress,
            registered: v.registered,
            ...(v.agentId !== undefined ? { agentId: v.agentId, ref: v.ref } : {}),
            ...(v.hcs ? { hcs: v.hcs } : {}),
            registration: v.registration,
          })),
          ...(chain ? { chain } : {}),
        });
        return 0;
      }
      case "uaid": {
        const view = await identity.describe(key);
        ctx.print({ key, uaid: view.uaid, canonical: canonicalizeAgentData(identity.uaidInput(key)).canonicalJson });
        return 0;
      }
      case "register": {
        const out = await identity.register(key, { dryRun: dry });
        // A data: agentURI and its calldata embed the whole registration file: print their size, not the base64.
        const long = (s: string): string => (s.length > 200 ? `${s.slice(0, 96)}… (${s.length} chars)` : s);
        ctx.print({ ...out, agentUri: long(out.agentUri), tx: { ...out.tx, calldata: long(out.tx.calldata) } });
        return 0;
      }
      case "publish": {
        ctx.print(await identity.publishIdentity(key, { dryRun: dry, force: args.flags.force === true }));
        return 0;
      }
      case "verify": {
        const topic = str(args.flags.topic);
        if (topic) {
          const result = await identity.verifyTopic(topic);
          ctx.print(result);
          return result.ok ? 0 : 1;
        }
        const record = (await identity.describe(key)).signedRecord;
        if (!record) {
          ctx.print({ ok: false, reason: `no signed IDENTITY record stored for "${key}" (run: identity publish)` });
          return 1;
        }
        const result = await identity.verify(record, { expectedSigner: (await identity.describe(key)).operatorAddress });
        ctx.print(result);
        return result.ok ? 0 : 1;
      }
      case "sync": {
        const agentId = await identity.syncAgentId(key);
        ctx.print({ key, agentId: agentId ?? null });
        return agentId === undefined ? 1 : 0;
      }
      case "reputation": {
        const take = str(args.flags.take);
        if (take) {
          const record = await identity.recordForTake(take, { identityKey: key, dryRun: dry });
          if (!record) {
            process.stderr.write(`take ${take} is not closed (or unknown)\n`);
            return 1;
          }
          ctx.print({ record });
          return 0;
        }
        if (args.flags.sweep === true) {
          ctx.print(await identity.sweep({ dryRun: dry }));
          return 0;
        }
        ctx.print({ records: await identity.reputation({ ...(str(args.flags.key) ? { identityKey: key } : {}), limit: 50 }) });
        return 0;
      }
      default:
        process.stderr.write(USAGE_TEXT);
        return 2;
    }
  } catch (err) {
    if (err instanceof IdentityError) {
      process.stderr.write(`${err.message}\n`);
      return 1;
    }
    throw err;
  }
}
