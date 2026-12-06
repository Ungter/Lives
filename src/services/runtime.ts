// Composition root: builds every collaborator once and wires the lanes together.
//   planner <-> policy engine (each leg dry-evaluated at postNormalize)       executor <-> venue adapters + HCS + policy
//   API <-> thesis / planner / executor / memory / evidence / HCS reader       watcher <-> executor.exitTake + graph events
//   liquidation monitor <-> flash <-> policy + sender
// Everything defaults to dry-run: nothing is sent unless LIVE_TX=1.
import { createApprovalResumer, createApprovalService, createOwnerResolver, createPgApprovalStore, type ApprovalService } from "../approvals/index.js";
import { getCatalog } from "../catalog/index.js";
import { loadEnv, operatorFor, type Env } from "../config/env.js";
import { networkInfo } from "../config/networks.js";
import { createPool, type Db } from "../db/client.js";
import { createExecutor, type ExecutorHandle, type TxSender, createSdkSender } from "../executor/index.js";
import { executeFlash, planFlash, readBonzoState, type FlashDeps } from "../flash/index.js";
import { createHcsPublisherFromEnv } from "../hcs/index.js";
import { createLogger, type Logger } from "../lib/log.js";
import { mirrorClientFor, type MirrorClient } from "../lib/mirror.js";
import { createRpcClient, evmAddressFromPrivateKey, type HederaPublicClient } from "../lib/rpc.js";
import { createLlmClient, createOpenRouterEmbeddings } from "../llm/index.js";
import { createPgGraphEvents, createGraphEvents, type GraphEventHub } from "../agent/evidence/index.js";
import { getProfile, saveProfile } from "../memory/index.js";
import { allowedContractsFromEnv, createPolicyEngine, type PolicyEngineHandle } from "../policy/index.js";
import { createTakeOwnerProfile } from "../policy/user-profile.js";
import type { Clock, Embeddings, HcsPublisher, LlmClient, PriceSource, VenueAdapter } from "../shared/ports.js";
import type { Catalog, Network, Profile } from "../shared/schemas.js";
import type { FlashPort, PolymarketToolPort } from "../tools/index.js";
import { createBonzoAdapter } from "../tools/index.js";
import { createSodaxStockQuoter, stockFeedIds, stockGateFromEnv, withStockPrices } from "../stocks/index.js";
import { withDexPrices } from "./dex-prices.js";
import { endpointOrigins, parseEndpoints } from "../x402/news.js";
import { bridgeContracts, bridgeOptionsFromEnv, bridgePolicyFromEnv, createBridgeDecoders, withBridgeAssets } from "../venues/bridges/index.js";
import { polymarketBaseFromEnv, createPolymarketAdapter, type PolymarketBase, type PolymarketService } from "../polymarket/index.js";
import { getVenueAdapters, saucerSwapAddresses, STADER_MAINNET } from "../venues/index.js";
import { createChainlinkPriceSource, createFallbackPriceSource, createPythPriceSource, pythOptionsFromEnv, type HealthFactorReader } from "../watcher/index.js";
import { vaultContracts, vaultRoutingFromEnv, type VaultRouting } from "../vault/routing.js";
import { createRuleFactoryDecoder } from "../rules/decoder.js";
import { ruleFactoryFromEnv } from "../rules/config.js";
import type { Address } from "viem";
import { createFlashExecutorDecoder, createRuleModuleDecoder, createSaucerSwapPositionDecoder, createStaderDecoder, createTakeVaultDecoder, type CalldataDecoder } from "./decoders.js";

export interface RuntimeOptions {
  env?: Env;
  network?: Network;
  db?: Db;
  mirror?: MirrorClient;
  rpc?: HederaPublicClient;
  llm?: LlmClient;
  embeddings?: Embeddings;
  prices?: PriceSource;
  hcs?: HcsPublisher;
  sender?: TxSender;
  clock?: Clock;
  logger?: Logger;
  /** Single dev user (profile, takes). Default "default". */
  userId?: string;
  /** Bridge graph events through Postgres LISTEN/NOTIFY so separate API and watcher processes see each other. Default true for a pool made here. */
  pgEvents?: boolean;
  /** Catalog asset the takes are funded in. Default: HBAR on testnet (the operator holds HBAR only), USDC on mainnet. */
  fundingAsset?: string;
  /** Extra adapters, appended to the registry (tests). */
  extraAdapters?: readonly VenueAdapter[];
  /** Scheduled-transaction approvals (N7). Default: built over the pool (dry-run unless LIVE_TX=1). */
  approvals?: ApprovalService;
  /** Polymarket base (N12): store, eligibility gate and policy rules. Default: from the env over the pool. */
  polymarket?: PolymarketBase;
}

