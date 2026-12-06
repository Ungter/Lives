// Deterministic four-stage policy engine (PROPOSAL 6.5, off-chain tier). It never throws for a rule violation and fails closed on
// internal errors. Stages: preTool (phase, autonomy, network), postNormalize (caps, allowlists, slippage, leverage, bans),
// postCore (decode the formed tx and re-check; approval above the autonomy threshold), postTool (spend, HCS audit, notify).
import type { Db } from "../db/client.js";
import { venueAvailable } from "../config/networks.js";
import { buildEnvelope } from "../hcs/envelope.js";
import { systemClock } from "../lib/clock.js";
import { createLogger, type Logger } from "../lib/log.js";
import { hederaIdToEvmAddress } from "../lib/rpc.js";
import { checkToolAccess, getToolDescriptor } from "../router/index.js";
import type { Clock, HcsPublisher, PolicyEngine, PriceSource } from "../shared/ports.js";
import {
  PolicyContextSchema,
  SpendRecordSchema,
  type Catalog,
  type CatalogAsset,
  type JsonObject,
  type Network,
  type PolicyContext,
  type PolicyDecision,
  type PolicyParams,
  type PolicyReason,
  type PolicyStage,
  type Profile,
  type SpendRecord,
} from "../shared/schemas.js";
import { polymarketGateRules, polymarketOrderRules, type PolymarketPolicyConfig } from "../polymarket/policy.js";
import { evaluateStockAccess, type StockGate } from "../stocks/gate.js";
import { evaluateBridgeCall, type BridgePolicy } from "../venues/bridges/policy.js";
import { decodeCalldata, normAddress, type DecodedCall } from "./abis.js";
import { ACTION_MIN_DIAL, RISK_REDUCING_ACTIONS, VENUE_MIN_DIAL, compileProfileToPolicy } from "./params.js";
import { DAY_MS, createDbSpendStore, createMemorySpendStore, type SpendStore } from "./spend.js";

export interface PolicyEvent {
  stage: PolicyStage;
  ctx: PolicyContext;
  decision: PolicyDecision;
}

export interface PolicyEngineDeps {
  network: Network;
  /** Current profile, or a loader called per evaluation so profile changes apply immediately. */
  profile: Profile | (() => Promise<Profile>);
  /** The profile of the user a request belongs to (by its take); undefined falls back to `profile`. See policy/user-profile.ts. */
  profileFor?: (ctx: PolicyContext) => Promise<Profile | undefined>;
  db?: Db;
  /** USD normalization of tool amounts (Pyth). Without it only declared `usdValue` can be checked. */
  prices?: PriceSource;
  catalog?: Catalog;
  clock?: Clock;
  /** Audit trail: postTool publishes a TOOL_AUDIT envelope here (never in dry-run). */
  hcs?: HcsPublisher;
  /** EVM addresses (or Hedera IDs) of contracts the agent may call or approve. Omitted: the target allowlist is not enforced. */
  allowedContracts?: readonly string[];
  /** Accounts that may receive funds (vault, owner, operator). Omitted: not enforced for EVM calls; core transfers need approval. */
  allowedRecipients?: readonly string[];
  /** Called for every deny / needs_approval decision and for postTool. Errors are swallowed. */
  notify?: (event: PolicyEvent) => void | Promise<void>;
  /** Oracle ticks older than this are ignored. Default 300 s. */
  maxPriceAgeSec?: number;
  /** Extra calldata decoders for contracts outside the built-in ABIs (e.g. the flash executor); tried when the built-ins do not match. */
  decoders?: readonly ((target: string, calldata: `0x${string}`) => DecodedCall | undefined)[];
  /** Override the spend ledger (tests). */
  spendStore?: SpendStore;
  /** x402 data-purchase caps (N4) on top of the profile's data caps; the lower of the two applies. */
  x402Caps?: { perRequestUsd?: number; perTakeUsd?: number; perDayUsd?: number };
  /** Origins (`https://host`) the agent may pay on. Omitted: any endpoint, within the caps. */
  x402Origins?: readonly string[];
  /** Tokenized-stock gate (N2): without it every stock asset is denied (fail closed). */
  stocks?: StockGate;
  /** Bridge rules (N10): destination recipients must be ours, destinations and amounts capped. Without it every decoded bridge send is denied (fail closed). */
  bridges?: BridgePolicy;
  /** Polymarket rules (N12): budgets, float ceiling, minimum edge, eligibility. Without it every Polymarket context is denied (fail closed). */
  polymarket?: PolymarketPolicyConfig;
  logger?: Logger;
}

