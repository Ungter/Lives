// Adapter from the policy engine to Hedera Agent Kit v4 hooks/policies (PROPOSAL 6.5). One AbstractPolicy per lifecycle stage
// (pre-tool, post-parameter-normalization, post-core-action) plus a post-tool hook for spend tracking and HCS audit.
// A denied decision throws from the hook; BaseTool.execute catches it and returns an ERROR result, so the tool never runs.
import {
  AbstractHook,
  AbstractPolicy,
  type PostCoreActionParams,
  type PostParamsNormalizationParams,
  type PostSecondaryActionParams,
  type PreToolExecutionParams,
} from "@hashgraph/hedera-agent-kit";
import { HcsAuditTrailHook } from "@hashgraph/hedera-agent-kit/hooks";
import { createLogger } from "../lib/log.js";
import { parseUnitsString } from "../lib/rpc.js";
import type { PolicyEngine } from "../shared/ports.js";
import {
  JsonObjectSchema,
  TxRequestSchema,
  VenueIdSchema,
  type JsonObject,
  type JsonValue,
  type Network,
  type PolicyContext,
  type PolicyDecision,
  type PolicyStage,
  type ToolPhase,
} from "../shared/schemas.js";

export interface HakHooksOptions {
  /** Tool names the hooks apply to; default: every tool. */
  relevantTools?: string[];
  /** HCS agent/take topic for HcsAuditTrailHook; omit to skip the audit hook. */
  hcsTopicId?: string;
  /** Network the engine is bound to. Taken from the engine when it exposes `network`. */
  network?: Network;
  /** Current tool phase (6.6); mutating tools fail closed when it is undefined. */
  getPhase?: () => ToolPhase | undefined;
  /** Take the call belongs to, when the tool params do not carry it. */
  getTakeId?: () => string | undefined;
  /** Who initiates the call; default "agent". */
  actor?: "agent" | "owner";
  /**
   * HAK's HcsAuditTrailHook sends transactions itself and ignores LIVE_TX, so it is only added when this is true
   * (pass `env.LIVE_TX`) and `hcsTopicId` is set. Otherwise the engine's own postTool audit (HcsPublisher) is the audit trail.
   */
  liveTx?: boolean;
}

export class PolicyBlockedError extends Error {
  readonly decision: PolicyDecision;
  constructor(method: string, policyName: string, decision: PolicyDecision) {
    const why = decision.reasons
      .filter((r) => r.severity !== "info")
      .map((r) => `${r.rule}: ${r.message}`)
      .join("; ");
    super(`Action ${method} blocked by policy: ${policyName} (${decision.outcome}${why ? `: ${why}` : ""})`);
    this.name = "PolicyBlockedError";
    this.decision = decision;
  }
}

// --- conversion of HAK parameter objects to the policy context --------------------------------------------------------------

/** JSON view of arbitrary HAK params: Hbar/Long/BigNumber/ids become strings, bytes become hex, clients and functions are dropped. */
export function toJson(value: unknown, depth = 0): JsonValue | undefined {
  if (value === null) return null;
  switch (typeof value) {
    case "string":
    case "boolean":
      return value;
    case "number":
      return Number.isFinite(value) ? value : String(value);
    case "bigint":
      return value.toString();
    case "undefined":
    case "function":
    case "symbol":
      return undefined;
    default:
      break;
  }
  if (depth > 6) return "[depth]";
  if (value instanceof Uint8Array) return `0x${Buffer.from(value).toString("hex")}`;
  if (Array.isArray(value)) return value.map((v) => toJson(v, depth + 1) ?? null);
  const obj = value as Record<string, unknown>;
  if (typeof obj.toTinybars === "function") return String((obj.toTinybars as () => unknown)());
  const proto = Object.getPrototypeOf(obj) as object | null;
  if (proto !== null && proto !== Object.prototype && obj.toString !== Object.prototype.toString) return String(obj);
  const out: Record<string, JsonValue> = {};
  for (const [k, v] of Object.entries(obj)) {
    const j = toJson(v, depth + 1);
    if (j !== undefined) out[k] = j;
  }
  return out;
}

/** Tinybars of an HAK HBAR amount (Hbar | Long | number | string). Numbers and strings are HBAR, as in HAK. */
function tinybars(amount: unknown): bigint | undefined {
  try {
    if (amount === null || amount === undefined) return undefined;
    if (typeof amount === "object") {
      const a = amount as { toTinybars?: () => { toString(): string } };
      return typeof a.toTinybars === "function" ? BigInt(a.toTinybars().toString()) : BigInt(String(amount));
    }
    return parseUnitsString(String(amount), 8);
  } catch {
    return undefined;
  }
}

function baseUnits(amount: unknown): bigint | undefined {
  try {
    return amount === null || amount === undefined ? undefined : BigInt(String(amount));
  } catch {
    return undefined;
  }
}

function idOf(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : String(value);
}

