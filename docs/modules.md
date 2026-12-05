# Module contract

The shared contract for the Must-have tier (M1–M11, PROPOSAL.md §12). Lanes reach each other **only** through
`src/shared/schemas.ts` (zod schemas and types), `src/shared/ports.ts` (interfaces) and the entry modules
(`index.ts`) listed below. Extend these files; never break a signature. Written by the foundation node.

## 1. Ground rules

- **Dry-run first.** Anything that sends a Hedera transaction (HCS submit, swap, vault call, flash run, x402 payment,
  topic creation) must run only when `env.LIVE_TX` is true (`LIVE_TX=1`), and take an explicit `dryRun` default of `true`.
  Dry-run simulates (mirror `/contracts/call`, quotes) and logs; it never sends. Tests never send.
- **Config** comes from `loadEnv()` (`src/config/env.ts`), which loads `.env` once and caches. In tests use `parseEnv({...})`.
  Never log values; `registerSecrets` makes `lib/log.ts` mask key material by value. `.env` is never committed.
- **Network capability matrix** (`src/config/networks.ts`, PROPOSAL §11): `venueAvailable(network, venue)`, `venuesOn(network)`,
  `resolveNetwork(env, network)` for RPC/mirror URLs. Stader testnet, Supra and mainnet ERC-8004 are `false` (unverified).
- **Units** (`src/lib/rpc.ts`, PROPOSAL §10): `TxRequest.value` and every `*Tinybar` value is **tinybars (8 dp)**; JSON-RPC sends
  need weibar (`tinybarToWeibar`, ×10^10); WHBAR is 8 dp (`parseWhbar`/`formatWhbar`). Token amounts in schemas are
  `Amount` = non-negative integer **strings in base units** (no floats, no bigint in JSON).
- **IDs** (`src/shared/ids.ts`): `makeTakeId(seed)` = `0x`+sha256 (bytes32); X takes seed with `takeSeedForPost(postId)` so a retried
  mention maps to the same take. `idempotencyKey(takeId, stepId)` = `"<takeId>:<stepId>"` for `executions.idempotency_key`.
- **Hashing** (`src/lib/hash.ts`): `hashJson(v)` = `"sha256:<hex>"` over canonical JSON (sorted keys, no whitespace). Use it for
  thesis/plan/graph/policy hashes so anyone can recompute them from HCS.
- **Hedera long-zero vs real addresses:** `hederaIdToEvmAddress("0.0.N")` gives the long-zero address, valid as a call target. Contracts
  created via CREATE2/proxies also have a different "real" EVM address (e.g. Bonzo pool `0.0.4999355` = `0xf67d…EbC2`), and event
  `address` fields show the real one. Resolve through the mirror node (`/contracts/{id}` → `evm_address`) when you need to match logs.
- **Tests:** vitest, colocated `*.test.ts`; fast-check for property tests. DB tests use `createTestDb()` (`src/db/testing.ts`): an
  isolated, migrated schema on the local Postgres, or `undefined` when unreachable, so `describe.skipIf(!db)` skips cleanly. Live
  read-only tests are gated by `LIVE_READ=1`. LLM calls in tests use `createMockLlm`; embeddings use `createFakeEmbeddings`; HCS uses
  `createMockHcsPublisher`; time uses `createManualClock`.
- **Typecheck:** `npx tsc -p tsconfig.json` (strict, NodeNext: import with `.js` suffixes). **zod is 3.25.x**
  (`import { z } from "zod"`) because HAK v4, the AI SDK and the plugins peer on it.

## 2. Ownership

| Path | Owner | Notes |
|---|---|---|
| package.json, package-lock.json, tsconfig.json, vitest.config.ts, env.example, .gitignore, scripts/dev/ | foundation (later integrate/fix) | |
| src/config, src/shared, src/db, src/hcs, src/llm, src/lib, docs/modules.md | foundation | **shared files: ask via "Needs from others", do not edit** |
| src/catalog, src/venues (saucerswap, stader, sodax, index.ts), src/agent/thesis, src/agent/planner | lane A (M2, M3) | |
| src/policy, src/tools, src/executor, src/router | lane B (M4, M5) | |
| src/watcher (except liquidation), src/agent/evidence, src/memory | lane C (M7, M8 backend, M9) | |
| contracts/, .gitmodules, src/flash, src/watcher/liquidation | lane D (M11) | |
| src/api, web/ | lane E (M1, M8 UI) | web/ is its own npm package |
| src/services, scripts/demo, README.md, docs/ (other than modules.md) | integrate | `src/services/dev.ts` is the `npm run dev` entry |

Each lane directory started as a **stub** that throws `not implemented: <lane>`. Replace the stub body; keep the exported names and
signatures below (adding optional fields/params is fine).

## 3. Shared building blocks (foundation, done)

| Module | Exports (see file for details) |
|---|---|
| `src/shared/schemas.ts` | `NetworkSchema`, `AssetIdSchema`, `RiskDialSchema`, `ThesisSchema`, `KillConditionSchema`, `ExposureSchema`, `ProfileSchema`/`defaultProfile`, `CapsSchema`, `LegSchema`, `ExitRouteSchema`, `PlanSchema`/`PlanStepSchema`, `BasketPlanSchema`, `TakeSchema`/`TakeStatusSchema`, `GraphNodeSchema`, `GraphOpSchema`, `GraphEventSchema`, `HcsEnvelopeSchema`/`HcsMessageTypeSchema`, `PolicyStageSchema`/`PolicyDecisionSchema`/`PolicyContextSchema`, `QuoteSchema`, `TxRequestSchema`, `PriceTickSchema`, `KillSnapshotSchema`/`KillEvaluationSchema`, memory, flash and execution schemas, plus the lane input types |
| `src/shared/ports.ts` | `LlmClient`, `VenueAdapter`, `PolicyEngine`, `ExecutorPort`, `HcsPublisher`, `PriceSource`, `Embeddings`, `GraphEvents`, `Clock`, `Stoppable`, `Unsubscribe` |
| `src/config/env.ts` | `loadEnv`, `parseEnv`, `resetEnvCache`, `operatorFor`, `requireOperator`, `borrowerFor`, `envPresence`, `EnvError` |
| `src/config/networks.ts` | `NETWORKS`, `networkInfo`, `chainIdFor`, `venueAvailable`, `venuesOn`, `resolveNetwork` |
| `src/lib/hash.ts` | `canonicalJson`, `hashJson`, `hashBytes`, `sha256Hex` |
| `src/lib/http.ts` | `fetchWithRetry`, `fetchJson` (zod `schema` option), `fetchText`, `HttpError`, `HttpTimeoutError` |
| `src/lib/mirror.ts` | `createMirrorClient(baseUrl)` / `mirrorClientFor(env, network)`: `getAccount`, `getTokenBalance`, `getToken`, `getTopic`, `getContractLogs` (paginated), `getTopicMessages` (paginated, base64-decoded), `getTransaction`, `callContract` (POST `/contracts/call`, `estimate`, returns `{ok:false,error,detail,revertData}` on reverts) |
| `src/lib/rpc.ts` | `createRpcClient(env, network)` (viem public client), `hederaIdToEvmAddress`, `evmAddressToHederaId`, `toEvmAddress`, `isLongZeroAddress`, `evmAddressFromPrivateKey`, `tinybarToWeibar`, `weibarToTinybar`, `hbarToTinybar`, `tinybarToHbar`, `parseWhbar`, `formatWhbar`, `parseUnitsString`, `formatUnitsString` |
| `src/lib/hedera.ts` | `createHederaClient(env, network)` → `{client, accountId, privateKey}` (`@hiero-ledger/sdk`, ECDSA), `tryCreateHederaClient`, `parseEcdsaKey` |
| `src/lib/log.ts` | `createLogger(scope)`, `log`, `redact`, `redactString`, `registerSecrets` (silent under vitest unless `LOG_LEVEL` is set) |
| `src/lib/clock.ts` | `systemClock`, `createManualClock` |
| `src/db/client.ts` | `getPool`, `createPool`, `closePool`, `withTransaction`, `isDatabaseReachable`, `vectorToSql`/`vectorFromSql` (pgvector literal for `$n::vector`) |
| `src/db/migrate.ts` | `migrate(pool)`; `npm run db:migrate` applies `src/db/migrations/*.sql` (add `002_*.sql` for new tables; never edit `001_init.sql`) |
| `src/db/testing.ts` | `createTestDb()` → `{pool, schema, drop()}` or `undefined` |
| `src/hcs/*` (M6) | `buildEnvelope`, `serializeEnvelope`, `envelopeHash`, `parseEnvelope`, `verifyHashes`, `createHcsPublisher`, `createHcsPublisherFromEnv(env, {db})`, `createSdkTransport`, `readTopicTimeline`, `reassemble`, `createMockHcsPublisher` |
| `src/llm/*` | `agentModel`, `smallModel`, `createLlmClient`, `createMockLlm`, `createOpenRouterEmbeddings`, `createFakeEmbeddings` |

### 3.1 Postgres (`001_init.sql`)

Every PROPOSAL §8 table exists: `users, profiles, vaults, takes, theses, kill_conditions, legs, executions (unique idempotency_key),
rule_modules, flash_runs, bonzo_positions, poly_orders, bridge_transfers, graph_nodes, graph_ops, history_turns,
memories (embedding vector(1536) + HNSW cosine index, generated tsv + GIN), memory_diffs, skills, mentions (unique post_id),
x402_payments, hcs_messages`. Support tables: `conviction_history`, `spend_records` (policy spend tracking), `watcher_state`
(poller cursors), `schema_migrations`. `takes.id` is the bytes32 hex string (`0x`+64 hex). `hcs_messages.dry_run` rows carry synthetic
sequence numbers and are excluded from the `(topic, seq)` unique index. Money columns are `numeric` (strings in node-pg). To add a table
or column, add `src/db/migrations/002_<name>.sql` (foundation owns the directory; send the SQL in "Needs from others" or, for a lane's
own tables, put it in a new numbered file and tell integrate).

### 3.2 HCS (M6): publisher semantics

- `publish(envelope, {topicId?})` routes: explicit `topicId` → the take's topic (`takes.hcs_topic`, set by `createTakeTopic`) → agent
  topic `HCS_AGENT_TOPIC_ID` (envelopes without `takeId`). A `takeId` with no known topic throws `HcsRouteError`.
- Messages are canonical JSON (`serializeEnvelope`), chunked by the SDK above 1,024 B (max 20 chunks, `EnvelopeTooLargeError` beyond;
  put big payloads off-chain and publish `hashes`). Every publish inserts an `hcs_messages` row (when `db` is given).
- Dry-run (default): `topicId` from `syntheticTopicId(takeId)` (`0.0.9xxxxxxxxx`), `seq` = `9_000_000 + n`, `dryRun: true`, the envelope is logged.
- Body conventions (not enforced by schema): `LEG_EXECUTED` body `{stepId, legId?, status: "settled"|"failed"|"partial", txId?, amounts?}` (a saga
  `partial` state is recorded here); `EXIT` body `{reason, source: "agent"|"owner"|"rule", txIds?}`; `FLASH_EXECUTED` body
  `{strategy, amounts, premium, hfBefore, hfAfter, profit?}`; `EVIDENCE`/`CONVICTION` carry `hashes.graph`.