export type ProfileSavedHook = (saved: Profile, previous: Profile | undefined) => Promise<void>;

export interface Runtime {
  env: Env;
  network: Network;
  userId: string;
  fundingAsset: string;
  db: Db;
  mirror: MirrorClient;
  rpc: HederaPublicClient;
  llm: LlmClient;
  embeddings?: Embeddings;
  prices: PriceSource;
  hcs: HcsPublisher;
  events: GraphEventHub;
  catalog: Catalog;
  venues: VenueAdapter[];
  policy: PolicyEngineHandle;
  executor: ExecutorHandle;
  /** Scheduled-transaction approvals for needs_approval steps (N7). */
  approvals: ApprovalService;
  /** Polymarket (N12): policy rules, eligibility gate and store; `service` is attached by `buildPolymarket` (src/services/polymarket.ts). */
  polymarket: PolymarketBase & { service?: PolymarketService; toolPort?: PolymarketToolPort };
  /** EVM address that sends and receives (the operator's ECDSA alias), when an operator key is configured. */
  account?: string;
  /** TakeVault routing when TAKE_VAULT_<NETWORK> is set (S1). */
  vault?: VaultRouting;
  /** RuleModuleFactory when RULE_FACTORY_<NETWORK> is set next to a vault (S2). */
  ruleFactory?: Address;
  /** Rule modules the policy engine's decoder answers for (S4 reclaim); filled by the schedule keeper. */
  ruleModules?: Set<string>;
  /** The live transaction transport (only used when LIVE_TX=1), when an operator key or an injected sender exists. */
  sender?: TxSender;
  /** Flash client deps (testnet only). */
  flashDeps?: FlashDeps;
  flash?: FlashPort;
  healthFactors?: HealthFactorReader;
  decoders: CalldataDecoder[];
  logger: Logger;
  getProfile(): Promise<Profile>;
  saveProfile(profile: Profile): Promise<Profile>;
  /** Called after every saved profile with the stored profile and the one before it (N8: hard-rule caps -> vault limits). Failures are logged, never thrown. */
  profileHooks: ProfileSavedHook[];
  /** Stops the event bridge and closes the pool when this runtime created it. */
  close(): Promise<void>;
}

/** An LlmClient that fails with a clear message on first use, so services that never call a model start without an API key. */
function lazyLlm(env: Env): LlmClient {
  let client: LlmClient | undefined;
  const get = (): LlmClient => (client ??= createLlmClient({ env }));
  return {
    generateObject: (options) => get().generateObject(options),
    generateText: (options) => get().generateText(options),
  };
}