interface Transfer {
  accountId?: unknown;
  amount?: unknown;
}

function derivedParams(method: string, source: Record<string, unknown>): JsonObject {
  const out: JsonObject = {};
  if (method === "transfer_hbar_tool" || method === "transfer_hbar_with_allowance_tool") {
    const transfers = (source.hbarTransfers ?? source.transfers) as Transfer[] | undefined;
    if (Array.isArray(transfers)) {
      let sum = 0n;
      const recipients: string[] = [];
      for (const t of transfers) {
        const amount = tinybars(t.amount);
        if (amount !== undefined && amount > 0n) {
          sum += amount;
          const id = idOf(t.accountId);
          if (id) recipients.push(id);
        }
      }
      out.assetIn = "HBAR";
      out.amountIn = sum.toString();
      out.recipients = recipients;
    }
  } else if (method === "transfer_fungible_token_tool" || method === "transfer_fungible_token_with_allowance_tool") {
    const transfers = source.tokenTransfers as Transfer[] | undefined;
    const tokenId = idOf(source.tokenId);
    if (Array.isArray(transfers) && tokenId) {
      let sum = 0n;
      const recipients: string[] = [];
      for (const t of transfers) {
        const amount = baseUnits(t.amount);
        if (amount !== undefined && amount > 0n) {
          sum += amount;
          const id = idOf(t.accountId);
          if (id) recipients.push(id);
        }
      }
      out.assetIn = tokenId;
      out.amountIn = sum.toString();
      out.recipients = recipients;
    }
  }
  return out;
}

function pickStrings(obj: JsonObject, keys: readonly string[]): string[] {
  const out: string[] = [];
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) for (const x of v) if (typeof x === "string") out.push(x);
  }
  return out;
}

interface RawStageParams {
  rawParams?: unknown;
  normalisedParams?: unknown;
  coreActionResult?: unknown;
  toolResult?: unknown;
}

/**
 * Policy context from HAK hook params. Security: `usdValue` is read only from normalised params (the tool's own
 * computation), `exit` and `actor` are never read from model-controlled params.
 */
export function buildPolicyContext(
  network: Network,
  p: RawStageParams,
  method: string,
  opts: Pick<HakHooksOptions, "getPhase" | "getTakeId" | "actor"> = {},
): PolicyContext {
  const rawJson = JsonObjectSchema.safeParse(toJson(p.rawParams ?? {}));
  const normJson = p.normalisedParams === undefined ? undefined : JsonObjectSchema.safeParse(toJson(p.normalisedParams));
  const raw: JsonObject = rawJson.success ? rawJson.data : {};
  const norm: JsonObject = normJson?.success ? normJson.data : {};
  const params: JsonObject = { ...raw, ...norm, ...derivedParams(method, (p.normalisedParams ?? p.rawParams ?? {}) as Record<string, unknown>) };
  delete params.exit;
  delete params.usdValue;
  delete params.actor;

  const venue = VenueIdSchema.safeParse(norm.venue ?? raw.venue);
  const assets = [...new Set(pickStrings(params, ["assetIn", "assetOut", "asset", "assets", "tokenId", "tokenIds"]))];
  const action = typeof params.action === "string" ? params.action : undefined;
  const usdFromTool = typeof norm.usdValue === "number" && norm.usdValue >= 0 ? norm.usdValue : undefined;

  const ctx: PolicyContext = {
    network,
    toolName: method,
    actor: opts.actor ?? "agent",
    params,
  };
  const phase = opts.getPhase?.();
  if (phase) ctx.phase = phase;
  const takeId = typeof params.takeId === "string" ? params.takeId : opts.getTakeId?.();
  if (takeId) ctx.takeId = takeId;
  if (venue.success) ctx.venue = venue.data;
  if (action) ctx.action = action;
  if (assets.length > 0) ctx.assets = assets;
  if (usdFromTool !== undefined) ctx.usdValue = usdFromTool;
  if (typeof params.slippageBps === "number") ctx.slippageBps = params.slippageBps;
  if (typeof params.leverage === "number") ctx.leverage = params.leverage;

  const core = p.coreActionResult as { tx?: unknown; txRequest?: unknown } | undefined;
  const tx = TxRequestSchema.safeParse(core?.tx ?? core?.txRequest);
  if (tx.success) ctx.tx = tx.data;

  const result = p.toolResult as { raw?: Record<string, unknown> } | undefined;
  if (result?.raw && typeof result.raw === "object") {
    const summary = JsonObjectSchema.safeParse(toJson({
      status: result.raw.status,
      txId: result.raw.transactionId ?? result.raw.txId,
      dryRun: result.raw.dryRun,
      spendRecorded: result.raw.spendRecorded,
    }));
    if (summary.success) ctx.result = summary.data;
  }
  return ctx;
}

// --- hooks ------------------------------------------------------------------------------------------------------------------