- New types (S/N tiers): `SKEPTIC_REVIEW` body `{verdict: "agree"|"disagree"|"fade", confidence, reasons: string[], counterThesisHash?}`;
  `APPROVAL_REQUESTED` body `{approvalId, kind, summary, amountUsd?, expiresAt}`; `APPROVAL_RESOLVED` body `{approvalId, outcome: "approved"|"rejected"|"expired", by}`;
  `REPUTATION` body `{registry, agentId, score, basis: "take_closed"|"feedback", takeId?}`; `SKILL_SAVED` body `{skillId, name, version}` with `hashes.skill`;
  `SCHEDULE_ARMED` body `{jobName, trigger: "interval"|"daily"|"rule", everyMs?, dailyAtUtcHour?, ruleModule?}`; `X_REPLY` body `{tweetId, inReplyTo, posted: boolean, textHash}` (text off-chain).
- HAK's `HcsAuditTrailHook` **sends transactions directly** with its own client and ignores `LIVE_TX`. Do not use it as is; write a hook
  that calls `HcsPublisher.publish` instead (§6).

## 4. Entry-point signatures (stubs now; lanes implement)

All types are in `src/shared/schemas.ts` unless noted. `Deps` types live next to the function in the lane's `index.ts`.

### Lane A

- `src/catalog/index.ts`
  - `getCatalog(network: Network): Catalog` — fixed allowlist (`CatalogAsset`: id, symbol, kind, decimals, `tokenIds` per network,
    `pythFeedId`, `venues`, `minRiskDial`). Omits assets/venues absent on the network (§11). Testnet must include HBAR, WHBAR, SAUCE, USDC (`0.0.5449`); mainnet HBAR, USDC (`0.0.456858`), HBARX, SAUCE.
  - `searchCatalog(network: Network, query: string, limit = 8): CatalogAsset[]` — keyword (BM25-style), not embeddings.
- `src/venues/index.ts` — `getVenueAdapters(network: Network, deps: VenueDeps): VenueAdapter[]` (`VenueDeps = {env, mirror?, rpc?, fetchImpl?}`).
  Returns saucerswap_v1/v2, stader, sodax (and bonzo when lane B/D provide it) for venues available on `network`.
  - `VenueAdapter` (ports.ts): `id`, `networks`, `actions`, `executionKind: "evm" | "asyncIntent"`, `quote(QuoteRequest): Promise<Quote>`,
    `buildTx(BuildTxRequest): Promise<TxRequest>` (pure encoding `{target, calldata, value in tinybars}`), `exitRoute(leg, network): Promise<ExitRoute>`,
    optional `intent.submit/status` for async venues (SODAX).
- `src/agent/thesis/index.ts` — `compileThesis(input: CompileThesisInput, deps: {llm, catalog, clock?}): Promise<ThesisResult>`:
  `{ok:true, thesis}` | `{ok:false, needsClarification:{questions}}` | `{ok:false, rejected:{reason}}`. Validates with `ThesisSchema` (retry then reject),
  catalog-only assets, ≥1 kill condition, bearish inversion, default `timeAfter(horizon)` + `drawdownBelow(profile.maxDrawdownBps)`.
- `src/agent/planner/index.ts` — `planBasket(input: PlanBasketInput, deps: {llm, catalog, venues, clock?}): Promise<BasketPlan>` = `{plan: Plan, legs: Leg[]}`.
  Deterministic weight normalizer (`profile.caps.maxLegWeight/maxVenueWeight`, reserve), risk-dial instrument gating, `exitRoute` on every leg, step
  `idempotencyKey = idempotencyKey(takeId, stepId)`, EVM steps `requiresSimulation: true`.

### Lane B

- `src/policy/index.ts`
  - `createPolicyEngine(deps: {network, profile | () => Promise<Profile>, db?, prices?, catalog?, clock?}): PolicyEngine`
    - `evaluate(stage: PolicyStage, ctx: PolicyContext): Promise<PolicyDecision>` — stages `preTool | postNormalize | postCore | postTool`; returns
      `{stage, outcome: "allow"|"deny"|"needs_approval", reasons, adjustedParams?}`; never throws for a rule violation.
    - `recordSpend(record: SpendRecord): Promise<void>` — writes `spend_records`.
  - `createHakHooks(engine: PolicyEngine, options?: {relevantTools?, hcsTopicId?}): AbstractHook[]` — HAK v4 hooks for `Context.hooks` (§6).
  - `compileProfileToPolicy(profile: Profile, network: Network): PolicyParams` — pure; `hash` is `hashJson` of the params, published as `POLICY_SET`.
- `src/executor/index.ts` — `createExecutor(deps: ExecutorDeps): ExecutorPort`; `ExecutorDeps = {env, network, db, venues, policy, hcs, mirror, rpc?, events?, clock?, logger?}`.
  - `ExecutorPort.executePlan(takeId, plan, {dryRun?, signal?, resume?}): Promise<ExecutionReport>` — DAG order, simulate every `evm` step first
    (`mirror.callContract({estimate:true})`; the `from` account must be funded, HIP-1217), insert `executions` row by `idempotency_key` before sending,
    compensate on failure, publish `LEG_EXECUTED` (+ `PLAN`/`TAKE_OPENED`), set take status `open`/`partial`. `dryRun` defaults to `!env.LIVE_TX`.
  - `exitTake(takeId, reason, source: "agent"|"owner"|"rule"): Promise<ExecutionReport>` — unwinds via committed exit routes, publishes `EXIT`.
  - `status(takeId): Promise<TakeStatusReport>`.
- `src/router/index.ts` — `toolsForPhase(phase: ToolPhase, network: Network): ToolDescriptor[]` (§6.6 phase table; filtered by `venueAvailable`).
- `src/tools/` — lane B's registry of custom `BaseTool` plugins (saucerswap, stader, sodax, bonzo, vault). No stub; export whatever `router` needs.

### Lane C

- `src/watcher/index.ts`
  - `startWatcher(deps: {network, db, prices: PriceSource, executor: ExecutorPort, hcs, mirror?, events?, clock?, logger?}): Stoppable`
  - `evaluateKillConditions(conditions: readonly KillCondition[], snapshot: KillSnapshot): KillEvaluation[]` — pure. Stale/missing input ⇒ `decidable:false`, never `triggered`.
    `priceCross` uses `snapshot.prices[pair]` only if `now - publishTime <= maxPriceAgeSec`.