export interface PolicyEngineHandle extends PolicyEngine {
  /** Network the engine is bound to (hooks read it to build contexts). */
  readonly network: Network;
  /** The compiled policy currently in force. */
  currentParams(): Promise<PolicyParams>;
  /** USD still available today under perDayUsd. */
  remainingDailyUsd(): Promise<number>;
}

const SWAP_LIKE = new Set(["swap", "exactInput", "bridge"]);
const HEDERA_ID = /^\d+\.\d+\.\d+$/;

interface Verdict {
  blocks: PolicyReason[];
  approvals: PolicyReason[];
  info: PolicyReason[];
  adjusted: JsonObject;
}

const newVerdict = (): Verdict => ({ blocks: [], approvals: [], info: [], adjusted: {} });
const block = (v: Verdict, rule: string, message: string): void => void v.blocks.push({ rule, message, severity: "block" });
const approve = (v: Verdict, rule: string, message: string): void => void v.approvals.push({ rule, message, severity: "warn" });
const note = (v: Verdict, rule: string, message: string): void => void v.info.push({ rule, message, severity: "info" });

function str(params: JsonObject | undefined, key: string): string | undefined {
  const v = params?.[key];
  return typeof v === "string" ? v : undefined;
}
function num(params: JsonObject | undefined, key: string): number | undefined {
  const v = params?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
function strList(params: JsonObject | undefined, key: string): string[] {
  const v = params?.[key];
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

export function createPolicyEngine(deps: PolicyEngineDeps): PolicyEngineHandle {
  const clock = deps.clock ?? systemClock;
  const logger = deps.logger ?? createLogger("policy");
  const maxPriceAgeSec = deps.maxPriceAgeSec ?? 300;
  const store: SpendStore = deps.spendStore ?? (deps.db ? createDbSpendStore(deps.db) : createMemorySpendStore());
  const network = deps.network;

  const allowedContracts = deps.allowedContracts ? toAddressSet(deps.allowedContracts) : undefined;
  const allowedRecipients = deps.allowedRecipients ? toAddressSet(deps.allowedRecipients) : undefined;
  const catalogAssets: readonly CatalogAsset[] = deps.catalog?.assets ?? [];
  const tokenAddressToAsset = new Map<string, CatalogAsset>();
  for (const asset of catalogAssets) {
    const evm = asset.evmAddresses[network];
    const hts = asset.tokenIds[network];
    if (evm) tokenAddressToAsset.set(evm.toLowerCase(), asset);
    if (hts) tokenAddressToAsset.set(hederaIdToEvmAddress(hts).toLowerCase(), asset);
  }

  async function loadProfile(ctx?: PolicyContext): Promise<Profile> {
    // The take's own owner first (N1: an X-originated take belongs to the bound user); the single runtime user is the fallback.
    const own = ctx && deps.profileFor ? await deps.profileFor(ctx) : undefined;
    if (own) return own;
    return typeof deps.profile === "function" ? deps.profile() : deps.profile;
  }

  function findAsset(id: string): CatalogAsset | undefined {
    const upper = id.toUpperCase();
    return catalogAssets.find(
      (a) => a.id.toUpperCase() === upper || (HEDERA_ID.test(id) && a.tokenIds[network] === id),
    );
  }

  /** Catalog key for a raw asset reference (symbol or HTS ID), or the reference itself when unknown. */
  function canonicalAsset(id: string): string {
    return findAsset(id)?.id ?? id;
  }

  async function priceUsd(assetId: string): Promise<number | undefined> {
    if (!deps.prices) return undefined;
    const asset = findAsset(assetId);
    const symbol = (asset?.symbol ?? assetId).toUpperCase();
    try {
      const tick = await deps.prices.latest(`${symbol}/USD`);
      if (clock.now() / 1000 - tick.publishTime > maxPriceAgeSec) return undefined;
      return tick.price;
    } catch {
      return undefined;
    }
  }

  function decimalsOf(assetId: string): number | undefined {
    if (assetId.toUpperCase() === "HBAR") return 8;
    return findAsset(assetId)?.decimals;
  }

  async function usdOfAmount(assetId: string, amount: bigint): Promise<number | undefined> {
    if (amount === 0n) return 0;
    const decimals = decimalsOf(assetId);
    const price = await priceUsd(assetId);
    if (decimals === undefined || price === undefined) return undefined;
    return (Number(amount) / 10 ** decimals) * price;
  }

  interface UsdAssessment {
    usd: number;
    /** A component with an amount could not be priced. */
    unpriced: boolean;
  }

  async function assessUsd(ctx: PolicyContext, decoded: DecodedCall | undefined): Promise<UsdAssessment> {
    const parts: (number | undefined)[] = [];
    const assetIn = str(ctx.params, "assetIn") ?? ctx.assets?.[0];
    const amountIn = str(ctx.params, "amountIn");
    if (assetIn && amountIn && /^\d+$/.test(amountIn)) parts.push(await usdOfAmount(assetIn, BigInt(amountIn)));
    let decodedUsd: number | undefined = 0;
    if (decoded) {
      for (const a of decoded.amountsIn) {
        const asset = tokenAddressToAsset.get(a.token);
        const v = asset ? await usdOfAmount(asset.id, a.amount) : undefined;
        decodedUsd = decodedUsd === undefined || v === undefined ? undefined : decodedUsd + v;
      }
    }
    const value = ctx.tx ? BigInt(ctx.tx.value) : 0n;
    if (value > 0n) {
      const v = await usdOfAmount("HBAR", value);
      decodedUsd = decodedUsd === undefined || v === undefined ? undefined : decodedUsd + v;
    }
    if (decoded || value > 0n) parts.push(decodedUsd);
    const known = parts.filter((p): p is number => p !== undefined);
    const unpriced = parts.some((p) => p === undefined);
    const declared = ctx.usdValue;
    const usd = Math.max(declared ?? 0, ...known);
    return { usd, unpriced: unpriced && declared === undefined };
  }

  function checkAssets(v: Verdict, ctx: PolicyContext, profile: Profile, riskReducing: boolean): void {
    const refs = new Set<string>(ctx.assets ?? []);
    for (const key of ["assetIn", "assetOut", "asset"]) {
      const s = str(ctx.params, key);
      if (s) refs.add(s);
    }
    const exempt = riskReducing && str(ctx.params, "assetIn") ? canonicalAsset(str(ctx.params, "assetIn")!).toUpperCase() : undefined;
    const banned = new Set(profile.bannedAssets.map((a) => a.toUpperCase()));
    for (const ref of refs) {
      const id = canonicalAsset(ref);
      const upper = id.toUpperCase();
      if (banned.has(upper) && upper !== exempt) block(v, "banned_asset", `${id} is banned by the profile`);
      if (deps.catalog) {
        const asset = findAsset(ref);
        if (!asset) block(v, "asset_not_allowed", `${ref} is not in the catalog allowlist`);
        else if (!riskReducing && asset.minRiskDial > profile.riskDial) {
          block(v, "risk_dial", `${asset.id} needs risk dial ${asset.minRiskDial}, profile has ${profile.riskDial}`);
        }
      }
    }
  }

  /** Tokenized stocks (N2): STOCKS_ENABLED + a per-user attestation, else deny. Selling a held stock in a risk-reducing action is exempt. */
  async function checkStocks(v: Verdict, ctx: PolicyContext, profile: Profile, riskReducing: boolean, decoded: DecodedCall | undefined): Promise<void> {
    const refs = new Set<string>(ctx.assets ?? []);
    for (const key of ["assetIn", "assetOut", "asset"]) {
      const s = str(ctx.params, key);
      if (s) refs.add(s);
    }
    const stocks = new Set<string>();
    for (const ref of refs) {
      const asset = findAsset(ref);
      if (asset?.kind === "stock") stocks.add(asset.id);
    }
    for (const t of decoded?.tokens ?? []) {
      const asset = tokenAddressToAsset.get(t);
      if (asset?.kind === "stock") stocks.add(asset.id);
    }
    if (stocks.size === 0) return;
    const assetIn = str(ctx.params, "assetIn");
    const sellingAsset = riskReducing && assetIn ? findAsset(assetIn) : undefined;
    const verdict = await evaluateStockAccess({
      stocks: [...stocks],
      ...(sellingAsset?.kind === "stock" ? { sellingStock: sellingAsset.id } : {}),
      userId: profile.userId,
      gate: deps.stocks,
    });
    if (!verdict.allowed && verdict.rule) block(v, verdict.rule, verdict.message ?? verdict.rule);
  }

  function checkVenue(v: Verdict, ctx: PolicyContext, profile: Profile, policy: PolicyParams, riskReducing: boolean): void {
    if (ctx.venue) {
      if (!venueAvailable(network, ctx.venue)) block(v, "venue_unavailable", `${ctx.venue} is not available on ${network}`);
      else if (!policy.allowedVenues.includes(ctx.venue) && !riskReducing) {
        block(v, "venue_not_allowed", `${ctx.venue} needs risk dial ${VENUE_MIN_DIAL[ctx.venue]}, profile has ${profile.riskDial}`);
      }
    }
    const minDial = ctx.action ? ACTION_MIN_DIAL[ctx.action] : undefined;
    if (minDial !== undefined && profile.riskDial < minDial && !riskReducing) {
      block(v, "risk_dial", `${ctx.action} needs risk dial ${minDial}, profile has ${profile.riskDial}`);
    }
  }

  function checkSlippageAndLeverage(v: Verdict, ctx: PolicyContext, profile: Profile, mutating: boolean, exempt: boolean): void {
    const slippage = ctx.slippageBps ?? num(ctx.params, "slippageBps");
    if (!exempt) {
      if (slippage !== undefined && slippage > profile.caps.maxSlippageBps) {
        block(v, "slippage_cap", `slippage ${slippage} bps exceeds the cap of ${profile.caps.maxSlippageBps} bps`);
      }
      if (slippage === undefined && mutating && ctx.action && SWAP_LIKE.has(ctx.action)) {
        v.adjusted.slippageBps = profile.caps.maxSlippageBps;
        note(v, "slippage_default", `no slippage given; clamped to ${profile.caps.maxSlippageBps} bps`);
      }
      const impact = num(ctx.params, "priceImpactBps");
      if (impact !== undefined && impact > profile.caps.maxPriceImpactBps) {
        block(v, "price_impact_cap", `price impact ${impact} bps exceeds the cap of ${profile.caps.maxPriceImpactBps} bps`);
      }
    }
    const leverage = ctx.leverage ?? num(ctx.params, "leverage");
    if (leverage !== undefined && leverage > profile.maxLeverage) {
      block(v, "leverage_cap", `leverage ${leverage} exceeds the profile maximum of ${profile.maxLeverage}`);
    }
  }

  async function checkCaps(v: Verdict, ctx: PolicyContext, profile: Profile, usd: number, approvalOnly: boolean): Promise<void> {
    if (usd > profile.caps.perTxUsd) block(v, "per_tx_cap", `$${usd.toFixed(2)} exceeds the per-transaction cap of $${profile.caps.perTxUsd}`);
    if (approvalOnly || usd <= 0) return;
    const now = clock.now();
    const day = await store.total({ kinds: ["trade"], sinceMs: now - DAY_MS });
    if (day + usd > profile.caps.perDayUsd) {
      block(v, "daily_cap", `$${usd.toFixed(2)} would take today's spend to $${(day + usd).toFixed(2)}, over the daily cap of $${profile.caps.perDayUsd}`);
    }
    if (ctx.takeId) {
      const take = await store.total({ kinds: ["trade"], takeId: ctx.takeId });
      if (take + usd > profile.caps.perTakeUsd) {
        block(v, "per_take_cap", `$${usd.toFixed(2)} would take this take's spend to $${(take + usd).toFixed(2)}, over the per-take cap of $${profile.caps.perTakeUsd}`);
      }
    }
  }

  function checkTargets(v: Verdict, ctx: PolicyContext, decoded: DecodedCall | undefined): void {
    const tx = ctx.tx;
    if (!tx) return;
    const target = tx.target.toLowerCase();
    if (allowedContracts && !allowedContracts.has(target) && !tokenAddressToAsset.has(target) && !decoded?.targetVerified) {
      block(v, "contract_not_allowed", `target ${tx.target} is not on the contract allowlist`);
    }
    if (!decoded) return;
    if (allowedContracts) {
      for (const c of decoded.contracts) {
        if (!allowedContracts.has(c) && !tokenAddressToAsset.has(c)) block(v, "contract_not_allowed", `${c} (spender or adapter) is not on the contract allowlist`);
      }
    }
    if (allowedRecipients) {
      for (const r of decoded.recipients) {
        if (!allowedRecipients.has(r)) block(v, "recipient_not_allowed", `${r} may not receive funds`);
      }
    }
    if (deps.catalog) {
      for (const t of decoded.tokens) {
        if (!tokenAddressToAsset.has(t) && !(allowedContracts?.has(t) ?? false)) block(v, "token_not_allowed", `token ${t} is not in the catalog allowlist`);
      }
    }
  }

  function checkParamRecipients(v: Verdict, ctx: PolicyContext): void {
    const recipients = strList(ctx.params, "recipients");
    if (recipients.length === 0) return;
    if (!allowedRecipients) {
      approve(v, "recipient_unverified", "transfers to other accounts need owner approval (no recipient allowlist configured)");
      return;
    }
    for (const r of recipients) {
      const addr = HEDERA_ID.test(r) ? hederaIdToEvmAddress(r).toLowerCase() : normAddress(r);
      if (!addr || !(allowedRecipients.has(addr) || allowedRecipients.has(r.toLowerCase()))) {
        block(v, "recipient_not_allowed", `${r} may not receive funds`);
      }
    }
  }

  /**
   * x402 rule (kind 'x402', postNormalize): per-request maximum, per-take data budget and daily cap, each the lower of the profile cap
   * and the X402_* env cap. Spend is read from the ledger (kind 'data', asset `x402.*`), written by recordSpend after a payment.
   * `ctx.usdValue` is the USD value of the payment; without it the rule refuses (fail closed).
   */
  async function checkX402(ctx: PolicyContext, profile: Profile): Promise<Verdict> {
    const v = newVerdict();
    const usd = ctx.usdValue;
    if (usd === undefined || !Number.isFinite(usd)) {
      block(v, "x402_usd_unavailable", "the USD value of this payment is unknown; refusing");
      return v;
    }
    const lowest = (a: number, b: number | undefined): number => (b === undefined ? a : Math.min(a, b));
    const perRequest = lowest(profile.caps.dataPerRequestUsd, deps.x402Caps?.perRequestUsd);
    const perTake = lowest(profile.caps.dataPerTakeUsd, deps.x402Caps?.perTakeUsd);
    const perDay = lowest(profile.caps.dataPerDayUsd, deps.x402Caps?.perDayUsd);
    const fmt = (n: number): string => `$${n.toFixed(4)}`;
    if (usd > perRequest) block(v, "x402_per_request_cap", `${fmt(usd)} exceeds the per-request data cap of ${fmt(perRequest)}`);

    const payTo = str(ctx.params, "payTo");
    if (!payTo || !HEDERA_ID.test(payTo)) block(v, "x402_payee_invalid", "the payee is not a Hedera account id");
    const endpoint = str(ctx.params, "endpoint");
    if (deps.x402Origins) {
      let origin: string | undefined;
      try {
        origin = endpoint ? new URL(endpoint).origin : undefined;
      } catch {
        origin = undefined;
      }
      if (!origin || !deps.x402Origins.includes(origin)) block(v, "x402_endpoint_not_allowed", `${origin ?? endpoint ?? "endpoint"} is not an allowed x402 origin`);
    }

    const base = { kinds: ["data"] as const, assetPrefix: "x402." };
    const day = await store.total({ ...base, sinceMs: clock.now() - DAY_MS });
    if (day + usd > perDay) block(v, "x402_daily_cap", `${fmt(usd)} would take today's data spend to ${fmt(day + usd)}, over the daily cap of ${fmt(perDay)}`);
    if (ctx.takeId) {
      const take = await store.total({ ...base, takeId: ctx.takeId });
      if (take + usd > perTake) block(v, "x402_take_budget", `${fmt(usd)} would take this take's data spend to ${fmt(take + usd)}, over its budget of ${fmt(perTake)}`);
    }
    note(v, "x402", `${fmt(usd)} to ${payTo ?? "?"} for ${endpoint ?? "?"}`);
    return v;
  }

  /** Polymarket gate (N12) for any context that names the venue: enabled, mainnet, risk dial 2+. Exits (sells) are exempt. */
  function checkPolymarketVenue(v: Verdict, ctx: PolicyContext, profile: Profile, riskReducing: boolean): void {
    if (ctx.venue !== "polymarket" || riskReducing) return;
    for (const r of polymarketGateRules({ cfg: deps.polymarket, network, riskDial: profile.riskDial })) block(v, r.rule, r.message);
  }

  /**
   * Polymarket order rule (kind 'polymarket', postNormalize): budgets from the spend ledger (kind trade, asset `poly.*`), float ceiling,
   * minimum edge, Kelly cap, settled float and eligibility. `ctx.usdValue` is the USD cost of the order.
   */
  async function checkPolymarket(ctx: PolicyContext, profile: Profile): Promise<Verdict> {
    const v = newVerdict();
    const base = { kinds: ["trade"] as const, assetPrefix: "poly." };
    const spend = {
      takeUsd: ctx.takeId ? await store.total({ ...base, takeId: ctx.takeId }) : 0,
      dayUsd: await store.total({ ...base, sinceMs: clock.now() - DAY_MS }),
    };
    const rules = await polymarketOrderRules({ cfg: deps.polymarket, network, riskDial: profile.riskDial, params: ctx.params, usdValue: ctx.usdValue, spend });
    for (const r of rules) block(v, r.rule, r.message);
    if (rules.length === 0) note(v, "polymarket", `$${(ctx.usdValue ?? 0).toFixed(2)} order; take spend $${spend.takeUsd.toFixed(2)}, today $${spend.dayUsd.toFixed(2)}`);
    return v;
  }

  function finish(stage: PolicyStage, v: Verdict): PolicyDecision {
    const outcome = v.blocks.length > 0 ? "deny" : v.approvals.length > 0 ? "needs_approval" : "allow";
    const reasons = [...v.blocks, ...v.approvals, ...v.info];
    const decision: PolicyDecision = { stage, outcome, reasons };
    if (Object.keys(v.adjusted).length > 0) decision.adjustedParams = v.adjusted;
    return decision;
  }

  async function runStage(stage: PolicyStage, ctx: PolicyContext): Promise<PolicyDecision> {
    const profile = await loadProfile(ctx);
    const policy = compileProfileToPolicy(profile, network);
    const v = newVerdict();

    if (ctx.network !== network) {
      block(v, "network_binding", `policy is bound to ${network}, request is for ${ctx.network}`);
      return finish(stage, v);
    }
    const descriptor = ctx.toolName ? getToolDescriptor(ctx.toolName) : undefined;
    const exitFlag = ctx.params?.exit === true;
    const riskReducing = exitFlag || (ctx.action !== undefined && RISK_REDUCING_ACTIONS.has(ctx.action));

    if (stage === "postTool") return finish(stage, await postTool(ctx, profile, riskReducing));

    if (stage === "preTool") {
      const access = ctx.toolName ? checkToolAccess(ctx.toolName, network, ctx.phase) : undefined;
      if (ctx.toolName && access && !access.allowed) {
        block(v, access.reason, `${ctx.toolName} is not available (${access.reason}) in phase ${ctx.phase ?? "unspecified"} on ${network}`);
      }
      if (ctx.phase && !policy.allowedPhases.includes(ctx.phase)) block(v, "phase_not_allowed", `phase ${ctx.phase} is not allowed by the profile`);
      checkAssets(v, ctx, profile, riskReducing);
      await checkStocks(v, ctx, profile, riskReducing, undefined);
      checkVenue(v, ctx, profile, policy, riskReducing);
      checkPolymarketVenue(v, ctx, profile, riskReducing);
      const mutating = access ? !access.readOnly : true;
      if (mutating && !riskReducing && ctx.actor === "agent" && profile.autonomyThresholdUsd <= 0) {
        approve(v, "autonomy_level", "the profile does not let the agent act without approval");
      }
      return finish(stage, v);
    }

    // x402 data purchases (N4) have their own rule set: caps, endpoint and payee checks, no trading checks.
    if (stage === "postNormalize" && ctx.params?.kind === "x402") return finish(stage, await checkX402(ctx, profile));
    // Polymarket orders (N12) likewise: their own rule set, never the swap checks.
    if (stage === "postNormalize" && ctx.params?.kind === "polymarket") return finish(stage, await checkPolymarket(ctx, profile));

    // postNormalize and postCore
    const mutating = descriptor ? !descriptor.readOnly : true;
    let decoded: DecodedCall | undefined;
    if (stage === "postCore" && ctx.tx) {
      // Target-specific decoders first (each answers only for its own contract): the built-in table knows `execute(bytes32,address,bytes)`
      // by selector alone, which would hide what a TakeVault call actually spends.
      for (const decode of deps.decoders ?? []) {
        decoded = decode(ctx.tx.target, ctx.tx.calldata as `0x${string}`);
        if (decoded) break;
      }
      decoded ??= decodeCalldata(ctx.tx.target, ctx.tx.calldata as `0x${string}`);
      if (!decoded) {
        approve(v, "unknown_selector", `calldata ${ctx.tx.calldata.slice(0, 10)} is not a known function; approval required`);
      }
    }
    const effectivelyReducing = riskReducing || (decoded?.riskReducing ?? false);
    checkAssets(v, ctx, profile, effectivelyReducing);
    await checkStocks(v, ctx, profile, effectivelyReducing, decoded);
    checkVenue(v, ctx, profile, policy, effectivelyReducing);
    checkPolymarketVenue(v, ctx, profile, effectivelyReducing);
    checkSlippageAndLeverage(v, ctx, profile, mutating, effectivelyReducing);
    checkParamRecipients(v, ctx);
    if (stage === "postCore") checkTargets(v, ctx, decoded);

    const { usd, unpriced } = await assessUsd(ctx, decoded);
    if (stage === "postCore" && decoded?.bridge) {
      for (const r of evaluateBridgeCall(decoded.bridge, deps.bridges, { usd, network })) block(v, r.rule, r.message);
    }
    if (unpriced && mutating && !effectivelyReducing) {
      block(v, "usd_unavailable", "the USD value of this action could not be determined (no fresh oracle price); refusing");
    }
    if (!effectivelyReducing) await checkCaps(v, ctx, profile, usd, decoded?.isApproval ?? false);
    if (
      stage === "postCore" &&
      !effectivelyReducing &&
      !(decoded?.isApproval ?? false) &&
      ctx.actor === "agent" &&
      usd > profile.autonomyThresholdUsd
    ) {
      approve(v, "approval_required", `$${usd.toFixed(2)} is above the autonomy threshold of $${profile.autonomyThresholdUsd}`);
    }
    return finish(stage, v);
  }

  async function postTool(ctx: PolicyContext, profile: Profile, riskReducing: boolean): Promise<Verdict> {
    const v = newVerdict();
    const result = ctx.result;
    const status = str(result, "status");
    const failed = status === "ERROR" || status === "failed" || status === "error";
    const dryRun = result?.dryRun === true;
    const txId = str(result, "txId") ?? str(result, "transactionId");
    let usd = ctx.usdValue ?? 0;
    if (usd === 0) usd = (await assessUsd(ctx, undefined)).usd;
    if (!failed && !dryRun && !riskReducing && usd > 0 && result?.spendRecorded !== true) {
      await store.add({ takeId: ctx.takeId, usd, asset: ctx.assets?.[0] ? canonicalAsset(ctx.assets[0]) : undefined, kind: "trade", txId, tsMs: clock.now() });
    }
    if (deps.hcs && !dryRun) {
      try {
        await deps.hcs.publish(
          buildEnvelope({
            type: "TOOL_AUDIT",
            takeId: ctx.takeId,
            ts: clock.now(),
            refs: txId ? { txs: [txId] } : undefined,
            body: {
              kind: "tool_audit",
              tool: ctx.toolName ?? null,
              venue: ctx.venue ?? null,
              action: ctx.action ?? null,
              outcome: failed ? "error" : "success",
              usd,
              policyVersion: profile.version,
            },
          }),
        );
      } catch (err) {
        logger.warn("policy audit publish failed", { error: err instanceof Error ? err.message : String(err) });
      }
    }
    return v;
  }

  async function notify(stage: PolicyStage, ctx: PolicyContext, decision: PolicyDecision): Promise<void> {
    if (!deps.notify) return;
    try {
      await deps.notify({ stage, ctx, decision });
    } catch (err) {
      logger.warn("policy notify failed", { error: err instanceof Error ? err.message : String(err) });
    }
  }

  return {
    network,
    async evaluate(stage, rawCtx) {
      const parsed = PolicyContextSchema.safeParse(rawCtx);
      if (!parsed.success) {
        const decision: PolicyDecision = {
          stage,
          outcome: "deny",
          reasons: [{ rule: "invalid_context", message: parsed.error.issues.map((i) => i.message).join("; "), severity: "block" }],
        };
        await notify(stage, rawCtx, decision);
        return decision;
      }
      const ctx = parsed.data;
      let decision: PolicyDecision;
      try {
        decision = await runStage(stage, ctx);
      } catch (err) {
        logger.error("policy engine error; denying", { stage, error: err instanceof Error ? err.message : String(err) });
        decision = {
          stage,
          outcome: "deny",
          reasons: [{ rule: "engine_error", message: `policy evaluation failed: ${err instanceof Error ? err.message : String(err)}`, severity: "block" }],
        };
      }
      if (decision.outcome !== "allow" || stage === "postTool") await notify(stage, ctx, decision);
      return decision;
    },

    async recordSpend(record: SpendRecord) {
      const r = SpendRecordSchema.parse(record);
      await store.add({
        takeId: r.takeId,
        usd: r.usd,
        asset: r.asset,
        kind: r.kind,
        txId: r.txId,
        tsMs: r.ts ? Date.parse(r.ts) : clock.now(),
      });
    },

    async currentParams() {
      return compileProfileToPolicy(await loadProfile(), network);
    },

    async remainingDailyUsd() {
      const profile = await loadProfile();
      const spent = await store.total({ kinds: ["trade"], sinceMs: clock.now() - DAY_MS });
      return Math.max(0, profile.caps.perDayUsd - spent);
    },
  };
}

function toAddressSet(values: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const value of values) {
    const addr = HEDERA_ID.test(value) ? hederaIdToEvmAddress(value) : normAddress(value);
    if (addr) out.add(addr.toLowerCase());
  }
  return out;
}