interface Binding {
  engine: PolicyEngine;
  network: Network;
  options: HakHooksOptions;
}

abstract class EngineStagePolicy extends AbstractPolicy {
  abstract override name: string;
  abstract override description: string;
  relevantTools: string[];
  protected constructor(protected readonly binding: Binding) {
    super();
    this.relevantTools = binding.options.relevantTools ?? ["*"];
  }

  protected async decide(stage: PolicyStage, p: RawStageParams, method: string): Promise<PolicyDecision> {
    return this.binding.engine.evaluate(stage, buildPolicyContext(this.binding.network, p, method, this.binding.options));
  }

  protected async enforce(stage: PolicyStage, p: RawStageParams, method: string): Promise<void> {
    const decision = await this.decide(stage, p, method);
    if (decision.outcome !== "allow") throw new PolicyBlockedError(method, this.name, decision);
  }
}

/** Stage 1: tool allowed in the phase, autonomy level, network binding. */
export class PreToolPolicy extends EngineStagePolicy {
  name = "living-takes/pre-tool";
  description = "phase, autonomy and network binding";
  constructor(binding: Binding) {
    super(binding);
  }
  protected override async shouldBlockPreToolExecution(params: PreToolExecutionParams, method: string): Promise<boolean> {
    return (await this.decide("preTool", params, method)).outcome !== "allow";
  }
  override async preToolExecutionHook(params: PreToolExecutionParams, method: string): Promise<void> {
    if (!this.appliesToMethod(method)) return;
    await this.enforce("preTool", params, method);
  }
}

/** Stage 2: per-tx / daily caps, allowlists, slippage, leverage, banned assets. */
export class PostNormalizePolicy extends EngineStagePolicy {
  name = "living-takes/post-normalize";
  description = "caps, allowlists, slippage, leverage and banned assets";
  constructor(binding: Binding) {
    super(binding);
  }
  protected override async shouldBlockPostParamsNormalization(params: PostParamsNormalizationParams, method: string): Promise<boolean> {
    return (await this.decide("postNormalize", params, method)).outcome !== "allow";
  }
  override async postParamsNormalizationHook(params: PostParamsNormalizationParams, method: string): Promise<void> {
    if (!this.appliesToMethod(method)) return;
    await this.enforce("postNormalize", params, method);
  }
}

/** Stage 3: decode the formed (unsent) tx, re-check target and amounts, require approval above the threshold. */
export class PostCorePolicy extends EngineStagePolicy {
  name = "living-takes/post-core";
  description = "decoded transaction re-check and approval threshold";
  constructor(binding: Binding) {
    super(binding);
  }
  protected override async shouldBlockPostCoreAction(params: PostCoreActionParams, method: string): Promise<boolean> {
    return (await this.decide("postCore", params, method)).outcome !== "allow";
  }
  override async postCoreActionHook(params: PostCoreActionParams, method: string): Promise<void> {
    if (!this.appliesToMethod(method)) return;
    await this.enforce("postCore", params, method);
  }
}

/** Stage 4: spend tracking, HCS audit and notifications. Never throws: the transaction already happened. */
export class PostToolAuditHook extends AbstractHook {
  name = "living-takes/post-tool";
  description = "spend tracking, HCS audit and notifications";
  relevantTools: string[];
  private readonly logger = createLogger("policy:hak");
  constructor(private readonly binding: Binding) {
    super();
    this.relevantTools = binding.options.relevantTools ?? ["*"];
  }
  override async postToolExecutionHook(params: PostSecondaryActionParams, method: string): Promise<void> {
    if (!this.appliesToMethod(method)) return;
    try {
      await this.binding.engine.evaluate("postTool", buildPolicyContext(this.binding.network, params, method, this.binding.options));
    } catch (err) {
      this.logger.warn("post-tool policy stage failed", { method, error: err instanceof Error ? err.message : String(err) });
    }
  }
}

function networkOf(engine: PolicyEngine, options: HakHooksOptions): Network {
  const network = options.network ?? (engine as { network?: Network }).network;
  if (network !== "testnet" && network !== "mainnet") {
    throw new Error("createHakHooks: pass options.network (or an engine from createPolicyEngine, which exposes it)");
  }
  return network;
}

/** Adapts the engine to HAK v4: returns hook instances to put in `Context.hooks` (see docs/modules.md HAK notes). */
export function createHakHooks(engine: PolicyEngine, options: HakHooksOptions = {}): AbstractHook[] {
  const binding: Binding = { engine, network: networkOf(engine, options), options };
  const hooks: AbstractHook[] = [
    new PreToolPolicy(binding),
    new PostNormalizePolicy(binding),
    new PostCorePolicy(binding),
    new PostToolAuditHook(binding),
  ];
  if (options.hcsTopicId && options.liveTx === true) {
    hooks.push(new HcsAuditTrailHook(options.relevantTools ?? [], options.hcsTopicId));
  }
  return hooks;
}