export async function createRuntime(options: RuntimeOptions = {}): Promise<Runtime> {
  const env = options.env ?? loadEnv();
  const network = options.network ?? env.NETWORK;
  const logger = options.logger ?? createLogger("services");
  const userId = options.userId ?? "default";
  const ownsPool = !options.db;
  const db = options.db ?? createPool(env.DATABASE_URL);
  const mirror = options.mirror ?? mirrorClientFor(env, network);
  const rpc = options.rpc ?? createRpcClient(env, network);
  const llm = options.llm ?? lazyLlm(env);
  const embeddings = options.embeddings ?? (env.OPENROUTER_API_KEY ? createOpenRouterEmbeddings(env) : undefined);
  // Pyth first (streaming, real confidence); Chainlink on Hedera serves the pairs PYTH_API_KEY has no feed or grant for (HBAR/USD).
  const stocksOn = env.STOCKS_ENABLED && network === "mainnet";
  const pythOptions = pythOptionsFromEnv(env);
  const basePrices =
    options.prices ??
    createFallbackPriceSource(
      [
        // Equity feeds (N2) are mapped from the catalog; a key without that grant falls back to SODAX quotes (withStockPrices below).
        createPythPriceSource({ ...pythOptions, ...(stocksOn ? { feedIds: { ...pythOptions.feedIds, ...stockFeedIds(getCatalog(network)) } } : {}), logger: createLogger("pyth") }),
        ...(networkInfo(network).capabilities.oracles.chainlink ? [createChainlinkPriceSource({ network, rpc, logger: createLogger("chainlink") })] : []),
      ],
      { logger: createLogger("prices") },
    );
  const stockPrices: PriceSource =
    options.prices || !stocksOn
      ? basePrices
      : withStockPrices(basePrices, {
          stocks: new Set(getCatalog(network).assets.filter((a) => a.kind === "stock").map((a) => a.id)),
          quote: createSodaxStockQuoter(() => venues.find((v) => v.id === "sodax"), getCatalog(network)),
          clock: options.clock,
          logger: createLogger("stock-prices"),
        });
  // Mainnet SAUCE, HBARX, ... have no Pyth or Chainlink feed: mark them with SaucerSwap quotes so drawdownBelow stays decidable.
  const prices: PriceSource =
    options.prices || network !== "mainnet"
      ? stockPrices
      : withDexPrices(stockPrices, { catalog: getCatalog(network), venues: () => venues, ...(options.clock ? { clock: options.clock } : {}), logger: createLogger("dex-prices") });
  const hcs = options.hcs ?? createHcsPublisherFromEnv(env, { network, db, logger: createLogger("hcs") });
  const catalog = getCatalog(network);

  let events: GraphEventHub;
  let stopEvents: (() => Promise<void>) | undefined;
  if (options.pgEvents ?? ownsPool) {
    const pg = createPgGraphEvents({ pool: db, logger: createLogger("events") });
    events = pg;
    stopEvents = () => pg.stop();
    void pg.ready().catch((err: unknown) => logger.warn("graph event bridge not ready", { err: String(err) }));
  } else {
    events = createGraphEvents();
  }

  const operator = operatorFor(env, network);
  const account = operator ? evmAddressFromPrivateKey(operator.privateKeyHex) : undefined;
  const bridgeOptions = bridgeOptionsFromEnv(env, network);

  const polymarket: Runtime["polymarket"] = options.polymarket ?? polymarketBaseFromEnv(env, network, db);
  const venues = getVenueAdapters(network, {
    env,
    mirror,
    rpc,
    clock: options.clock,
    // Bridge-in (N10): BRIDGE_REMOTE_SIGNER=operator lets the operator's ECDSA key sign the source-chain transaction (LIVE_TX still gates it).
    ...(bridgeOptions ? { bridges: bridgeOptions } : {}),
    extraAdapters: [
      ...(network === "testnet" ? [createBonzoAdapter({ env, catalog })] : []),
      ...(options.extraAdapters ?? []),
      // Polymarket (N12): the plan step's executor, resolved lazily because the service is built after the runtime.
      ...(network === "mainnet" ? [createPolymarketAdapter({ service: () => polymarket.service })] : []),
    ],
  });

  const flashAddress = env.FLASH_EXECUTOR_TESTNET;
  const sender = options.sender ?? (operator ? createSdkSender(env, network, mirror) : undefined);
  const flashDeps: FlashDeps | undefined =
    network === "testnet"
      ? { env, mirror, rpc, db, hcs, prices, logger: createLogger("flash"), clock: options.clock, ...(flashAddress ? { executorAddress: flashAddress } : {}), ...(sender ? { sender } : {}), ...(account ? { operatorAddress: account } : {}) }
      : undefined;

  const saucer = saucerSwapAddresses(env, network);
  const decoders: CalldataDecoder[] = [createStaderDecoder(), createSaucerSwapPositionDecoder(saucer.positionManager)];
  if (flashAddress) decoders.push(createFlashExecutorDecoder(flashAddress));
  // TakeVault (S1): venue legs and exits go through the vault when TAKE_VAULT_<NETWORK> is set; unset changes nothing.
  const vault = vaultRoutingFromEnv(env, network, { rpc });
  if (vault) decoders.push(createTakeVaultDecoder(vault.address, saucer.whbar));
  // Rule modules (S2): the factory that clones a take's on-chain kill conditions; unset changes nothing.
  const ruleFactory = vault ? ruleFactoryFromEnv(env, network) : undefined;
  if (ruleFactory) decoders.push(createRuleFactoryDecoder(ruleFactory));
  // Clones are never allowlisted; the S4 keeper registers the module it is about to reclaim here and the decoder answers for those only.
  const ruleModules = new Set<string>();
  if (ruleFactory) decoders.push(createRuleModuleDecoder(ruleModules));
  // Additional bridges (N10): LayerZero OFT, CCIP router and Axelar ITS sends are decoded and checked for an own-address recipient and caps.
  decoders.push(...createBridgeDecoders(network));
  // Venue contracts the agent may call or approve (the env-derived list covers testnet tokens, Bonzo and the routers named in env).
  const venueContracts = [
    saucer.v1Router,
    saucer.v2Router,
    saucer.positionManager,
    saucer.whbar,
    ...(network === "mainnet" ? [STADER_MAINNET.stakingContractId, STADER_MAINNET.undelegationContractId, STADER_MAINNET.hbarxTokenId] : []),
    ...(flashAddress ? [flashAddress] : []),
    ...(vault ? vaultContracts(vault) : []),
    ...(ruleFactory ? [ruleFactory] : []),
    ...bridgeContracts(network),
  ];

  const policy = createPolicyEngine({
    network,
    profile: () => getProfile(db, userId),
    // A take opened for another (X-bound) user is judged against that user's profile; the runtime user is the fallback (N1).
    profileFor: createTakeOwnerProfile(db, userId),
    db,
    prices,
    // The planner keeps the plain catalog; the policy engine also knows the bridge-only tokens (USDT0, FRNT, ...) so a bridge send is checkable.
    catalog: withBridgeAssets(catalog),
    clock: options.clock,
    hcs,
    bridges: bridgePolicyFromEnv(env, account),
    allowedContracts: allowedContractsFromEnv(env, network, venueContracts),
    // x402 data purchases (N4): env caps on top of the profile's, and only the configured paid endpoints may be paid.
    x402Caps: { perRequestUsd: env.X402_MAX_PER_REQUEST_USD, perTakeUsd: env.X402_TAKE_BUDGET_USD, perDayUsd: env.X402_DAILY_CAP_USD },
    x402Origins: endpointOrigins(parseEndpoints(env.X402_NEWS_ENDPOINTS)),
    // Tokenized stocks (N2): denied unless STOCKS_ENABLED=1 and the user holds a signed jurisdiction attestation.
    stocks: stockGateFromEnv(env, db),
    // Polymarket (N12): budgets, float ceiling, minimum edge and the geoblock gate; without them every Polymarket order is denied.
    polymarket: polymarket.policy,
    ...(account ? { allowedRecipients: [account, ...(operator ? [operator.accountId] : [])] } : {}),
    decoders,
    logger: createLogger("policy"),
  });

  const approvals =
    options.approvals ??
    createApprovalService({
      env,
      network,
      store: createPgApprovalStore(db),
      hcs,
      mirror,
      ...(options.clock ? { clock: options.clock } : {}),
      ownerOf: createOwnerResolver(db, env, network),
      logger: createLogger("approvals"),
    });

  // The planner dry-evaluates every leg against this same engine (see planner deps in ./api.ts), and the executor gates every step with it.
  const executor = createExecutor({
    approvals: approvals.forExecutor(),
    env,
    network,
    db,
    venues,
    policy,
    hcs,
    mirror,
    rpc,
    events,
    prices,
    catalog: withBridgeAssets(catalog),
    ...(account ? { account } : {}),
    ...(sender ? { sender } : {}),
    ...(vault ? { vault } : {}),
    clock: options.clock,
    // Dependent steps cannot be simulated honestly in a dry run (earlier steps are not sent); live runs stay strict.
    dryRunDependentReverts: true,
    logger: createLogger("executor"),
  });

  // Once an approval resolved, `sync` (cron / CLI / POST /approvals/sync) resumes the take's plan through this executor.
  approvals.setResumer(createApprovalResumer({ executor, logger: createLogger("approvals") }));

  const flash: FlashPort | undefined = flashDeps
    ? {
        planFlash: (request) => planFlash(flashDeps, request),
        executeFlash: (plan, opts) => executeFlash(flashDeps, plan, opts),
      }
    : undefined;

  const healthFactors: HealthFactorReader | undefined =
    flashDeps && account
      ? {
          async read() {
            const state = await readBonzoState(flashDeps, account);
            return state.healthFactor;
          },
        }
      : undefined;

  const profileHooks: ProfileSavedHook[] = [];

  return {
    env,
    network,
    userId,
    fundingAsset: options.fundingAsset ?? (network === "testnet" ? "HBAR" : "USDC"),
    db,
    mirror,
    rpc,
    llm,
    ...(embeddings ? { embeddings } : {}),
    prices,
    hcs,
    events,
    catalog,
    venues,
    policy,
    executor,
    approvals,
    polymarket,
    ...(account ? { account } : {}),
    ...(vault ? { vault } : {}),
    ...(ruleFactory ? { ruleFactory, ruleModules } : {}),
    ...(sender ? { sender } : {}),
    ...(flashDeps ? { flashDeps } : {}),
    ...(flash ? { flash } : {}),
    ...(healthFactors ? { healthFactors } : {}),
    decoders,
    logger,
    getProfile: () => getProfile(db, userId),
    profileHooks,
    saveProfile: async (profile) => {
      const previous = profileHooks.length > 0 ? await getProfile(db, userId).catch(() => undefined) : undefined;
      const saved = await saveProfile(db, profile);
      for (const hook of profileHooks) {
        await hook(saved, previous).catch((err: unknown) => logger.warn("profile hook failed", { error: err instanceof Error ? err.message : String(err) }));
      }
      return saved;
    },
    async close() {
      await stopEvents?.().catch(() => undefined);
      if (ownsPool) await db.end().catch(() => undefined);
    },
  };
}