- `src/agent/evidence/index.ts`
  - `parseGraphOps(modelOutput: string): GraphOp[]` (from `<graph>` JSON in the model's own output; drop invalid ops),
    `sanitizeUntrusted(text: string): string` (strip `<graph>`/`<node` markup),
    `applyGraphOps(state: GraphState, ops): {state, applied, rejected}` (pure), `scoreConviction(previous, inputs: ConvictionInput[], k?): number`
    (clamped 0..1; weight table per `FindingSourceType`), `decideAction(conviction, profile): ActionDecision`, `createGraphEvents(): GraphEvents`.
- `src/memory/index.ts` — `getProfile(db, userId): Promise<Profile>` (default profile when none), `saveProfile(db, profile): Promise<Profile>`,
  `remember(deps: {db, embeddings, clock?}, input: MemoryInput): Promise<Memory>`, `retrieve(deps, query: RetrieveQuery): Promise<ScoredMemory[]>`
  (hybrid score, `valid_to IS NULL`, parts exposed). Embeddings from `Embeddings` (1536 dims); tests use `createFakeEmbeddings`.

### Lane D

- `src/flash/index.ts` (testnet only; `FlashDeps = {env, mirror, rpc, db?, hcs?, policy?, prices?, logger?}`)
  - `readBonzoState(deps, account: string): Promise<BonzoAccountState>`; `planFlash(deps, request: FlashRequest): Promise<FlashPlan>`;
    `executeFlash(deps, plan: FlashPlan, {dryRun?}): Promise<FlashRun>` (dry-run unless `LIVE_TX=1`; records `flash_runs`, publishes `FLASH_EXECUTED`).
- `src/watcher/liquidation/index.ts` — `startLiquidationMonitor(deps: {flash, db, mirror, prices, minProfit, clock?, logger?}): Stoppable`.
- Bonzo env: `BONZO_LENDING_POOL_TESTNET`, `BONZO_ADDRESSES_PROVIDER_TESTNET`, `BONZO_DATA_PROVIDER_TESTNET` accept 0x addresses or Hedera IDs (`toEvmAddress`).

### Lane E

- `src/api/index.ts` — `createApi(deps: ApiDeps): Hono`, `startApi(deps, {port?}): Promise<{port, stop()}>`;
  `ApiDeps = {env, db, executor, events: GraphEvents, hcs, llm, mirror, logger?}` (extend as needed; integrate wires it in `src/services`).

## 5. Ports (summary)

`LlmClient.generateObject({schema, system, prompt, tier?: "agent"|"small", maxRetries?})` validates with zod and retries with the error fed back,
else throws `LlmSchemaError`. `generateText(...)`. `HcsPublisher.createTakeTopic(takeId)`, `.publish(envelope, {topicId?}) → {topicId, seq, dryRun}`.
`PriceSource.latest(pair) → PriceTick {price, confidence, publishTime (unix s), source}`, `.subscribe(pairs, onTick, onError?) → Unsubscribe`.
`GraphEvents.publish/subscribe(takeId, handler)/replay?`. `Clock {now() ms, sleep(ms, signal?)}`. `Embeddings {dimensions, embed(texts)}`.
`PolicyEngine`, `ExecutorPort`, `VenueAdapter` as above. Implementations of `PriceSource` (Pyth Hermes, `@pythnetwork/hermes-client`) belong to
lane C (watcher) — the port is shared; a mock is trivial to write in tests.

## 6. Hedera Agent Kit v4 API notes (for lane B)

Installed: `@hashgraph/hedera-agent-kit@4.1.0` (npm latest is 4.2.0; the lockfile resolved 4.1.0), `@hashgraph/hedera-agent-kit-ai-sdk@2.0.0`,
peer `@hiero-ledger/sdk`. Subpath exports: `/plugins` (core plugins), `/hooks`, `/policies`. Typings: `dist/esm/*.d.mts`
(`configuration-*.d.mts` has `BaseTool`, hooks params, `Context`, `AgentMode`).

- **`Context`** `{ accountId?, accountPublicKey?, mode?: AgentMode, transactionStrategy?, mirrornodeService?, hooks?: AbstractHook[] }`;
  `Configuration` `{ tools?: string[], plugins?: Plugin[], context?: Context }`. `AgentMode`: `AUTONOMOUS` ("autonomous"), `RETURN_BYTES`, `CUSTOM_EXECUTE_TX`,
  `CUSTOM_RETURN_BYTES`. `Plugin = { name, version?, description?, tools: (context) => Tool[] }`.
- **AI SDK toolkit:** `new HederaAIToolkit({ client, configuration })` (from `@hashgraph/hedera-agent-kit-ai-sdk`); `.getTools()` returns
  `{ [name]: AI-SDK Tool & { toolType } }` ready for `generateText({ tools })`. Our custom plugins go in `configuration.plugins`.
- **`BaseTool<TParams, TNormalised>`** (abstract): `method` (the string hooks match on), `name`, `description`, `parameters: z.ZodObject`,
  `normalizeParams(params, context, client)`, `coreAction(normalised, context, client)` (builds the tx/result; for transaction tools it forms
  the `Transaction` without sending), optional `shouldSecondaryAction(coreResult, context)` and `secondaryAction(coreResult, client, context)`
  (sends via the mode's strategy: `handleTransaction`/`ExecuteStrategy`/`ReturnBytesStrategy`), `outputParser`, `toolType: "query"|"transaction"|"other"`.
  `BaseTransactionTool`/`BaseQueryTool` set `toolType`. **Execution order in `execute()`**: `preToolExecutionHook({context, rawParams, client, toolType})`
  → `normalizeParams` → `postParamsNormalizationHook({…, normalisedParams})` → `coreAction` → `postCoreActionHook({…, coreActionResult})`
  → `secondaryAction` (if `shouldSecondaryAction`) → `postToolExecutionHook({…, toolResult})`. Any throw is caught by `handleError`, which returns
  `{raw:{status:"ERROR", error}, humanMessage}` — a blocked tool **returns an error result, it does not throw to the caller**.
- **Hooks:** subclass `AbstractHook` (`name`, `description?`, `relevantTools: string[]`; `"*"` matches every tool). Override
  `preToolExecutionHook`, `postParamsNormalizationHook`, `postCoreActionHook`, `postToolExecutionHook`, each `(params, method)`; always begin with
  `if (!this.appliesToMethod(method)) return;`. Hooks are invoked in `context.hooks` order. Mapping to PROPOSAL §6.5 stages: pre-tool = `preTool`,
  post-parameter-normalization = `postNormalize`, post-core-action (tx formed, not sent) = `postCore`, post-tool = `postTool`.
- **Policies:** `AbstractPolicy extends AbstractHook` (`@hashgraph/hedera-agent-kit` root export): implement `shouldBlockPreToolExecution`,
  `shouldBlockPostParamsNormalization`, `shouldBlockPostCoreAction`, `shouldBlockPostSecondaryAction` (return `true` to block; may be async). A block
  throws `Action <method> blocked by policy: <name>`. Built-ins in `/policies`: `RejectToolPolicy(tools)`, `MaxRecipientsPolicy(max, tools?, strategies?)`.
  Normalised HBAR amounts can be `Hbar | Long | number | string`; do not compare with `>` directly.
- **Adapter plan for `createHakHooks`:** one `AbstractPolicy` subclass per stage that builds a `PolicyContext` from the hook params
  (`rawParams`/`normalisedParams`/decoded tx) and calls `engine.evaluate(stage, ctx)`; `deny` ⇒ return `true`; `needs_approval` ⇒ block and surface a schedule
  (approval flow is nice-to-have N7). A post-tool `AbstractHook` calls `engine.recordSpend` and publishes through **our** `HcsPublisher`.
- **`HcsAuditTrailHook(relevantTools, hcsTopicId, loggingClient?)`** (`/hooks`) posts audit messages with `TopicMessageSubmitTransaction` itself, ignores
  `LIVE_TX`, and throws in `RETURN_BYTES` modes. Use it only when `LIVE_TX=1`; for dry-run/mocked flows use a custom post-tool hook over `HcsPublisher`.
  `HolAuditTrailHook` is the HOL-standard variant (not needed).
- **Core tool names** (`/plugins`, `core*PluginToolNames`): account `transfer_hbar_tool, create_account_tool, sign_schedule_transaction_tool, schedule_delete_tool, …`;
  token `associate_token_tool, dissociate_token_tool, transfer_fungible_token_tool, airdrop_fungible_token_tool, …`;
  consensus `create_topic_tool, submit_topic_message_tool, …`; queries `get_hbar_balance_query_tool, get_account_token_balances_query_tool,
  get_topic_messages_query_tool, get_transaction_record_query_tool, get_exchange_rate_tool, get_contract_info_query_tool, …`.
- **`hak-saucerswap-plugin@2.1.1`** is a v4 plugin (`saucerswapPlugin`, `saucerswapPluginToolNames`): `saucerswap_get_swap_quote, saucerswap_swap_tokens, saucerswap_get_pools,
  saucerswap_add_liquidity, saucerswap_remove_liquidity, saucerswap_get_farms`; tool classes extend `BaseTool`, so hooks/policies apply. Its
  `SAUCERSWAP_TESTNET` constants match handoff.md (router `0.0.19264`, V2 `0.0.1414040`, WHBAR `0.0.15058`, SAUCE `0.0.1183558`).
- **`@bonzofinancelabs/hak-bonzo-plugin@1.0.1` is a v3-era plugin**: its tools are plain `Tool` objects (`method, name, description, parameters, execute`),
  not `BaseTool`s, and it pulls in the deprecated `hedera-agent-kit@3.x` and `@hashgraph/sdk`. Tools: `bonzo_market_data_tool, approve_erc20_tool,
  bonzo_deposit_tool, bonzo_withdraw_tool, bonzo_borrow_tool, bonzo_repay_tool`. Hooks do **not** run on them. Lane B must wrap them (a `BaseTool`
  whose `coreAction` delegates to the ABI/encoding) or reimplement on `BaseTool`; do not register the raw plugin in the agent's toolkit.

## 7. Libraries and substitutions

| Planned | Installed | Note |
|---|---|---|
| ai, @ai-sdk/anthropic | `ai@7.1.0`, `@ai-sdk/anthropic@4.0.114` | `generateObject` is deprecated in AI SDK 7; `createLlmClient` uses `generateText` with `Output.object({schema})` and passes `providerOptions.anthropic.effort` |
| zod | `zod@3.25.76` | zod 3, not 4: HAK v4 (pins 3.25.76), the AI SDK and plugins resolve to it |
| @hashgraph/hedera-agent-kit (v4) | `4.1.0` | lockfile resolved 4.1.0 although 4.2.0 is on npm |
| @hashgraph/hedera-agent-kit-ai-sdk | `2.0.0` | |
| SaucerSwap HAK plugin | `hak-saucerswap-plugin@2.1.1` | exact npm name verified; v4-compatible |
| @bonzofinancelabs/hak-bonzo-plugin | `1.0.1` | installed as listed but **v3-style** (see §6); expect lane B to wrap or reimplement |
| @sodax/sdk | `2.3.0` | |
| viem | `2.58.8` | `viem/chains` has `hedera` (295) and `hederaTestnet` (296) |
| @pythnetwork/hermes-client | `3.1.0` | |
| pg, pgvector, pg-boss | `8.23.1`, `0.3.1`, `12.41.0` | `pgvector` is installed but the code uses `vectorToSql` literals, not its type registration |
| hono, @hono/node-server | `4.13.23`, `2.1.11` | |
| vitest, fast-check, @types/pg | `5.1.2`, `4.11.0`, `8.23.1` | |
| @hiero-ledger/sdk | `2.91.0` | the Hedera SDK; `@hashgraph/sdk` is only present via the Bonzo plugin |

`npm install` blocks dependency install scripts (npm 12 `allowScripts`): esbuild/protobufjs/secp256k1 postinstalls do not run; tsx and vitest work
because esbuild ships platform binaries as optional packages.

## 8. Scripts

`npm run typecheck`, `test`, `db:migrate`, `contracts:build|test|halmos` (run `forge`/`halmos` in `contracts/` through `scripts/dev/with-foundry.mjs`, which
prepends `%USERPROFILE%\.foundry\bin` and `~/.local/bin` to PATH because new PATH entries only reach new terminals), `web:build`
(`npm --prefix web run build`), `dev` (`tsx src/services/dev.ts`, created by integrate), `report:git`, `check`, plus `setup:hcs` and `doctor`.
For live read tests on Windows cmd: `set LIVE_READ=1&& npx vitest run src/lib`.

## Should/Nice-to-have lane plan (S1-S7, N1-N12)

Three lanes build PROPOSAL section 12 tiers S and N in the same working tree.

| Lane | Owns | Migrations |
| --- | --- | --- |
| V | `contracts/`, `src/vault`, `src/rules`, `src/factory` | `010`-`019` |
| M | `src/memory` consolidation, `src/agent/skeptic`, `src/skills`, `src/x402`, `src/leaderboard` | `020`-`029` |
| X | `src/xbot`, `src/approvals`, `src/identity`, `src/polymarket`, `src/multisig`, `src/venues/bridges`, conditional takes, stock legs | `030`-`039` |

- Shared files take small additive edits only (append exports, fields, cases; never reorder or reformat): `src/shared/schemas.ts`, `src/shared/ports.ts`,
  `src/config/env.ts`, `env.example`, `src/config/networks.ts`, `src/services/runtime.ts`, `src/services/dev.ts`, `src/services/cron.ts`, `src/router/*`,
  `src/policy/engine.ts`, `src/lib/mirror.ts`, `src/catalog/*`, `package.json`, `README.md`, this file. Existing migrations are never edited.
- Scheduled work goes through `src/services/cron.ts`: `createCron({clock?, logger?, tickMs?})` returns a scheduler with `registerJob({name, everyMs? | dailyAtUtcHour?, run})`
  (exactly one trigger), `start()` and `stop()`. A run that is still going when its next slot arrives is skipped; thrown errors are logged. `dev.ts`
  starts it for `--only=cron` and the all-in-one mode; register jobs where the cron is created. Tests inject `createManualClock` and call `tick()`.
- New optional env vars (all unset or off by default) are listed under "Should/Nice-to-have" in `env.example`; new HCS types are in section 3.2.
- Packages added: `@hashgraphonline/standards-sdk` (HCS-14 UAID), `@x402/core|fetch|hono|hedera`, `@polymarket/clob-client-v2`. `@anthropic-ai/claude-agent-sdk`
  is not installed: it needs `zod@^4` and the repo is on zod 3.25 (the factory lane must either call the Messages API through `src/llm` or migrate zod first).
- Tools: `slither` (via `uv tool install slither-analyzer`), vendored `.claude/skills/solidity-auditor` (MIT, from pashov/skills). Never run a paid audit in tests.

### Conditional takes (N3, lane X): `src/conditional`
- `armConditionalTake({service, clock?}, {userId, asset | pair, op, price, amountUsd, expiresAt?, text?, source, postId?})` composes a take with the trigger spec (`TriggerSpecSchema`: pair, op, level, expiresAt), confirms it (status `armed`) and lets `createConditionalTakes` pick the mechanism. The X bot and `POST /takes/conditional` both call it.
- Mechanism (`selectMechanism`, deterministic): mainnet + `ASSET/USD` + op `<` + SODAX asset that is not the funding asset -> `sodax_limit` (swap intent, `deadline = 0`, built via the SODAX adapter, dry-run unless LIVE_TX=1 and a wallet-bound gateway); anything else -> `watcher` (`src/services/triggers.ts`). A venue failure at submit time falls back to `watcher`.
- Table `conditional_triggers` (migration 030): state `pending -> armed -> fired | expired | rejected | cancelled`; `transition()` succeeds for one caller only (exactly-once fire/expire/cancel). `repo.pg.ts` keeps it in step with `intake.condition` and `setStatus`; old `api:intake:<id>` conditions are backfilled and read as a fallback.
- `POST /takes/:id/cancel` (also `takes:cancel`), `GET /takes/conditional` (`takes:armed`), `TakeService.cancel`. A cancelled take is `rejected` with `displayStatus: cancelled`; `exit` on an armed take cancels its intent too.
- `startLimitOrderTracker` (started by `startWatcherServices`) polls intents: settled -> `open`, failed -> `rejected`, expired -> cancel intent + `expired`.

### Nightly memory consolidation (S5, lane M): `src/memory/consolidate.ts`, `diffs.ts`, `cli.ts`
- `consolidate(deps, {userId, day?, dry?})` (deps: `db, llm, hcs, embeddings?, clock?, logger?`) reads the UTC day's closed takes (thesis, decision/dead-end nodes, conviction series, execution outcomes, POSTMORTEM message, realized P&L from the legs' `costUsdMicros`/`exitUsdMicros`) and the user's corrections (profile row edited that day, `api:intake:*` clarifications), asks `llm.generateObject` for `MemoryDiff` (`shared/schemas.ts`: `added, updated, superseded, pruned, profileChanges`), then `normalizeDiff` (pure) clamps it before anything is stored.
- Rules enforced in code, not by the model: provenance is clamped (`user_stated` needs a user correction that day; items tied to an `x` take are `untrusted_source`, confidence <= 0.3); `untrusted_source` never becomes a preference; preferences, direct profile fields and changes to `user_stated` memories need a same-day user correction; `updated` keeps the old kind and provenance; `superseded`/`pruned` never touch `user_stated` memories; each memory is targeted once; a lesson's `outcome` is the take's realized return / 25% clamped to [-1, 1] (never model-supplied).
- Profile changes: `preferredVenues` and `trimPct` apply directly (via `saveProfile`); `riskDial, maxLeverage, bannedAssets, caps, autonomyThresholdUsd, maxDrawdownBps, tauTrim, tauExit` are **proposals** stored in the diff and only applied by `confirmDiff(deps, userId, id, ownerSig)` (same `ownerSig` presence rule as profile hard-rule saves; `OwnerConfirmationRequired` otherwise).
- Storage (migration `020`): `memory_diffs` gains `day` (unique per user: a re-run returns the stored diff, finishing a half-applied or unpublished one without calling the model), `applied_at`, `result` (rejections, per-item apply status, HCS result) and `owner_sig`. `hash = hashJson({userId, day, diff})`; `MEMORY_DIFF` goes to the agent topic with `hashes.diff` and counts only (no memory text, hashed user id); `hcs_seq` is stored. Updates close the old row with `valid_to` in the same transaction as the new row, so one valid row remains.
- Cron: `registerConsolidationJob(cron, rt)` (`src/services/cron.ts`, called from `dev.ts`) runs daily at `CONSOLIDATION_HOUR_UTC` for the previous UTC day and every user with activity; without embeddings (`OPENROUTER_API_KEY`) it logs and skips.
- API (`src/api/memory-routes.ts`): `GET /memory/diffs[?limit&pending]`, `GET /memory/diffs/:id` (record + git-style `text`), `POST /memory/diffs/:id/confirm {ownerSig}` (403 `owner_signature_required` without it), `POST /memory/consolidate {day?, dry?}` (201 created, 200 existing/dry/no_activity). CLI: `npm run memory:consolidate -- [--dry] [--user=<id>] [--day=YYYY-MM-DD]` prints the diff (`+` new, `-` replaced/closed, `!` skipped or rejected).

### Conviction trims and exits (S6, lane M): `src/services/agent.ts`, `src/agent/evidence/guards.ts`
- Every finding batch -> `scoreConviction` -> `decideAction` (strict thresholds: `== tau` does not act) -> guards -> policy -> executor. `EVIDENCE` and `CONVICTION` envelopes carry `hashes.graph` on every decision; the executor's `TRIM` (body `{pct, conviction, tauTrim, findingIds, requestId, source:'agent', ...}`) and `EXIT` (source `agent`) carry the same graph hash via `DecisionMeta` (`trimTake(..., requestId, meta)`, `exitTake(..., source, meta)`).
- Guards (pure, `evaluateTrimGuard`): one trim per band crossing (re-armed once conviction >= `tauTrim + AGENT_TRIM_REARM_BAND`), cooldown `AGENT_TRIM_COOLDOWN_MIN`, floor `AGENT_MIN_POSITION_PCT` (a trim is cut to keep the floor, then skipped; only an exit closes the position). Exits are never guarded. Executed actions are logged in `conviction_actions` (migration `021`).
- Policy: the agent asks `policy.evaluate("preTool", monitor phase, actor agent)` before acting (deny: nothing runs, needs_approval: parked); the executor then gates each step (postNormalize / postCore). A step-level `needs_approval(...)` also parks the decision. The executor re-reads the HTS balance on the mirror node before a live unwind and never sells more than is there.
- Parked decisions (`pending_decisions`, TTL `AGENT_PENDING_TTL_MIN`, cron `pending-decision-expiry`): `GET /takes/:id/pending`, `POST /takes/:id/pending/:decisionId/approve|reject` (`src/api/pending-routes.ts`). Approve claims the row atomically, so it executes once; an approval waives cooldown/band but not the floor or a policy deny. A newer exit supersedes a parked trim; an identical parked decision is not duplicated.

### Skeptic agent (N6, lane M): `src/agent/skeptic`, `src/services/skeptic.ts`
- Flow (`src/api/service.ts` `compileAndPlan`, behind `SKEPTIC_ENABLED`, default on): thesis -> basket -> `SkepticPort.review` -> save -> `SKEPTIC_REVIEW` on the take topic. The review is stored in the take's intake document (`intake.skeptic = {review, confirmedAt?, fadeId?}`, `watcher_state`) and returned as `take.skeptic` (compose/get/confirm responses; `GET /takes/:id/skeptic`). Wired in `buildApiDeps` (`ApiDeps.skeptic`, built by `buildSkeptic(rt)`); other composition roots that build `ServiceDeps` by hand (e.g. `services/xbot.ts`) must pass `skeptic: api.skeptic` or their takes skip the review.
- `reviewTake(input, {llm})`: a separate devil's-advocate system prompt (agent model) -> `{objections:[{kind, severity, legId?, detail}]}` validated by zod (unknown keys dropped, unknown `legId` removed, detail sanitized with `sanitizeUntrusted` and capped, duplicates removed). Everything user-derived (take text, thesis, leg reasons) is fenced as `<untrusted>`. Model failure or invalid output becomes a medium `other` objection (owner must confirm): a failed Skeptic never clears a take.
- Consequences are code (`verdict.ts`), a function of `kind` and `severity` only: **blocked** = high `wrong_sign_leg` or `missing_kill_condition`; **needs_confirmation** = any other medium/high; **note** = low; **clear** = none. Code also raises its own high `missing_kill_condition` when the thesis has no on-chain-checkable kill condition, whatever the model says. Prose in the take text or in model output cannot change the status.
- `runReview`: objections -> Proposer response (`respondToObjections`: agent model answers each as accept / revise / rebut; unanswered = accepted) -> ONE revision round when something blocks or a non-rebutted medium+ objection exists (`revise` re-runs `compileThesis` with the objections as `[skeptic objection ...]` memories, then `planBasket`) -> second review of the revision. The final round decides. A rebuttal never waives a blocking objection; at most 3 LLM calls per review.
- Gate: `confirm` answers 409 `conflict` (`details.skeptic`) while blocked; for needs_confirmation it needs `POST /takes/:id/confirm {"acknowledgeSkeptic": true}` (stored as `confirmedAt`). `approve` re-checks the gate.
- Record: `SKEPTIC_REVIEW` envelope on the take topic (`hashes.thesis`, `hashes.review`; body = status, counts, per-round objections and responses, details truncated to 200 chars; published when the review runs, so the take topic is created at compose). Evidence graph (`recordReviewGraph`, `persistGraphOps`): standing objections become `finding` nodes (polarity -1, strength 0.2/0.5/0.8, parent = goal when seeded), objections the revision resolved become `dead_end` nodes; conviction is untouched.
- Independent fading identity (`SKEPTIC_FADE=1`, `fade.ts`): when the FINAL round has a high-severity objection (and the Skeptic was reachable) a PAPER record opens on the opposite exposure (`invertThesis`: signs, direction and event sides flipped, deadline kill condition): table `skeptic_fades` (migration `022`, one row per take, entry prices from the snapshot, `closes_at`, `outcome` for the N11 leaderboard) and a `SKEPTIC_REVIEW` envelope `{phase:"fade_opened", paper:true, ...}` without `takeId` on `SKEPTIC_HCS_TOPIC_ID` (agent topic when unset). No transaction is ever built. ERC-8004 hook: `SKEPTIC_IDENTITY` env, or `buildSkeptic(rt, {identity})` / `createSkeptic({identity})` with a string or `() => Promise<string|undefined>` (lane X, N5), recorded on the row and the envelope.

### X bot (N1, lane X): `src/xbot`, `src/services/xbot.ts`
- Grammar (`grammar.ts`, code only): `in <usd>`, `fade <usd>`, `if <ASSET> <op> <price>, in <usd>`, `exit [take]`, `status [take]`, `trim <pct> [take]`; amount 1..1,000,000 USD, pct 1..100, price 1e-8..1e9, take = 0x id or prefix (6+ hex). `parseCommand(text)` never throws; `formatCommand` is its inverse. `npm run xbot:parse -- "<text>"`.
- Intake (`bot.ts`): poll `GET /2/users/{id}/mentions` (cursor `watcher_state xbot:since_id`) -> `mentions` row locked `FOR UPDATE` per post id -> parse -> `users.x_user_id` bound AND `users.hedera_account` set -> command. The take id is `makeTakeId(takeSeedForPost(postId))` (`TakeService.compose` meta `postId`), so a retried mention finds its take instead of composing a second one; replies claim a unique key in `xbot_replies` first (at most once). Mentions older than 30 min are ignored; unknown chatter is ignored silently; a malformed command gets the usage; an unbound handle gets one instruction a day.
- The model sees only `cleanPostText(referenced post)` (no URLs, handles, graph markup). `in`/`fade` compose + confirm through the normal `TakeService` (autonomy and policy apply); `fade` uses a second service whose compiler runs `compileThesis(..., {fade: true})` (`agent/thesis/fade.ts`: the draft stance is inverted by code, price-cross kill conditions are dropped, defaults apply; a bullish post faded below risk dial 3 is rejected as a short). `if` calls `armConditionalTake`; `exit` is `TakeService.exit` (an armed take is cancelled); `trim` is `executor.trimTake` with request id `x:<postId>`.
- Replies: no URL, no @handle, <= 270 chars, `in_reply_to` the mention (summoned reply, $0.010). Posting needs `LIVE_TX=1` AND `X_POSTING_ENABLED=1` AND a user token; otherwise the reply is logged. Every reply publishes `X_REPLY` (`refs.post` = replied-to post, body `{tweetId?, inReplyTo, posted, textHash}`). Thread follow-ups poll `hcs_messages` (cursor `xbot:hcs_cursor`) for `TAKE_OPENED`/`TRIM`/`EXIT`/`POSTMORTEM` of takes with `source = 'x'` and reply in the post's thread; an opening already announced by the command reply, and exits/trims asked for through X, are not repeated.
- Cost: every API call reports its USD cost (reads `$0.001` per returned resource, reply `$0.010`, URL `$0.20`) into `spend_records` (`kind data`, `asset X_API`, never counted by the trade caps); the bot stops at `$5` per rolling 24 h.
- Auth: app bearer for reads; the bot's OAuth 2.0 user token (`X_USER_ACCESS_TOKEN`/`X_USER_REFRESH_TOKEN`, rotated pair persisted in `watcher_state xbot:user_tokens`; a new env pair replaces it) for posting.
- Binding (`binding.ts`, routes `routes.ts`): `POST /bind/x/start {redirectUri?}` -> `{state, authorizeUrl (PKCE S256), challenge, expiresAt}`; `POST /bind/x/complete {state, code}` (code exchange + `GET /2/users/me` -> `users.x_user_id`); `POST /bind/wallet {state, accountId, signature}` verifies a signature of the challenge (raw or Hedera-prefixed message; hex/base64 or a wallet `SignatureMap`) against the account key from the mirror node (single ECDSA or ED25519 keys; threshold keys wait for N8) -> `users.hedera_account` (unique); `GET /bind/status`. Env `X_REDIRECT_URI`. Tables `bind_challenges`, `xbot_replies` (migration 031).
- Run: `npm run dev:xbot` (`--only=xbot`; the all-in-one mode starts it only when `X_BEARER_TOKEN` and `X_BOT_USER_ID` are set), `npm run xbot:once` (poll once, replies never posted).

### Scheduled-transaction approvals (N7, lane X): `src/approvals`
- Trigger: `createExecutor({approvals})` (built by `createRuntime` as `rt.approvals`; absent = the previous behaviour, the step stays blocked as `needs_approval(...)` and the take `armed`). A policy `needs_approval` at preTool/postNormalize/postCore on a risk-adding step with a Hedera transaction (EVM call or native transfer/associate/message) is no longer a block: the built transaction goes to `approvals.request`. Deny verdicts, exits/trims/compensations and `asyncIntent` (SODAX) steps are unchanged. A group of native steps containing one that needs approval runs step by step instead of as an atomic batch. Without an owner account or operator key (`ApprovalUnavailableError`) the step fails with the old verdict plus `(approval unavailable: ...)`.
- Schedule (`schedule.ts`, offline): `ScheduleCreateTransaction` wrapping `ContractExecuteTransaction` (gas = the simulated estimate x buffer) or the native transaction; the ScheduleCreate is paid by the OPERATOR (transaction id, admin key = operator public key so it can `ScheduleDelete`); the scheduled transaction's payer (`payerAccountId`) is the OWNER, so the call acts from the owner account and cannot execute before the owner's `ScheduleSign`. Memo `lt:<takeId[0..18]>:<stepId>` (<= 100 bytes), expiration = now + `APPROVAL_EXPIRY_SEC` (clamped to the 62-day network maximum), `waitForExpiry=false` (executes when the signature arrives). `innerTxHash` = sha256 of the inner transaction frozen with the owner payer and a fixed validStart; `payload.scheduleCreateHash` = sha256 of the frozen ScheduleCreate bytes.
- Owner (`createOwnerResolver`): `users.hedera_account` of the take's user (HashPack binding, N1), else on testnet the borrower account (`HEDERA_TESTNET_BORROWER_ID`) as a stand-in. Dry-run simulations of such a step run from the owner's address.
- Persistence (migration `032_approvals.sql`, `approvals`): id `apr_<20 hex of sha256(idempotencyKey:attempt)>`, `take_id, step_id, idempotency_key, schedule_id, inner_tx_hash, status pending|executed|expired|deleted|rejected, dry_run, payload (action, owner, operator, stage, policy reasons, amounts, whole plan), executed_timestamp, resumed_at, created_at, expires_at`. A partial unique index allows one active (pending/executed) approval per idempotency key: a retry gets the same approval, an expired/deleted/rejected one is replaced by a new request. Dry run (LIVE_TX unset or `dryRun`): built, frozen, hashed and stored with `dry_run = true`, nothing submitted; a later live request supersedes it (`deleted`, reason "superseded").
- Lifecycle: live (`LIVE_TX=1`, not dry) `ScheduleSubmitter.create` submits (an identical spec returns the existing schedule: `IDENTICAL_SCHEDULE_ALREADY_CREATED`), the step ledger row becomes `submitted` (`receipt.phase = awaiting_approval`, `approvalId`) and the take `partial` (or `armed` when nothing settled yet); later steps wait. `refresh` reads `GET /api/v1/schedules/{id}` (`getMirrorSchedule` in `lib/mirror.ts`): `executed_timestamp` -> `executed` (wins over expiry), `deleted` -> `deleted`, past `expires_at` -> `expired`. Envelopes `APPROVAL_REQUESTED` (owner, expiry, reasons, amounts, hashes `innerTx`) and `APPROVAL_RESOLVED` (status, executedTimestamp).
- Saga: `approvals.sync()` (cron `approvals-sync` every 30 s in `dev.ts`, `POST /approvals/sync`, `npm run approvals -- sync`) refreshes pending approvals and calls the resumer for resolved live ones with `resumed_at` unset (crash safe, retried until it succeeds): `executePlan(takeId, payload.plan, {resume: true})`. The executor's reconcile then settles the approved step from the approval (`receipt.scheduled = true`, amounts = the planned quote floor, `amountsSource = approval`, no tx id; spend is recorded) and continues with the remaining steps; an expired/deleted/rejected approval fails the step without a tx id and the usual saga compensation runs. The step is never sent by the executor: the schedule is the execution.
- RETURN_BYTES: `POST /approvals/:id/bytes` returns the frozen `ScheduleSignTransaction` for the owner (base64, node 0.0.3, 180 s validity window) to sign in HashPack; dry-run records only return a `preview` with a placeholder schedule id. CLI `npm run approvals -- list | show <id> | sign <id> [--dry] [--preview] | reject <id> [--dry] | sync`: `sign` signs with `HEDERA_TESTNET_BORROWER_KEY` (stand-in owner; refuses an approval owned by another account) and submits only with `LIVE_TX=1` and no `--dry`.
- API: `GET /approvals?status&takeId&limit`, `GET /approvals/:id` (decoded inner transaction incl. `decodeCalldata`, amounts, policy reasons, HashScan schedule URL), `POST /approvals/:id/bytes {preview?}`, `POST /approvals/:id/reject {dryRun?}` (ScheduleDelete signed by the operator: only sent with `LIVE_TX=1`; a live schedule stays signable, so without a send the approval stays pending; a dry-run record is rejected outright), `POST /approvals/sync`. Approvals of other users' takes answer 404.
- Gaps: expiry/waitForExpiry are not restored by the SDK on decode (tests read the protobuf). The evidence agent's parked conviction decisions (trims/exits) and the autonomy-level `awaiting_approval` of entry triggers keep their in-app approval (`/takes/:id/pending`, `/takes/:id/approve`): exits run with the policy's risk-reducing exemption, and the entry plan goes through `executePlan`, so a policy needs_approval step of a triggered entry is scheduled like any other. In vault mode (`deps.vault`) the wrapped call is the `vault.execute` transaction and must be signed by whoever the vault accepts. **[verify]** HashPack's `ScheduleSign` UX.

### Macro skills (N9, lane M): `src/skills`, `src/api/skills-routes.ts`, `src/tools/macro-tools.ts`
- Definition (`schema.ts`): `{name, parameters[], steps[]}`. Parameters: `amount` (base units, min/max), `asset` (must list `allowed` assets), `bps` (min/max/default). A step is `{key, venue, action, dependsOn (earlier keys), assetIn/assetOut/asset, amountIn/amount, slippageBps, usdShareBps, compensation}`; values are literals, `{ "$param": name, bps? }` (amounts scale by bps of the parameter) or, for amounts, `{ "$stepOut": key }` (minimum received of an earlier quoted step, so the PROPOSAL example chains HBARX into the LP). Venue and action are literals only and must be in `ALLOWED_STEPS`: the router's venue tools (`toolNameForStep`) without `hedera_core`, so no transfers or arbitrary recipients. `WRAP_STAKE_LP_MACRO` (`example.ts`) is the PROPOSAL example (Stader is mainnet-only, so it expands on mainnet and is refused on testnet).
- Storage (`store.ts`, migration `023_skills_macros.sql`: `skills.user_id/name/source_take_id/hcs_seq`): `skills` row kind `macro`, `definition` jsonb, `codehash = hashJson(definition)`, id `macro_<12 hex of hash(user, codehash)>` (same definition = same row). Every read re-hashes the definition and refuses a mismatch (`tampered`). `saveMacro` publishes `SKILL_SAVED` (no takeId: agent topic; `hashes.definition`, body = kind, skillId, name, parameter names, `venue:action` steps); a failed publish is logged and retried by saving again. `macroFromTake` derives a definition from `takes.plan` restricted to settled `executions` (every venue step must have settled; `includeSimulated` accepts dry-run steps): amounts become ratios of the first step's amount (parameter `amount`, max 10x the original), slippage becomes `slippageBps`, `hedera_core` steps are dropped.
- Expansion (`expand.ts`, `expandMacro(macro, params, ctx) -> Plan` valid under `PlanSchema`): params are validated against the declared specs (unknown names refused), assets must be allowed (and in the catalog), the venue must exist on the network, step ids are `<macroId>:<key>:<invocationId>` and idempotency keys `<takeId>:<stepId>`; the invocation id is random per call (every run has fresh keys) or supplied (a retry with the same id and take lands on the same ledger rows and sends nothing twice). USD value per step: oracle `usdOf` first, else `usdShareBps` of `notionalUsd`, else unset (the policy then refuses).
- Running (`service.ts`, `createSkills`): expand, open a take row when none is named (id derived from the invocation), `executor.executePlan`. The executor gates every step with the policy engine (preTool, postNormalize, postCore, in preflight and again when the step runs), simulates, compensates in reverse and publishes `LEG_EXECUTED` per step; a deny at step k leaves 1..k-1 executed, then compensated. Dry-run unless `LIVE_TX=1`; `dry: true` forces a simulation.
- Surfaces: tools `list_macros_tool` (plan, read-only) and `run_macro_tool` (execute; HAK hooks apply; the model supplies parameter values and an optional `requestId` only, never notional, dry-run or addresses); `ToolDeps.macros` (absent = no tools); API `GET /skills`, `GET /skills/macros/:id`, `POST /skills/macros` (`{definition}` or `{takeId, name, description?, includeSimulated?}`), `POST /skills/macros/:id/run` (`{params?, takeId?, notionalUsd?, dry?, invocationId?}`); CLI `npm run skills -- list | save --take <id> --name <text> | save --file <json> | save --example | run <id> [--param k=v] [--dry]` (the CLI goes live only with `--live` and `LIVE_TX=1`).
- Gaps: macro steps carry no `legs` rows, so `exitTake` on a macro take has nothing to unwind (the saga compensations are the exit path); native Hedera steps (association, transfers) are not expressible; balance/approval preconditions are not generated (the executor simulation catches them).

## Identity and reputation (N5)

ERC-8004 + HCS-14 for the agent and the Skeptic's fading identity (`src/identity`, `src/services/identity.ts`, migration `033_identity.sql`, `npm run identity`).

- Registries: the 8004 team's official singletons exist on Hedera testnet (chain 296): IdentityRegistry `0x8004A818BFB912233c491871b3d84c89A494BD9e` (= contract 0.0.7919997) and ReputationRegistry `0x8004B663056A597Dffe9eCcC1965A193B7388713` (= 0.0.7919998, `getIdentityRegistry()` returns the former), source https://github.com/erc-8004/erc-8004-contracts, verified read-only on the mirror node (`/api/v1/contracts/{evm}`) and by `eth_call` (`getVersion`, `getIdentityRegistry`) in the LIVE_READ test. Because they exist the reference contracts are not vendored and there is no deploy script; `ERC8004_IDENTITY_REGISTRY_TESTNET` / `ERC8004_REPUTATION_REGISTRY_TESTNET` override them. Mainnet: none listed upstream, `capabilities.erc8004` stays false and `registriesFor` returns undefined. The Validation Registry is not used (upstream says its spec is still being revised).
- ABIs (`abis.ts`) follow the deployed fixed-point Reputation Registry: `giveFeedback(agentId, int128 value, uint8 valueDecimals, tag1, tag2, endpoint, feedbackURI, feedbackHash)`; the registry reverts when the submitter is the agent's owner or an approved operator, so feedback is reported by another account (the testnet borrower, `reporter`), never the operator.
- Registration file (`registration.ts`): `{type: ".../eip-8004#registration-v1", name, description, services[], x402Support, active, registrations[{agentId, agentRegistry: "eip155:296:<identity>"}], supportedTrust: ["reputation"]}` plus `livingTakes {key, version, network, chainId, uaid, operatorAccount, operatorAddress, hcsTopicId, policyHash, vaultTemplateCodehash}`. Services: `web` and `api` (AGENT_PUBLIC_URL), `HCS` (the agent topic, SKEPTIC_HCS_TOPIC_ID for the Skeptic), `DID` (the UAID, version HCS-14). `vaultTemplateCodehash` = keccak256 of the TakeVault runtime bytecode from `contracts/out` when built (lane V), else omitted. Served as canonical JSON at `GET /.well-known/agent-registration.json` (the path the spec names for endpoint-domain verification; the primary agentURI) and `GET /identity/:key/registration.json`; without AGENT_PUBLIC_URL the agentURI is a base64 `data:` URI (fully on-chain). `registrations` is empty until an agent id is known.
- UAID (`uaid.ts`): HCS-14 `uaid:aid:{base58(sha384(canonical json))};uid={key};registry=erc-8004;proto=erc-8004;nativeId=eip155:296:<operator evm address>`; canonical inputs `{registry, name, version, protocol, nativeId, skills}` (skills 9, 10, 33 = Market Intelligence, Transaction Analytics, Blockchain Integration). Implemented locally (the SDK import costs seconds) and cross-checked against `@hashgraphonline/standards-sdk` `createUaid` in the tests. Hedera DID issuance and `uaid:did` are documented only: they need a funded transaction (`HederaDidIssuer`), which this module never sends.
- Send path (`service.ts` `gatedSend`): calldata must decode to `register(string)` / `setAgentURI` on the Identity Registry or `giveFeedback` on the Reputation Registry -> the identity-scoped policy engine (`buildIdentityPolicy`: same profile, oracle and caps as the runtime, but allowlist = the two registries and a decoder for exactly those calls) must `allow` at postCore -> `LIVE_TX=1` and no `dryRun` -> mirror gas simulation -> the sender (operator for register, reporter for feedback). Anything else returns the built tx, the verdict and the reason, and sends nothing. After a live register the agent id is read from the `Registered` event (matched on owner and agentURI, so the agent and the Skeptic are told apart) and stored (`identities.agent_id`, `registered_uri`); `identity sync` does the same for a registration done elsewhere.
- Signed record (`signing.ts`): `IDENTITY` envelope on the agent topic (the Skeptic's on SKEPTIC_HCS_TOPIC_ID); body = name, purpose, operator account and EVM address, UAID, agentRegistry/agentId, agentURI, registrationHash, policyHash, vaultTemplateCodehash, HCS topic, issuedAt, `signature {scheme: "eip191-secp256k1", signer, value}` over `canonicalJson(body without signature)`; `hashes.identity` = hashJson(body), `hashes.registration`. `verifyIdentityRecord` recovers the signer offline and compares it with the record's operator and an optional expected EVM alias; `identity verify --topic <id>` reads the first IDENTITY message from the mirror node and checks it against the operator account's `evm_address`. Re-publishing an unchanged record is a no-op.
- Reputation (`reputation.ts`, `outcomes.ts`): when a take is `closed` (the sweep, cron `reputation-sweep` every 2 minutes, `POST /identity/reputation/sweep`, or `identity reputation --take <id>`) one record per (identity, take) is built from the legs' cost/exit accounting, the thesis hash and the EXIT envelope's reason/source: `value` = realized return in percent with 2 decimals (`tag1 tradingYield`, `tag2 day|week|month|year`; without cost accounting `tag1 pnlUsd`), the off-chain feedback file (spec shape + `livingTakes {takeId, thesisHash, realizedPnlUsd, returnPct, killReason, exitSource}`) is served at `/identity/feedback/<id>.json` and `feedbackHash` = keccak256 of exactly those bytes. Status: `dry_run` (default) -> `sent` | `failed`; `no_signal` (no realized P&L), `no_registry`, `unregistered` (retried once an agent id exists), `blocked_self_feedback` (reporter is the owner: not sent, the registry would revert). A `REPUTATION` envelope (hashes thesis, record, feedback) goes on the take's topic (the identity topic when the take has none). Idempotent: a second call returns the stored record.
- Skeptic: `SKEPTIC_PROFILE` is the second identity (own registration file, UAID, record per take). `services/api.ts` passes `identity.skepticIdentity()` to the Skeptic, so paper fades are attributed to `<chainId>:<identityRegistry>:<agentId>` once it is registered, else to `SKEPTIC_IDENTITY`. Both identities share the operator account as owner (an independent owner key would need its own env, not added).
- CLI `npm run identity -- show [--key=] [--chain] | uaid | register [--dry] | publish [--dry] | verify [--topic] | sync | reputation --take <id> [--dry] | reputation [--sweep|--list]`; without a reachable database it runs on an in-memory store and a mock HCS publisher.
- BLOCKERS (manual): (1) the on-chain `register` (and `setAgentURI`) is not sent: it needs `LIVE_TX=1`, a funded operator and an owner decision; run `npm run identity -- register`, then `sync`, then `publish`. (2) Reputation feedback must come from a second funded account: the testnet borrower is the stand-in; a real deployment needs a reporter wallet that is not the agent owner. (3) `AGENT_PUBLIC_URL` must be a public HTTPS URL for the well-known file to be fetchable by verifiers (otherwise the agentURI is the on-chain data URI). (4) The topic's existing message #1 (from `npm run setup:hcs`) is the unsigned identity; the signed record is a later message on the same topic (HCS cannot be reordered). (5) Hedera DID issuance (`uaid:did`) needs a funded transaction and is documented only.

### x402 data purchasing (N4, lane M): `src/x402`, `src/services/x402.ts`
- Protocol: x402 **v2** through the official packages (`@x402/core` 2.33 client, `@x402/hedera` `exact` scheme, `@x402/hono` server middleware): `402` + `PAYMENT-REQUIRED` header -> `PAYMENT-SIGNATURE` header -> `PAYMENT-RESPONSE` settlement (the v1 `X-PAYMENT` spelling is decoded by the same helpers; v1 bodies are refused for Hedera). Only `exact`/`cryptoTransfer` on `hedera:<network>` in USDC (`0.0.429274` testnet, `0.0.456858` mainnet, or `USDC_TOKEN_<NETWORK>`) or HBAR (`0.0.0`, valued with the oracle) is accepted; the cheapest option in USD wins.
- Client (`client.ts`, `createX402Client({env, policy, db, hcs, signer, clock, prices, fetchImpl, allowedOrigins, dryRun})`): `fetch(url, {takeId})` returns a typed `X402Result`: `free`, `payment_required_dry_run` (the default: requirements parsed, policy evaluated and allowing; **nothing signed or paid**), `denied` (policy refused or wants approval), `unsupported`, `error`, `paid` (+ `cost {amount, token, txId, usd, endpoint}`), `payment_failed` (`indeterminate: true` = signed and sent but no answer: funds may have moved, so it counts against the caps). It pays only with `LIVE_TX=1` and a signer. Redirects are never followed, URLs need https (http only for localhost) and no credentials, bodies are capped at 512 KB, query strings (API keys) are never recorded. Policy evaluation and payment of concurrent calls run one at a time, so two requests cannot both pass a cap that fits one.
- Signer (`signer.ts`): `createClientHederaSigner` over the operator account/key builds and signs the `TransferTransaction` (payer debited, payee credited, the facilitator named as transaction fee payer) and returns it base64. It is never submitted by this agent: the facilitator adds its signature and broadcasts only when the seller verifies the retried request.
- Policy (`src/policy/engine.ts`, additive): `evaluate("postNormalize", {params: {kind: "x402", endpoint, payTo, ...}, usdValue, takeId})` runs a dedicated rule set and nothing else: per-request maximum, per-take data budget, daily cap (each the lower of the profile's `caps.dataPer*Usd` and `X402_MAX_PER_REQUEST_USD` / `X402_TAKE_BUDGET_USD` / `X402_DAILY_CAP_USD`), payee must be a Hedera account, endpoint origin must be in `x402Origins` (the runtime passes the origins of `X402_NEWS_ENDPOINTS`, so with none configured every x402 payment is refused), missing USD value = deny. Rules: `x402_per_request_cap`, `x402_take_budget`, `x402_daily_cap`, `x402_payee_invalid`, `x402_endpoint_not_allowed`, `x402_usd_unavailable`. Spend is `recordSpend({kind: "data", asset: "x402.<USDC|HBAR>"})`; the ledger query filters on the `x402.` prefix (`SpendQuery.assetPrefix`), so X API costs and trades never eat the x402 budget and vice versa.
- Accounting: each charged payment = a `spend_records` row, an `x402_payments` row (migration `024_x402.sql`: direction, status, usd, asset_id, payer, pay_to, network, hcs_seq; unique `(direction, tx_id)` so a replay never double counts), an `X402_PAYMENT` envelope on the take topic (body: endpoint without query, amount, token, usd, payTo, payer, status; `refs.txs`), and `meta.cost` on the finding it bought (`GraphMeta.cost`, plus `costUsd`). Status: `settled` (PAYMENT-RESPONSE success), `unconfirmed` (2xx without a settlement header; tx id taken from the signed payload), `indeterminate`.
- Evidence loop (`news.ts`, `services/x402.ts`, `MarketSamplerDeps.news`): with `X402_NEWS_ENDPOINTS` set, the market sampler asks each endpoint `GET <endpoint>?symbols=HBAR,SAUCE` for each open take at most once per 15 min (`watcher_state` key `x402:news:<takeId>`; seen-item hashes prevent re-ingesting). Responses (JSON array or `items|articles|news|results|data`, or plain text) are sanitized (`sanitizeUntrusted`, 600 chars, at most 5 items, links reduced to http(s) without query), ingested as source type `x402` (weight 0.6, untrusted: fenced again before labelling), and the payment is attached to the first item only. A refused or dry-run purchase just means no paid evidence.
- Selling (`server.ts`, `feed.ts`; `ApiDeps.x402`): with `X402_SELL_ENABLED=1`, `GET /x402/takes/:id/evidence` answers 402 with PaymentRequirements (price `X402_SELL_PRICE_USD` in `X402_SELL_ASSET` USDC|HBAR, payTo the operator account, the facilitator's `feePayer` from its `/supported`), verifies and settles through `X402_FACILITATOR_URL` (the body leaves only after settlement succeeded), and returns `{takeId, status, conviction, graphHash, nodes (visible), edges, history}` — the same graph hash the EVIDENCE/CONVICTION envelopes carry. Unknown take = 404 and malformed id = 400 *before* any payment is requested; enabled without facilitator/payee/price = 503. Each settled sale is an `x402_payments` row (`direction 'sell'`) and an `X402_PAYMENT` envelope. The goal node holds the take's own text, so selling is an owner decision (off by default). Selling moves no operator funds and needs no LIVE_TX: the facilitator broadcasts the buyer's transaction.
- CLI: `npm run x402 -- probe <url> [--take-id] [--live]` (dry-run unless `--live` and `LIVE_TX=1`; only origins of `X402_NEWS_ENDPOINTS`), `payments [--take-id] [--direction]`, `news --take-id <id>`.
- Tests: `x402.test.ts` (local Hono seller; dry-run, live with a real offline signer, caps incl. a fast-check property, concurrency, failures), `x402.pg.test.ts` (rows, HCS, paid news through the sampler and the evidence agent, the sell endpoint end to end with a fake facilitator), `news.test.ts`.
- Gaps: no real facilitator or paid endpoint was contacted (fake seller and facilitator only); HBAR payments need a funded payer and the facilitator's fee-payer support **[verify]**; `transferExecutor` payments are not supported (the signer has no executor authorization hook); the market sampler is the only automatic buyer (the model has no x402 tool; arbitrary discovered APIs are refused by the origin allowlist); the post-mortem does not yet itemize data spend (`dataSpendUsd` and the `X402_PAYMENT` envelopes are there for it).

## Leaderboard (N11, src/leaderboard)
- Computed only from HCS envelopes (`LEG_EXECUTED`/`TRIM`/`EXIT`/`CONVICTION`/`SKEPTIC_REVIEW`), so scores are recomputable. Sources (`sources.ts`): mirror node (`readTopicTimeline` over the agent topic, the Skeptic topic and extra take topics) and the local `hcs_messages` index (dry-run/dev). `--verify-txs` cross-checks txIds against mirror transactions.
- Method (`score.ts` header): cost = out-amounts of settled LEG_EXECUTED steps, proceeds = in-amounts of TRIM/EXIT, USD at 1 for stables else the price book; a take is closed by an EXIT with status closed (open takes are counted, not scored). Standings per X author, per agent identity and per Skeptic fade identity: takes, win rate, total/avg P&L %, worst drawdown. Result carries `inputsHash` and `hash` (hashJson).
- API: `GET /leaderboard?network&source=local|mirror[&topic][&verifyTxs]`. CLI: `npm run leaderboard [-- --source=mirror --topic <id> --json --verify-txs]` (read-only).
- Tests: `src/leaderboard/leaderboard.test.ts` (fast-check: order independence, P&L sign, aggregation sums).

## Tokenized stock legs (N2, lane X): `src/stocks`, `src/api/stocks-routes.ts`
- Catalog: `src/catalog/sodax-stocks.ts` is GENERATED by `npm run stocks:refresh` (`scripts/setup/refresh-sodax-stocks.ts`; read-only SDK registry via `discoverSodaxStocks`; `--pyth` also looks up Hermes equity feed ids). Mainnet only, `kind: "stock"`, venue `sodax`, `minRiskDial` 1 (`STOCK_MIN_RISK_DIAL`), spot only (no lending or leverage exists for them).
- Gate: `STOCKS_ENABLED` + a per-user `stock_eligibility` row (migration 034) written only by `attestStocksEligibility` (needs `ownerSig`; verified against `STOCKS_OWNER_ADDRESS` when set). `evaluateStockAccess` (`gate.ts`) is the single deterministic rule: `PolicyEngineDeps.stocks` (runtime.ts: `stockGateFromEnv`) denies at preTool/postNormalize/postCore (`stocks_disabled`, `stocks_not_eligible`); no gate configured means deny; selling a held stock in a risk-reducing action is exempt. `planBasket` takes `PlannerDeps.stocks` and `input.stocksEligible` (wired in `src/api/index.ts` and `src/services/api.ts`).
- Minimum: `STOCK_QUOTE_MIN_USD` = 5 planning floor (the SDK exposes none); `applyStockMinimum` merges or drops sub-floor stock legs after weight normalization.
- Saga: `stockCompensation` (planner/legs.ts) picks `rerouteToUsdc` or `keepAsCash` from `STOCK_FAILURE_MODE`; the executor's generic saga does the rest (a `LEG_EXECUTED` with status `partial`).
- Prices: `withStockPrices` (Pyth when entitled, parked on SODAX quotes for 10 min after "not entitled", per-call fallback on other errors; ticks have source `sodax`).
- Tests: `src/stocks/stocks.test.ts` (gate, attestation, routes, policy, minimum, prices, discovery; `LIVE_READ=1` runs the SDK discovery), `src/stocks/saga.test.ts` (Postgres), stock cases in `src/agent/planner/planner.test.ts`.
- BLOCKERS (manual): mainnet operator funding; the user's SODAX stock eligibility (open question 9); legal review of `BLOCKED_STOCK_JURISDICTIONS`; the owner wallet signing `attestationText`.

## Polymarket legs (N12, lane X): `src/polymarket`, `src/services/polymarket.ts`
- Gate: `POLYMARKET_ENABLED=1` on mainnet, risk dial 2+, and the geoblock check (`GET polymarket.com/api/geoblock`, cached 10 min, plain fetch, never a VPN; any failure = not eligible). The policy engine (`PolicyEngineDeps.polymarket`, built by `polymarketBaseFromEnv`) denies every Polymarket context without it (fail closed): `poly_disabled`, `poly_network`, `poly_risk_dial`. New positions also need `poly_not_eligible` to pass; sells are close-only exits and are never blocked by budgets, edge or eligibility.
- Order rules (`postNormalize`, params `kind: "polymarket"`, `src/polymarket/policy.ts`): `poly_min_edge`, `poly_kelly_cap` (k <= 0.25), `poly_take_budget` and `poly_daily_budget` (from `spend_records` kind `trade`, asset prefix `poly.`; a move only adds its cost beyond the replaced order), `poly_float_ceiling` (order + resting buys), `poly_float_unsettled` (spendable = settled ledger float - resting buys; pending transfers never count), `poly_usd_mismatch`, `poly_usd_unavailable`.
- Pipeline (`service.ts`): `search` (Gamma `public-search` + filters `POLY_MIN_LIQUIDITY_USD`, `POLY_MAX_SPREAD`, `POLY_MIN_DAYS`/`POLY_MAX_DAYS`, a stated resolution source) -> `matchMarket` (zod enum of the returned ids + `none`; polarity same/inverted) -> Skeptic hook `MatchReviewer` (default: a devil's-advocate LLM reviewer; a failure rejects) -> `forecastProbability` (prompt built from the whitelist `forecastFacts`: question, rules, resolution source, end date, evidence; **no price, spread, volume or liquidity**; sanitized and fenced) -> CLOB books read AFTER the forecast -> `evaluateEdge` (YES at the ask needs `p - ask - rate*ask*(1-ask) >= minEdge`, NO mirrored; only the thesis side is traded) -> `sizeOrder` (`f = k (p - m')/(1 - m')`, k <= 0.25, min of Kelly, settled float, per-take and daily budgets, ceiling room; whole cents of shares, below the market minimum = skip) -> policy -> limit order at the ask (`placement: "inside"` rests one tick better). An order id is `po_<hash(take, token, side, price, size, key)>`: a retry never places a second order.
- Lifecycle: stream events (`startUserStream`, `parseUserMessage`) -> `applyStreamEvent` (fills are unique per trade+order, capped at the order size, update the position, the float ledger and `POLY_FILL`; an exchange-side cancel is a `POLY_CANCEL`); `reviewTake(takeId, {evidence})` re-forecasts: cancels a resting buy whose edge fell below the minimum, moves it (cancel + replace, policy re-checked) when the book moved, sells a position whose edge turned negative; `exitTake` cancels and sells everything; `onConviction` (the evidence agent's `onConviction` hook, `services/agent.ts`) exits strictly below tauExit; `withPolymarketExit` also exits when the take exits; `redeemResolved` (cron every 10 min) reads Gamma + UMA status, redeems winners through a `RedeemPort` (CTF `redeemPositions` or the NegRiskAdapter call, `redeem.ts`) and pays losers 0.
- Plan step (`adapter.ts`, `step.ts`): the planner (`PlannerDeps.polymarket`) adds one weight-0 leg and one `asyncIntent` step per thesis event (max two), `usdValue 0`, compensation `none`, an embedded zero quote. The executor only submits it in live runs; the adapter runs `service.trade` and ALWAYS reports a settled intent (a denial or no edge is a reason string), because a failed step would make the executor unwind the other legs. A dry-run plan shows the step as simulated.
- Float (`float.ts`): `planFloat` (pure): refill below the floor to the target (floor+ceiling)/2, never past the ceiling; sweep above the ceiling (and on the daily schedule, down to the target), never what resting buys lock; `validateFloatConfig` needs `ceiling - floor >= 2 * POLY_MIN_TRANSFER_USD`. Refill: SODAX swap USDC (Hedera) -> USDC on `0x89.polygon` with recipient = the Bridge API deposit address (`POLY_SODAX_ROUTE=direct`) or our own Polygon address followed by one `USDC.transfer` to it (`via_own`, default); the recipient goes in `params.dstAddress` of the intent request and the wallet-bound SODAX gateway must honor it **[verify]**. Progress is a state machine in `bridge_transfers.detail.stage`, advanced by cron (`polymarket-float`, every minute): `swap_submitted` -> `bridge_processing` (Bridge `GET /status/<deposit address>` COMPLETED) -> settled, and only then the ledger is credited (at the quote's minimum). Sweep: Bridge `POST /withdraw` address -> pUSD sent from the owner's Deposit Wallet (a `WithdrawPort`; none = `awaiting_owner`, and `confirmOwnerWithdrawal` continues it) -> USDC on Polygon -> SODAX `bridgeIn` -> Hedera. `BRIDGE_OUT` (refill) and `BRIDGE_IN` (sweep) envelopes on every state change. Dry run settles on a paper ledger (`poly_float_ledger.dry_run`), requests no bridge address and sends nothing.
- Wiring: `runtime.polymarket` (store, gate, policy config; `service` and `toolPort` attached by `buildPolymarket`), the `polymarket` venue exists on mainnet only, `dev.ts` builds it when enabled and registers `polymarket-float`, `polymarket-sweep` (`POLY_SWEEP_HOUR_UTC`) and `polymarket-redeem`; the user stream starts only when orders are live (`LIVE_TX=1`, Session Key and Deposit Wallet set). Tools: `polymarket_search_tool`, `polymarket_orders_tool` (read), `polymarket_move_order_tool`, `polymarket_cancel_order_tool` (monitor); placing an order is deliberately not a model tool.
- CLI: `npm run poly -- search "<query>" [--all] | forecast --dry --market <id> [--p 0.62] [--float 20] | geoblock | float [--settled N ...] | supported` (all read-only; `forecast` without `--dry` refuses; `--p` skips the model).
- Tests: `edge.test.ts`, `policy.test.ts`, `float.test.ts` (fast-check: size never exceeds budgets/float, no trade below the minimum edge, size monotone in the edge, float within [floor, ceiling] after any sequence of fills/refills/sweeps, no double refill), `polymarket.test.ts` (search -> match -> review -> price-blind forecast (a test asserts no price field reaches any prompt) -> edge -> order -> fill -> cancel/move on evidence -> exit -> redeem -> sweep, with mocked Gamma, CLOB, Bridge and SODAX), `clients.test.ts` (Gamma, CLOB wrapper, geoblock, Bridge API, env, envelopes, CLI, HAK tools; `LIVE_READ=1` reads Gamma, a public book, the geoblock endpoint and the Bridge asset list), `planner.test.ts`, `store.pg.test.ts` and `services/polymarket.test.ts` (Postgres).
- Findings from the live reads: the Bridge API accepts Polygon `USDC` (`0x3c49...3359`, also USDC.e and pUSD `0xC011...2DFB`) with a $2 minimum per deposit; the geoblock endpoint answered `blocked (US/VA)` from this machine.
- BLOCKERS (manual): mainnet funding (about $25-40: HBAR for gas, Hedera USDC `0.0.456858` for the float); the owner's Polymarket Deposit Wallet and a Session Key (`POLYMARKET_DEPOSIT_WALLET`, `POLYMARKET_SESSION_KEY`, signature type POLY_1271 **[verify]**) and the owner signing withdrawals and redemptions (the Session Key cannot withdraw); geographic eligibility of an account (open question 12: this machine is blocked); a wallet-bound SODAX gateway and whether SODAX accepts a third-party recipient (open question 11, `POLY_SODAX_ROUTE`); a Polygon-signing path for the sweep's SODAX deposit (`BuildTxRequest.params.srcAddress` is our own Polygon address).

## Additional bridges (N10, lane X): `src/venues/bridges`
- Research, addresses, tokens, lanes and sources: `src/venues/bridges/README.md` (LayerZero V2 EID 30316/40285, CCIP Router and selectors, Axelar Gateway/ITS; all verified read-only on the mirror node, `npm run bridges -- verify`).
- Venues `layerzero`, `ccip`, `axelar` (`VenueIdSchema`, capability matrix true on both networks, `VENUE_MIN_DIAL` 1) registered by `getVenueAdapters` after SODAX; SODAX stays the default and the planner only uses them for an explicit `bridgeIn.via`. A `BridgeAdapter` is a `VenueAdapter` plus `quoteFee`, `buildApproval`, `buildRemoteTx` (bridge-in transaction for the user's wallet on the source chain) and `track` (LayerZero Scan / CCIP API / Axelarscan by tx hash or message id). Bridge-out is an `evm` step (`OFT.send`, `Router.ccipSend`, `ITS.interchainTransfer`); bridge-in is an `asyncIntent` whose `intent.submit` needs `BridgeOptions.remoteSigner`.
- Units: native fees are tinybars (what `msg.value` is on Hedera); Axelar's 18-dp fee estimate is divided by 10^10 and rounded up. Fees are attached exactly as quoted.
- Policy: `createBridgeDecoders(network)` (runtime `decoders`) produce `DecodedCall.bridge`; `PolicyEngineDeps.bridges` (`BridgePolicy`, from `BRIDGE_DEST_ADDRESSES` / the operator address and `BRIDGE_MAX_PER_TX_USD`) makes the engine deny at postCore a send whose destination chain, token or recipient is not allowed, that carries a payload or exceeds the cap (`bridge_recipient_not_own`, `bridge_destination_not_allowed`, `bridge_token_not_allowed`, `bridge_payload_not_allowed`, `bridge_amount_cap`, `bridge_unconfigured`). `withBridgeAssets` adds bridge-only tokens (USDT0, FRNT, xGold, CCIP-BnM, axlUSDC) to the policy/executor/tool catalog only; the planner and thesis catalog are unchanged.
- Tools: `layerzero_bridge_tool`, `ccip_bridge_tool`, `axelar_bridge_tool` (execute; `dstChain` param, recipient always our own account) and read-only `bridge_status_tool` (plan, execute, monitor). CLI: `npm run bridges -- list | quote | build | status | verify` (read-only; `build` is a dry run with the policy verdict).
- Tests: `src/venues/bridges/bridges.test.ts` (mocked reads and fees, fast-check on the recipient rule, policy engine end to end, CLI; `LIVE_READ=1` quotes every registry lane and checks contracts, tokens and status APIs), planner cases in `src/agent/planner/planner.test.ts`.
- BLOCKERS (manual): mainnet HBAR for fees (6 to 170 HBAR per send) and a balance of the bridged token; destination-chain wallets for bridge-in (`remoteSigner`) and the destination addresses in `BRIDGE_DEST_ADDRESSES` when they differ from the operator address; a first live send per protocol (Axelar fee scaling, HTS allowances, CCIP extraArgs).


## Threshold-key vault owners (N8, lane X)

`src/multisig/*`, `src/services/multisig.ts`, migration 036, `npm run multisig`. The vault already has two-step ownership (`transferOwnership` / `acceptOwnership`), so no contract change.
- `keys.ts` (`buildThresholdKey(t, keys)`: 2 to 10 distinct keys, 1 <= t <= n, `ecdsa:<hex>` / `ed25519:<hex>` / DER; warns on 1-of-n and n-of-n), `account.ts` (`freezeCreateAccount`: `AccountCreateTransaction` with `setKeyWithoutAlias(KeyList)`, unlimited automatic token associations, an initial HBAR balance for the holders' fees; `ownerEvmAddress(id)` = the long-zero address, which is `msg.sender` for a scheduled ContractExecute from the account; `createSdkAccountSubmitter` is the only code that sends, CLI only with `LIVE_TX=1` and no `--dry`).
- `actions.ts`: `OwnerAction` (zod): `setLimits`, `setAdapter`, `approveRuleTemplate`, `withdraw`, `revokeOperator`, `pause`, plus `setOperator`, `setFeed`, `transferOwnership`, `acceptOwnership`. Calldata comes from `src/vault/encode.ts`; `ownerScheduledAction(vault, action)` is N7's `ScheduledAction` (a ContractExecute with a per-action gas limit, value 0).
- `service.ts` (`createMultisigService`): `propose` (approvals `request` with `source: "owner"`, take id = `vault:<address>`, owner = the threshold account; an identical pending proposal is reused, an executed one does not block proposing it again), `route` (threshold owner -> scheduled; single-key owner -> the direct call for its wallet), `status` (mirror `schedules/{id}.signatures` vs the owner's mirror key -> `collected/required/signed/pending`, stored on the approval's payload; `executed` resolves the approval, and an executed `acceptOwnership` marks the registered owner `owner`), `sync`, `signBytesFor` (ScheduleSign frozen for ONE holder, who pays and signs with their own key; refused when the signer's key is not in the owner's list), `planOwnershipTransfer`, `syncProfileLimits` (caps changed -> `vaultLimitActions(compileProfileToPolicy(profile))` -> `route` per token).
- `threshold.ts`: decodes the mirror's `ProtobufEncoded` key (threshold / list, nested) and counts signatures by `public_key_prefix`. `limits.ts`: USD caps to token units (floor, `perTx <= perDay`, HBAR is `address(0)` in tinybars).
- Approvals changes (N7 files): `source: "owner"`, `ownerAction` and `signatures` on the payload, `ApprovalStore.setSignatures`, owner approvals publish to the agent topic (no take topic), and the Postgres store keeps the vault scope in `approvals.scope` (`take_id` is nullable, the foreign key stays). `Runtime.profileHooks` run after every saved profile; `buildMultisig(rt)` registers the one that proposes limits for a registered threshold owner with status `owner`.
- CLI: `npm run multisig -- create --threshold 2 --keys <pub1,pub2,pub3> --dry`, `propose <set-limits|set-adapter|approve-rule-template|withdraw|revoke-operator|pause|set-operator|set-feed|transfer-ownership|accept-ownership> --owner 0.0.x --dry` (offline, no database), `status <scheduleId|approvalId>`, `sign <approvalId> --signer 0.0.x`, `register`. No private key is read: holders sign in their own wallets.
- Tests: `src/multisig/multisig.test.ts` (KeyList bounds incl. fast-check, AccountCreate protobuf, EVM address derivation, the schedule payload of every action decoded through the vault ABI, signature status from mocked mirror keys and signatures, service flows, CLI), `multisig.pg.test.ts` and `src/services/multisig.test.ts` (Postgres, skipped without one).
- BLOCKERS (manual): creating the real threshold account and collecting signatures needs the key holders (their public keys, a funded payer, `LIVE_TX=1`, and each holder signing `ScheduleSign` in their wallet); the vault must be deployed (S1) and the current owner must send `transferOwnership(<threshold address>)` from its wallet before the schedule for `acceptOwnership` can succeed.

