# Handoff

> **Rule:** append to this doc by date and time (New York time), newest entry at the bottom. Under each entry, record what has been done, what decisions have been made, and what the next steps are.

---

## 2026-12-03 22:31 EST

### Done
- Repo initialized and pushed to [github.com/Ungter/Lives](https://github.com/Ungter/Lives) (`main`, first commit `6597771`).
- `PROPOSAL.md` and `Living-Takes-Proposal.pdf` at Draft v0.2 (build scripts in `pdf/`, gitignored).
- `env.example` for the must-have prototype; `.env` filled in by the user (gitignored).
- `npm run setup:hcs` created the agent HCS topic on testnet: `0.0.11722570`, message #1 is the `IDENTITY` record.
- `npm run doctor` readiness check added (`scripts/setup/doctor.ts`, commit `a1c8ca2`): 29 ok, 0 failing, 1 warning.
- Local tooling: Postgres `lives-pg` container (`pgvector/pgvector:pg17`, `vector` 0.8.7, persistent volume, auto-restart); Halmos 0.3.3 (uv); Foundry forge 1.10.1, with `%USERPROFILE%\.foundry\bin` added to the user `PATH` (new terminals only).

**Confirmed working:**
- Testnet operator `0.0.11706336` (999 HBAR) and borrower `0.0.11706354` (1,000 HBAR): ECDSA, keys match.
- Mainnet operator `0.0.10976106`: key matches, 0 HBAR (unfunded on purpose).
- All three accounts have unlimited auto-association, so no manual token associations are needed.
- Testnet SaucerSwap V1 router `0.0.19264`, V2 SwapRouter `0.0.1414040`, QuoterV2 `0.0.1390002`.
- Testnet tokens: WHBAR `0.0.15058` (8 dp), SAUCE `0.0.1183558` (6 dp), USDC `0.0.5449` (6 dp; the USDC Bonzo uses).
- Bonzo testnet LendingPool `0.0.4999355`, AddressesProvider `0.0.4999346`, DataProvider `0.0.4999382`: pool not paused, 6 reserves.
- Mainnet USDC `0.0.456858` (6 dp).
- Anthropic key valid; `claude-sonnet-5-5` and `claude-haiku-5-5` available.
- OpenRouter key valid; `google/gemini-embedding-2` returns 1,536 dimensions.
- SODAX and Pyth keys set (not validated yet).

### Decisions
- Project: Living Takes, targeting the Hedera "Smartest DeFi Agent" track; scope is the must-haves M1–M11 in `PROPOSAL.md` §12.
- Flash executor (leverage loop, deleverage, collateral swap, liquidation + monitor) is a must-have (M11), on Bonzo testnet.
- Halmos verifies the vault, rule primitives, generated rule modules and flash executor; fast-check covers off-chain logic. Bend2 is not used.
- No on-chain Pyth on Hedera (unsupported since Aug 26, 2026): Chainlink + Supra on-chain, Pyth off-chain via Hermes.
- Polymarket via SODAX is a nice-to-have (N12); Predera is not integrated.
- Models: agent `claude-sonnet-5-5` at medium effort; mention/summary agent `claude-haiku-5-5` at high effort.
- Embeddings: Gemini Embedding 2 via OpenRouter at 1,536 dimensions.
- Mainnet is funded last, with roughly $25–40, only when the SODAX legs are built.

### Next steps
1. Seed Bonzo testnet reserves (wrap HBAR → WHBAR → deposit; also USDC).
2. Open the borrower's max-LTV position so the liquidation monitor has a target.
3. Scaffold the agent services and install the must-have packages (Hedera Agent Kit v4, AI SDK, Bonzo plugin, SODAX SDK, viem, Hermes client, pg/pgvector/pg-boss, Next.js, React Flow).
4. Start the flash executor contracts and Halmos tests (M11).
5. Validate the SODAX and Pyth keys on first use; resolve the Stader HBARX testnet **[verify]**.
6. Fund the mainnet account when the SODAX legs are ready.

---

## 2026-12-04 02:07 EST

### Done
Must-have build M1–M11 integrated on `main`; commits `33ac496`..`b13eeb5` (dependencies first, README last; the `handoff.md` commit `e059e44` sits inside the range). Nothing pushed. No transaction sent live: every send path is covered by mocks and dry-run only.

**Per M:**
- **M1 intake:** Hono API + SSE (`src/api`), Next.js app (`web/`: composer, proposal review, take detail with evidence graph, profile editor). `npm run dev` served `/meta` and `/takes` on :8787. No HashPack/X OAuth.
- **M2 thesis:** `src/agent/thesis`, deterministic rule enforcement; API passes retrieved memories in (`src/services/api.ts`).
- **M3 planner:** `src/agent/planner` (risk-dial instruments, weight normalizer, plan DAG), venues in `src/venues` (SaucerSwap V1/V2, Stader HBARX, SODAX async intents, registry filtered by capability matrix), live read-only quotes. SODAX submission still needs a wallet-bound gateway.
- **M4 executor:** `src/executor`, simulation-gated, sagas, batching, async intents, exit/trim, idempotent ledger. Dry-run only.
- **M5 policy:** `src/policy` four-stage engine shared by planner and executor; HAK v4 hooks; Stader, SaucerSwap position-manager and FlashExecutor decoders (`src/services/decoders.ts`, `src/services/toolkit.ts`); venue allowlist.
- **M6 HCS:** `src/hcs` envelope builder, dry-run-first publisher, timeline reader; added `TOOL_AUDIT` type. Dry-run only.
- **M7 watcher:** `src/watcher` kill-condition engine exits via `executor.exitTake`; `src/services/triggers.ts` fires armed conditional takes once; Pyth Hermes source `src/watcher/pyth.ts`. Live Pyth price source still missing (403 on key).
- **M8 evidence:** `src/agent/evidence` graph reducer, conviction scored in code, exit/trim/park-for-approval decisions; `src/services/agent.ts` with market sampler; graph seeded at take open.
- **M9 memory:** `src/memory` profile store + hybrid retrieval.
- **M10 README:** `README.md` status table, mermaid architecture, directory map, setup, pipeline, verification, safety switches, known gaps.
- **M11 flash executor:** `src/flash/` (Bonzo reads, strategy planner, simulation, gated `executeFlash`), contracts in the Foundry project, liquidation monitor `src/watcher/liquidation`, unexecuted deploy script.

**Verification (integrator, `npm run check`):** typecheck pass; vitest 661 pass, 14 skipped; forge 45 tests pass; Halmos 10/10; web build pass. `npm run demo:dry` ran end to end with the mock model and with the real model (2 LLM calls); sent no transactions; dry-run exit leaves the take row `open`.

**Reviewer verdict: FAIL.** Every check and M1–M11 passed; failure is process only: four commits exceed the size cap, and a clean `git status` could not be confirmed. At entry time `git status` shows a clean tree. The reviewer did not name the four; the largest commits by lines are `33ac496` (deps lockfile, 14,012), `ea95165` (web scaffold with lockfile, 8,992), `9b01c99` (flash, 2,341), `88246ba` (executor, 1,867).

### Decisions
- Layout by lane: `src/{api,agent,config,evidence,executor,flash,hcs,llm,memory,policy,services,shared,tools,venues,watcher}`, `contracts/` (Foundry), `web/`, `scripts/{demo,dev,setup}`; `src/services` composes the runtime and is the only place lanes meet; shared contracts live in `src/shared` (`schemas.ts`, `ports.ts`).
- Libraries: Hedera Agent Kit v4, Vercel AI SDK (Anthropic), viem, Hono, pg, vitest, fast-check, Foundry + Halmos, Next.js. OpenRouter used for embeddings only.
- Defaults: dry-run on, `LIVE_TX` off; every send path is gated by the shared policy engine and simulation.
- Single-user dev mode: one dev user, no auth; intake state lives in `watcher_state` with no migration; database-free dev fixture for the API.
- WHBAR (not native HBAR) is lent, borrowed and looped on Bonzo.
- Mainnet V2 quotes fail fast with `VenueRateLimitedError` when the public mirror keeps returning 429.
- Dry runs can optionally record dependent-step reverts as unverified (`948c206`).
- Deviations from `PROPOSAL.md`: no HashPack/X OAuth; Pyth price source is a manual source until the key works; Halmos `check_ceilDiv_isCeiling` is proven only below 2^24; Bonzo health-factor reader covers the operator account only; SODAX submission is idempotent per step key but has no wallet-bound gateway.

### Next steps
1. FIX LIST from the FAIL verdict: split or document the four over-cap commits, and confirm a clean `git status` (it was clean when this entry was written; `handoff.md` is the only file this entry touches).
2. Seed Bonzo testnet reserves (wrap HBAR → WHBAR → deposit; also USDC); reserves are not seeded.
3. Open the borrower's max-LTV position so the liquidation monitor has a target.
4. Deploy `FlashExecutor` to testnet (`FLASH_EXECUTOR_TESTNET` is empty).
5. First `LIVE_TX` runs, starting with the smallest swap and HCS publish.
6. Validate the SODAX and Pyth keys (Pyth currently 403).
7. Stader HBARX testnet **[verify]**.
8. Fund mainnet when the SODAX legs are ready.
9. Should-haves S1–S7 from `PROPOSAL.md`.

---

## 2026-12-04 18:50 EST

### Done
Pyth 403 fixed: Chainlink on Hedera now covers the pairs the Pyth key can't read. Commits `440d10b`..`5670444` (6), not pushed. No transaction sent.

- **Root cause:** Pyth grants are per market. The new key reads USDC, USDT, BTC, ETH and SOL. HBAR/USD, DAI/USD and LINK/USD get 403 `Not entitled: feed … (no grant accepts this feed)`. HBARUSD is not on the key's market list. When one feed in a Hermes request is denied, the whole request fails, and so does the SSE stream. So HBAR/USD broke every subscription it was part of.
- **`src/watcher/pyth.ts`:** when Hermes denies a feed with a 403, the source drops that feed and retries the rest. It reports a `NotEntitledError` for each affected pair. It now polls before it opens the stream, so the stream starts with only the feeds the key can read.
- **`src/watcher/chainlink.ts`:** new AggregatorV3 price source on Hedera, polled every 15 s. It has 7 testnet and 27 mainnet proxies; `description()` was checked live on all of them. On mainnet, HBARX/USD is derived as HBARx/HBAR × HBAR/USD.
- **`src/watcher/sources.ts`:** fallback chain. `src/services/runtime.ts` now uses Pyth first, then Chainlink.
- **`npm run doctor`:** now lists which feeds the Pyth key can read and checks Chainlink HBAR/USD. Result: 31 ok, 0 failing, 1 warning (mainnet operator unfunded).
- **Live read:** HBAR/USD and WHBAR/USD come from Chainlink at 0.0442. BTC/ETH stream from Pyth at about 1 tick/s.
- **SODAX key:** mainnet quotes succeed both with and without the key (10 USDC → 0.0002083 BTC), so quotes cannot validate it. Note that this quote implies about $48.0k/BTC, while Pyth shows $45.5k: about 5% worse at this size.
- **Verification:** typecheck pass; vitest 671 pass, 16 skipped; `LIVE_READ=1` Pyth and Chainlink tests pass.

### Decisions
- Price chain: Pyth comes first (streaming, real confidence), and Chainlink is the fallback. In a subscription, a pair moves to Chainlink only when Pyth cannot serve it at all (no feed, or not entitled), not on transient errors. `latest` falls through on any error.
- Chainlink ticks set publishTime to the time of the read and confidence to the feed's deviation band (0.5%, or 0.3% for stables). A round older than the 24 h heartbeat plus 30 min is stale. Reason: these feeds update only on deviation, so `updatedAt` would make HBAR look stale to the watcher's 120 s limit whenever the market is calm.
- Denied Pyth feeds are cached for the life of the process, so restart after the key's grants change.
- FIX LIST, commit size: documented rather than split. `33ac496` and `ea95165` are mostly lockfile, which can't be split in a useful way. Splitting `9b01c99` and `88246ba` would mean rewriting history that later commits build on.

### Next steps
1. Optional: add HBARUSD (and DAI/LINK if used) to the Pyth grants for streaming HBAR prices.
2. Seed Bonzo testnet reserves (wrap HBAR → WHBAR → deposit; also USDC). These are the first live transactions, so get the operator's go-ahead first.
3. Open the borrower's max-LTV position so the liquidation monitor has a target.
4. Deploy `FlashExecutor` to testnet and set `FLASH_EXECUTOR_TESTNET`.
5. First `LIVE_TX` runs, starting with the smallest swap and HCS publish.
6. Check SODAX fees and minimums at small sizes before building the SODAX legs (the quote was about 5% off the oracle price).
7. Stader HBARX testnet **[verify]**.
8. Fund mainnet when the SODAX legs are ready.
9. Should-haves S1–S7 from `PROPOSAL.md`.

---

## 2026-12-04 18:57 EST

### Done
- Pushed `main` to origin (`6597771..6d8529b`, 71 commits).
- Started seeding Bonzo testnet and stopped before sending anything: **Bonzo testnet cannot price any asset**, so a borrower position can't be opened. No transaction sent.
  - The AaveOracle `0.0.4999377` has no asset source for any of the 6 reserves. Its fallback, the Supra adapter `0.0.4999375`, reverts `UnsupportedAsset()` for all of them. The addresses match Bonzo's docs (`docs.bonzo.finance/hub/developer/bonzo-lend/lend-contracts`), and their Chainlink source list is mainnet only.
  - All six reserves (XSAUCE, USDC, KARATE, HBARX, SAUCE, WHBAR) have zero liquidity and zero debt.
  - Effect (Aave v2): borrow, liquidationCall, leverage-loop flash loans (mode 2), and `getUserAccountData` for any account with collateral all revert. Still working: deposit, withdraw without debt, and mode-0 flash loans.
- Fork tests (`npm run contracts:fork`, 9/9 pass):
  - `test_fork_oracleCannotPriceAnyReserve` pins the current state and will fail once Bonzo prices its reserves.
  - `test_fork_chainlinkSourcesPriceTheReserves`: acting as the oracle owner, `setAssetSources([WHBAR, USDC], [Chainlink HBAR/USD, USDC/USD])` makes both price correctly. The Chainlink feeds are USD with 8 decimals, which matches `BASE_CURRENCY_UNIT` 1e8.
- `npm run doctor` now warns: `oracle cannot price WHBAR, USDC: borrowing and liquidations revert on testnet` (31 ok, 0 failing, 2 warnings).
- Commits `a5e1cf5`..`06e563a` (3) plus this entry, not pushed.

### Decisions
- No reserve seeding for now: without borrowing, deposits only lock HBAR, and they make the operator's health-factor reads revert.
- Only the oracle owner (`0xbe058ee0884696653E01cfC6F34678f2762d84db`) can set prices.

### Next steps
1. Choose how to unblock M11 (needs the user's call):
   - (a) Ask Bonzo (Discord) to point the testnet AaveOracle at Chainlink's Hedera testnet feeds (HBAR/USD `0x59bC…2B4a`, USDC/USD `0xb632…B6B5`).
   - (b) Run the M11 demo on a local Hedera testnet fork with the oracle sources set as the owner (the real Bonzo contracts, no live transactions).
   - (c) Skip borrowing: seed deposits only and demo the mode-0 collateral swap.
2. Deploy `FlashExecutor` to testnet (does not depend on the oracle).
3. First `LIVE_TX` runs: smallest SaucerSwap swap and an HCS publish.
4. The remaining items from the 18:50 entry (SODAX fees, Stader **[verify]**, mainnet funding, S1–S7).

---

## 2026-12-04 19:54 EST

### Done
- Pushed `6d8529b..ef2496b` (the oracle-blocker commits).
- The user chose option (b): **M11 now runs end to end on a local fork of Hedera testnet** (`npm run demo:fork`). Commits `b80076e`..`cc48d4a` (9) plus this entry.
- **New blocker found on the fork:** Bonzo testnet's incentives controller (`0xdfd4…b760`) rejects every aToken call in `handleAction` with `CALLER_NOT_AUTHORIZED`. So on real testnet, deposits revert too, not only borrows.
- **`src/fork/`:**
  - `forwarder.ts`: a JSON-RPC forwarder in front of Hashio that uses hedera-forking's HTS emulation (HtsSystemContract at 0x167, HIP-719 proxies, token slots served from the mirror node). Long-zero contracts that are not tokens (the WHBAR helper, the SaucerSwap router) keep their real storage. Block headers get the Cancun fields the relay leaves out.
  - `anvil.ts`: starts anvil.
  - `mirror.ts`: fork-backed `MirrorClient` (calls, logs, balances from the fork; metadata from the real mirror).
  - `sender.ts`: `TxSender` that sends by impersonation and turns HTS Transfer logs into balance changes.
  - `cheats.ts`: deal HTS balances through emulation slots, deploy, send as any account.
  - `bonzo.ts`: patches the incentives controller to a no-op; points the oracle at `MockAggregator` feeds seeded from Chainlink testnet answers; sets the SaucerSwap WHBAR/USDC pair to the oracle price (testnet quotes about $2.50 per HBAR).
- **Demo run (agent code: `planFlash`, `executeFlash`, policy engine at risk dial 3, liquidation monitor, Chainlink price source):**
  - An LP seeds 50k USDC and 1M WHBAR.
  - The borrower puts up 5,000 WHBAR and borrows 162 USDC at 99% of max LTV (health factor 1.077).
  - leverageLoop 150 USDC: settled, HF goes from no debt to 3.12.
  - deleverage 75 USDC: settled, HF 3.12 → 5.43.
  - collateralSwap WHBAR → 50 USDC: settled, HF 5.43 → 5.41.
  - HBAR drops 12% (borrower HF 0.948). A price tick reaches the monitor, which liquidates within 3 s: settled, profit 3.56 USDC, borrower HF back to 1.056.
  - 4 FLASH_EXECUTED envelopes built (mock HCS publisher). Nothing sent to Hedera.
- **Verification:** typecheck pass; vitest 682 pass, 17 skipped; `FORK_TESTS=1` vitest on `src/fork` passes; forge 45 pass; `contracts:fork` 9/9 pass.

### Decisions
- Fork liquidity comes from a fork-only LP address, so the operator's position stays clean for the strategy runs.
- `LIVE_TX=1` is set only in the demo's in-process env, and only the fork sender ever sees it: no Hedera client is created.
- Bonzo reserves the demo does not use get a placeholder feed at $0.01, because Bonzo prices every reserve a borrower touches.
- WHBAR is dealt rather than wrapped: the emulation implements only the int64 `mintToken`, and the WHBAR helper calls the uint64 one.
- A Foundry fork test for the deposit revert was dropped, because hedera-forking's Foundry flavor cannot `deal` HTS tokens. The revert was traced on the anvil fork instead (see README).

### Next steps
1. Record the 5-minute demo video from `npm run demo:fork` (plus `demo:dry` for M1–M10).
2. Report both Bonzo testnet issues to Bonzo (oracle sources, incentives controller). Once they are fixed, the live testnet steps run unchanged.
3. Deploy `FlashExecutor` to testnet (works today; strategies stay blocked by Bonzo).
4. First `LIVE_TX` runs: smallest SaucerSwap swap and an HCS publish.
5. SODAX fees at small sizes, Stader **[verify]**, mainnet funding, S1–S7.

---

## Lane X: N3 conditional takes

- Added `src/conditional/*`, migration `030_conditional_takes.sql`, `POST /takes/conditional`, `POST /takes/:id/cancel`, `GET /takes/conditional`, `scripts/takes/cli.ts` (`takes:arm|armed|cancel`).
- SODAX gateway gained limit-order encoding (`encodeLimitOrderIntent`, `swaps.createLimitOrder` with an injected wallet provider) and `cancel`; `VenueAdapter.intent.cancel?` added to ports.
- Decisions: limit orders only for `<` entries (they fill at the limit or better); a fill marks the take `open` without executor ledger rows; no new TakeStatus (cancelled is `rejected` + reason, trigger state `cancelled`).
- Open: [verify] which hash SODAX `getStatus` keys on for limit orders; submitting/cancelling needs a wallet-bound gateway (not built).

## Lane M: S5 nightly memory consolidation

- Added `src/memory/consolidate.ts` (gather, prompt, `normalizeDiff`, apply, `consolidate`, `runNightlyConsolidation`), `src/memory/diffs.ts` (records, git-style `renderDiff`, `confirmDiff`), `src/memory/cli.ts` (`npm run memory:consolidate -- [--dry] [--user=] [--day=]`), `src/api/memory-routes.ts` (`/memory/diffs`, `/memory/diffs/:id`, `/memory/diffs/:id/confirm`, `/memory/consolidate`), migration `020_memory_consolidation.sql`, `MemoryDiffSchema` in `shared/schemas.ts`, `registerConsolidationJob` in `services/cron.ts` (one line in `dev.ts`).
- Decisions: one diff per user and UTC day (unique index); rule checks run in code after the model (untrusted never promoted, provenance clamped, outcomes from realized P&L); hard rules plus `tauTrim`/`tauExit` are proposals confirmed with `ownerSig` (presence only, like profile saves); only `preferredVenues` and `trimPct` apply directly. The hash covers `{userId, day, diff}`, not apply results. MEMORY_DIFF carries counts and the hash only.
- Open: no UI for the diff view (backend only). Applying memories needs `OPENROUTER_API_KEY`. `ownerSig` is not verified cryptographically (same gap as profile saves).

## Lane X: N1 X bot intake and thread follow-ups

- Added `src/xbot/*` (grammar, X API client, store, bot, messages, text, binding, routes, tokens, cli), `src/services/xbot.ts`, migration `031_xbot.sql` (`xbot_replies`, `bind_challenges`, unique `users.hedera_account`), `src/agent/thesis/fade.ts` (`compileThesis(..., {fade: true})`), env `X_REDIRECT_URI`, `--only=xbot`, `npm run dev:xbot|xbot:once|xbot:parse`, `/bind/x/start`, `/bind/x/complete`, `/bind/wallet`, `/bind/status`. Details in docs/modules.md "X bot (N1)".
- Decisions: the mention post id is the idempotency key three times over (`mentions` unique row locked `FOR UPDATE`, take id from `takeSeedForPost`, `xbot_replies.reply_key`), so a crash anywhere retries safely and a reply is at most once. `TakeService.compose` now derives the take id from `meta.postId`. `fade` inverts the model's drafted stance in code and drops the original side's price-cross kill conditions; a bullish post faded below risk dial 3 is rejected (it is a short). Mentions older than 30 minutes are ignored (a bot that was down must not trade on stale commands). Follow-ups poll `hcs_messages` (works across processes, includes dry-run rows); an opening the command reply already announced and exits/trims requested through X are not repeated. API cost goes to `spend_records` (`kind data`, `asset X_API`), 24 h budget $5. Replies replying to the mention keep the $0.010 summoned-reply price; no URLs or @handles are ever posted.
- Open: not run against the real X API (fake `fetch` only). A take that needs clarification must be answered in the app (the fading service is not used by `/takes/:id/clarify`). HashPack's exact `signMessages` format is untested: the verifier accepts raw or Hedera-prefixed messages and hex/base64/`SignatureMap` signatures. Threshold-key accounts cannot bind a wallet until N8. Policy and profile still resolve through the runtime's single user (`rt.userId`), not the bound user.

## Lane M: N6 Skeptic agent

- Added `src/agent/skeptic/*` (schema, prompt, verdict, review, record, fade, index), `src/services/skeptic.ts`, migration `022_skeptic_fades.sql`, env `SKEPTIC_IDENTITY`. `TakeService` runs the review between plan and confirm (`ServiceDeps.skeptic`, `ApiDeps.skeptic`, built by `buildApiDeps` when `SKEPTIC_ENABLED`), stores it in `intake.skeptic`, exposes `take.skeptic` and `GET /takes/:id/skeptic`, and gates `confirm`/`approve` (`POST /takes/:id/confirm {acknowledgeSkeptic}`). The demo script gained one scripted empty-objections answer.
- Decisions: consequences are a pure function of objection kind and severity (high wrong_sign_leg / missing_kill_condition blocks, other medium/high needs confirmation, low is a note); code adds its own missing-kill-condition block; a Skeptic that cannot run asks the owner (fail closed); a rebuttal never waives a block; one revision round (thesis + planner re-run with the objections as untrusted memories), at most 3 LLM calls; SKEPTIC_REVIEW is published when the review runs (creates the take topic at compose); evidence nodes are findings (standing) / dead_ends (resolved by revision) and do not move conviction; the fade is paper-only, one per take, opened from the final round's high-severity objections.
- Open: `services/xbot.ts` builds its `ServiceDeps` by hand, so X-bot takes are not reviewed until it passes `skeptic: api.skeptic` (lane X); no UI for the review (backend only); the ERC-8004 id is only a config hook until lane X's identity module supplies it.

## Lane X: N7 scheduled-transaction approvals

- Added `src/approvals/*` (types, schedule builders, store, service, saga resume, routes, CLI), migration `032_approvals.sql`, `getMirrorSchedule` in `lib/mirror.ts`, optional `ExecutorDeps.approvals`, `Runtime.approvals`, `ApiDeps.approvals` + `/approvals` routes, cron `approvals-sync` in `dev.ts`, `npm run approvals`. Details in docs/modules.md "Scheduled-transaction approvals (N7)".
- Decisions: the ScheduleCreate is paid by the operator (admin key = operator key, so it can `ScheduleDelete`) but the scheduled transaction's payer is the OWNER (`setPayerAccountId`): with the operator as scheduled payer the call would run from the operator and nothing would need the owner's signature. One active approval per step idempotency key (partial unique index); an identical `ScheduleCreate` is deduplicated by the network, so a crash between submit and bookkeeping does not create a second schedule. The saga is not special code: resolved approvals re-run the plan with `resume: true` and the executor's reconcile settles the approved step from the approval (no tx id, planned amounts), so compensation, take status and HCS follow the existing paths. A needs_approval step now pauses the plan at that step (earlier steps run, take `partial`, or `armed` when nothing settled); dry runs record the approval and report the take `armed`.
- Open: the SDK does not restore expiry/waitForExpiry when decoding ScheduleCreate bytes (tests read the protobuf); amounts of an approved step are the planned quote floor, not the receipt (the scheduled transaction's record is not read); parked conviction trims/exits keep the in-app approval; vault mode wraps `vault.execute`; no UI; nothing run against a real network. BLOCKER (manual): HashPack's `ScheduleSign` UX **[verify]** needs a human with HashPack and a funded owner account (`npm run approvals -- sign <id>` with the borrower key is the scripted stand-in, live only with `LIVE_TX=1`).


## Lane M: N9 saved macro skills

- Added `src/skills/*` (schema, expand, store, from-take, example, service, port, cli), `src/tools/macro-tools.ts` (`list_macros_tool` plan phase, `run_macro_tool` execute phase; router names + table rows appended, `ToolDeps.macros`), `src/api/skills-routes.ts` (`GET /skills`, `GET|POST /skills/macros`, `POST /skills/macros/:id/run`; `ApiDeps.skills`), `src/services/skills.ts` (wired in `buildApiDeps` and `createToolDeps`), migration `023_skills_macros.sql`, `npm run skills`. Details in docs/modules.md "Macro skills (N9)".
- Decisions: venue/action are never parameterizable and come from the router allowlist (no `hedera_core`); asset parameters need an explicit `allowed` list; the invocation id is part of every step id so keys are fresh per run (same id = idempotent retry); the model never sets notional USD, dry-run or addresses; amounts of dependent steps use `$stepOut` (quoted minimum of the earlier step) because the executor does not resolve `amountInFromStep`; a macro row whose hash no longer matches is refused. Policy is not special-cased: the executor's own gates run per step (verified with a policy that denies step 2 at run time: step 1 runs, step 2 is denied, step 1 is compensated).
- Open: macro takes have no `legs`, so `exitTake` cannot unwind them; no UI; the CLI/API pass `notionalUsd` from the caller (owner), the tool path uses oracle values only; the example macro is mainnet-only (Stader); the vault/typecheck error in `src/vault/vault.test.ts` at the time of writing belongs to lane V.


## Lane X: N5 ERC-8004 identity + reputation, HCS-14 UAID

- Added src/identity/* (registries, abis, uaid, registration, calldata, signing, reputation, outcomes, store, service, routes, cli), src/services/identity.ts (identity-scoped policy engine + senders), migration 033_identity.sql, ApiDeps.identity + /identity and /.well-known/agent-registration.json routes, cron reputation-sweep in dev.ts, the Skeptic identity resolver in services/api.ts, npm run identity. Details in docs/modules.md 'Identity and reputation (N5)'.
- Decisions: the official registries already exist on Hedera testnet (0.0.7919997 / 0.0.7919998, verified on the mirror node), so nothing is vendored or deployed; the UAID is implemented locally and cross-checked against the standards SDK; registry calls go through their own policy engine (allowlist = the two registries) because the runtime engine would need runtime.ts/decoders.ts edits that lane V has uncommitted; feedback must come from a non-owner account (the registry reverts self-feedback), so the borrower account is the reporter and a record with reporter == owner is marked blocked_self_feedback and never sent.
- Open: nothing registered or sent (BLOCKERS in docs/modules.md); the IDENTITY record is a later message on the agent topic, not #1 (setup:hcs already wrote an unsigned one); the Skeptic shares the operator as owner; Hedera DID issuance is documented only; the vault codehash is read from contracts/out and is omitted until the contracts are built.

## Lane M: N4 x402-paid data and the evidence feed for sale

- Added `src/x402/*` (types, signer, client, store, news, feed, server, cli, index, testkit), `src/services/x402.ts`, migration `024_x402.sql`, env `X402_SELL_ASSET`, `npm run x402`, `GraphMeta.cost` (+ `FindingInput.cost`, `RawEvidence.cost`), `SpendQuery.assetPrefix`, the policy engine's x402 rule (`kind: "x402"` at postNormalize; `PolicyEngineDeps.x402Caps/x402Origins`, passed by runtime.ts), `MarketSamplerDeps.news` (sampler pays for news per take), `ApiDeps.x402` and `GET /x402/takes/:id/evidence`. Details in docs/modules.md "x402 data purchasing (N4)".
- Decisions: the official `@x402/*` v2 packages do the protocol; the wrapper owns selection (cheapest acceptable Hedera `exact` option in USDC/HBAR), the policy gate, and accounting. Dry-run is the default and returns `payment_required_dry_run` before anything is signed; live needs `LIVE_TX=1` and the operator signer. The spend ledger is the existing `spend_records` (kind `data`, asset `x402.<sym>`, filtered by prefix) so the X bot's API spend does not share the x402 budget. With no `X402_NEWS_ENDPOINTS` the engine refuses every x402 payment (empty origin allowlist), so the agent cannot pay arbitrary discovered APIs. An answer that never arrives after paying is `indeterminate` and counts against the caps. Selling answers 404/400 before asking for payment and releases the body only after settlement. The paid feed includes the goal node (the take's own text), so it stays off unless the owner sets `X402_SELL_ENABLED`.
- Open / BLOCKERS (manual): a facilitator (Blocky402 or a self-hosted reference facilitator) and its URL in `X402_FACILITATOR_URL`; a funded payer (HBAR, or testnet USDC `0.0.429274` from Circle's faucet, plus token association) on the operator account; a real x402 news endpoint in `X402_NEWS_ENDPOINTS` (and its `?symbols=` contract); for selling, a public `AGENT_PUBLIC_URL` and a payee account associated with the sell token. Nothing was sent or paid; all tests use a local fake seller and facilitator. **[verify]** the facilitator's `/supported` fee payer on Hedera and HBAR (`0.0.0`) support.

## N2 tokenized stock legs (lane X)
- Added `src/stocks/*`, `src/api/stocks-routes.ts`, `src/catalog/sodax-stocks.ts` (generated), `scripts/setup/refresh-sodax-stocks.ts`, migration `034_stock_eligibility.sql`, env `STOCK_FAILURE_MODE` / `STOCKS_OWNER_ADDRESS`, `PolicyEngineDeps.stocks`, `PlannerDeps.stocks`. Details in docs/modules.md "Tokenized stock legs (N2)".
- Nothing was sent; tests use mocked venues and senders. Open: mainnet funding, the account's SODAX stock eligibility, legal review of the blocked jurisdictions, `$5` floor against real solver rejections.

## N10 additional bridges (lane X)
- Added `src/venues/bridges/*` (README with the research, types, chains, tokens, abi, status, adapter, layerzero, ccip, axelar, policy, cli, tests), venues `layerzero`/`ccip`/`axelar` (schemas, networks matrix, `VENUE_MIN_DIAL` 1, router tools + `toolNameForStep`), `DecodedCall.bridge` + `PolicyEngineDeps.bridges`, `PlanBasketExtras.bridgeIn.via`, `VenueDeps.bridges`, env `BRIDGE_DEST_ADDRESSES` / `BRIDGE_MAX_PER_TX_USD`, `npm run bridges`, `bridge_status_tool`, Pyth aliases `USDT0/USD` and `AXLUSDC/USD`. Details in docs/modules.md "Additional bridges (N10)".
- Decisions: bridge tokens outside the planner catalog (USDT0, FRNT, xGold, CCIP-BnM, axlUSDC) are added only to the policy/executor/tool catalog (`withBridgeAssets`); no migration. Bridge-out is an EVM step, bridge-in an `asyncIntent` the user's wallet signs on the source chain. CCIP has no bridge-in (needs per-chain routers). Fees are attached exactly (OApp and CCIP require it). The recipient rule defaults to the operator's EVM address on every EVM chain (ECDSA key).
- Open / BLOCKERS (manual): mainnet HBAR and a token balance; destination-chain wallets (`remoteSigner`) and `BRIDGE_DEST_ADDRESSES`; the first live send per protocol (Axelar fee scaling 10^10 **[verify]**, HTS allowances, CCIP extraArgs V2). Nothing was sent; the CLI and tests only read.

## N12 Polymarket legs (lane X)
- Added `src/polymarket/*` (gamma, forecast, edge, policy, eligibility, clob, stream, envelopes, redeem, bridge, float, service, adapter, step, config, cli, testkit, tests), `src/services/polymarket.ts`, `src/tools/polymarket-tools.ts`, migration `035_polymarket.sql`, env `POLYMARKET_*_URL` / `POLY_MIN_LIQUIDITY_USD` / `POLY_MAX_SPREAD` / `POLY_MIN_DAYS` / `POLY_MAX_DAYS` / `POLY_FEE_RATE` / `POLY_SODAX_ROUTE` / `POLY_POLYGON_ADDRESS` / `POLY_SWEEP_HOUR_UTC` / `POLY_MIN_TRANSFER_USD`, `PolicyEngineDeps.polymarket`, `PlannerDeps.polymarket`, `Runtime.polymarket`, `EvidenceAgentDeps.onConviction`, router tools (`polymarket_search/orders/trade/move_order/cancel_order`), `npm run poly`. Details in docs/modules.md "Polymarket legs (N12)".
- Decisions: the plan step is a weight-0 async intent that never fails the plan (a failed step would make the executor unwind the other legs); orders are funded from the float, not the take's notional; spend is recorded under kind `trade` with asset `poly.USDC` (the DB check constraint allows no new kind), so Polymarket spend also counts against the profile's trade caps; sizes are whole cents of shares and a Kelly size below the market minimum order (5 shares) is skipped (a $25 float at quarter Kelly only trades with a large edge); fills come only from the user stream (an immediate match is delivered there too) so nothing is counted twice; a move only adds its extra cost to the budgets; cancelled orders keep their recorded spend (conservative); `view` of the float is the ledger, reconciled to the CLOB collateral balance in live mode.
- Open / BLOCKERS (manual): mainnet funding (about $25-40), the owner's Polymarket Deposit Wallet and Session Key (signature type POLY_1271 **[verify]**), the owner signing pUSD withdrawals and redemptions (the Session Key cannot withdraw: sweeps park as `awaiting_owner`), an eligible account (this machine's geoblock check says blocked: US/VA; open question 12), a wallet-bound SODAX gateway and the third-party recipient (open question 11; `POLY_SODAX_ROUTE`), a Polygon signer for the sweep's SODAX deposit. Nothing was sent or traded: tests use mocks; the CLI and `LIVE_READ=1` tests only read Gamma, the public book, the geoblock endpoint and the Bridge asset list.

## S1 TakeVault (lane V)
- Added `contracts/src/TakeVault.sol`, `interfaces/ITakeVault.sol`, `libraries/ExitMath.sol`, `adapters/{AdapterBase,SaucerSwapV1Adapter,SaucerSwapV2Adapter,StaderAdapter,BonzoAdapter}.sol`, `script/DeployTakeVault.s.sol` (never executed), Foundry tests (`TakeVault.t.sol`, `Adapters.t.sol`, `ExitMath.t.sol`, `TakeVault.invariant.t.sol`), Halmos (`test/halmos/TakeVault.halmos.t.sol`, `TakeVaultHalmosMocks.sol`), `src/vault/*`, the executor's vault routing, `createTakeVaultDecoder`, `npm run demo:vault`. Details: docs/modules.md "TakeVault (S1, lane V)" and contracts/README.md.
- Decisions: the vault checks its own balances after every adapter call (the adapter is never trusted); `exit` is exempt from limits and pause and each route is independent (a failed route leaves the take open for a retry); `minOut` comes only from owner-set feeds (no feed or a stale or non-positive or incomplete answer fails the route); day window = UTC day (`timestamp / 1 days`), not rolling; `_consume`, `_measure` and `_exitMinOut` are `virtual` only so the Halmos suite can build broken vaults and prove its properties catch them.
- Open / BLOCKERS (manual): deploy and owner setup (see docs/modules.md), audit, feeds for more tokens, SODAX-from-contract **[verify]**. Nothing was sent: the demo and tests run on a local anvil fork or mocks.

## N8 threshold-key vault owners (lane X)
- Added `src/multisig/*` (keys, account, actions, threshold, limits, service, store, CLI), `src/services/multisig.ts`, migration 036, `npm run multisig`; extended N7 approvals (`source: "owner"`, `ownerAction`, `signatures`, `setSignatures`, vault `scope` column) and `Runtime.profileHooks`. Details: docs/modules.md "Threshold-key vault owners (N8, lane X)".
- Decisions: no contract change (TakeVault already has two-step ownership with tests); the owner account has no alias so its EVM address is long-zero; each key holder signs their own `ScheduleSign` (the approvals `bytes` call is for single owners); owner approvals are vault-scoped (`approvals.scope`, `take_id` NULL, FK kept so `TRUNCATE takes CASCADE` still wipes take approvals) and publish to the agent topic; signature progress is read from the mirror's `public_key_prefix` entries against the account's decoded key; profile caps only trigger limit proposals when `diffProfile(...).hard` contains `caps` and the registered owner status is `owner`; an identical pending proposal is reused, an executed one never blocks proposing it again.
- Open / BLOCKERS (manual): the key holders (public keys, a funded payer, `LIVE_TX=1`, each holder signing in their wallet), a deployed vault and the current owner's own `transferOwnership(<threshold address>)` transaction. Nothing was created or sent: tests use mocked mirror responses and in-memory or test-schema Postgres stores.

## Fixups to lanes M and X (review items)
- Done: Skeptic into the X bot + `confirm [take]` command + typed `skepticHold` on conditional arm; `installMultisig` in `dev.ts`; nightly consolidation without embeddings (`deferMemoryWrites`); macro runs record legs with exit routes (`src/skills/legs.ts`); owner-approved conviction decisions go to N7 (`DecisionMeta.ownerApproved`, approval `source: "decision"`, resumer re-runs the unwind); policy judges a take against its owner's profile (`profileFor`); chained Polymarket test. Details: docs/modules.md "Fixups to lanes M and X".
- Decisions: the X reply for a Skeptic hold quotes objection kinds only; the approved-decision approval reuses the step approval machinery (the executor schedules the unwind step, the saga re-runs it) instead of a new tx builder; macro legs are only opening steps whose result is not cash or consumed by a later step.
- Open: spend caps are still global across users; a resumed conviction exit has no conviction meta in its envelope; X `confirm` has no per-take Skeptic history beyond the stored review; nothing was sent live.

## S2 Rule modules (lane V)
- Added `contracts/src/rules/*` (`PriceCross`, `HealthFactorBelow`, `TimeAfter`, `DrawdownBelow`, `RuleModule`, `RuleModuleFactory`, `RuleTypes`), `script/DeployRuleModuleFactory.s.sol` (never executed), Foundry tests (`RuleModule.t.sol` incl. the vault integration), Halmos (`halmos/RuleModule.halmos.t.sol`, `RuleHalmosMocks.sol`), nine broken modules in `halmos/broken` and `scripts/dev/strength-check.mjs` (`npm run contracts:strength`), `src/rules/*` (compile, spec, encode, artifacts, service, store, wire, decoder, cli, tests), `src/services/rules.ts`, `RULE_FACTORY_<NETWORK>`, `Runtime.ruleFactory` / `Runtime.sender`, the `rule-keeper` cron job, `npm run rules`. Details: docs/modules.md "Rule modules (S2, lane V)" and contracts/README.md.
- Decisions: parameters are storage and modules are EIP-1167 clones of one implementation whose only immutable is its factory, so one approved code hash covers every composition and implies "made by that factory" (`initialize` is factory-only, once, with a validated tree); primitives are libraries (provable per primitive) over a flat node tree with a child bitmask (max 16 nodes, one parent each); everything fails closed (unusable data = not triggered); the optional secondary price feed is unset by default (Supra is unverified on Hedera); `DrawdownBelow` uses `navValue()` against the `entryValue` recorded at `openTake` (whole vault, no vault change); a module needs no allowlist entry (the vault authorizes the code hash), so `registerRule` is decoded without a contract; `install` uses chain state, not a ledger, for idempotency; the watcher keeps evaluating on-chain conditions too.
- Open / BLOCKERS (manual): deploy the factory (funded key, `LIVE_TX=1`, `--broadcast`) and confirm CREATE2 and the implementation address on Hedera **[verify]**; the vault owner approves the module code hash once (S4: `moduleCodehash`, was `cloneCodehash`; `npm run rules -- hashes --factory <addr> --verify` first); a second independent feed for the optional secondary; audit. S4 plugged its schedule re-arm into `RuleModule._afterPoke`. Nothing was sent: tests use mocks, a local anvil chain and test schemas.


## S4 HSS self-scheduling (lane V)
- Added `contracts/src/interfaces/IHederaScheduleService.sol` (HIP-1215 functions, selectors, response codes with sources), `contracts/src/rules/RuleSchedule.sol` (inherited by `RuleModule`: `arm`, `reclaim`, `receive`, capacity search, events), `contracts/test/mocks/MockScheduleService.sol` (etched at `0x16b`), `contracts/test/RuleSchedule.t.sol`, Halmos `check_poke_rearms_iffOpenAndNotTriggered_targetIsItself` plus four broken variants in `scripts/dev/strength-check.mjs`; `src/rules/schedule.ts` (`createScheduleKeeper`), migration `010_rule_schedule.sql`, `RuleStore.scheduleRows/recordSchedule`, `registerRuleScheduleJob` in `src/services/cron.ts` (+ one line in `dev.ts`), `RULE_SCHEDULE_CHECK_SEC` / `RULE_SCHEDULE_GRACE_SEC`, `npm run rules -- schedule`.
- Decisions: **modules are full contracts, not EIP-1167 clones any more** (the testnet bug hiero-consensus-node#27263: a schedule booked from a delegatecall frame fails at execution; a proxy runs the module in exactly that frame). `RuleModuleFactory` CREATE2s `new RuleModule(factory)`; `moduleCodehash()` (alias `cloneCodehash()`) is the one hash to approve; the TS side reads `predict`/`moduleCodehash` from the factory and falls back to the artifacts (`predictModuleAddress` takes `initCodeHash`). One schedule per module, never stacked; periodic 900 s; the exact `TimeAfter` deadline when it comes first; the module is the payer and holds its own HBAR reserve (`MIN_RESERVE` 2 HBAR) because `scheduleCall` pays from the caller, and `reclaim()` returns it to the vault after the take closed. A rule that fired but left the take open is not re-armed on-chain (spec: re-arm only while open and not triggered); the keeper pokes it again. The vault was not changed (no `fundRule`): re-proving its Halmos invariants was not worth a convenience.
- Open / BLOCKERS (manual): send HBAR to each module (owner or operator transfer); deploy the factory; on testnet confirm that a schedule booked from the module's own frame executes, what a booking and a full module deployment cost, and that gas used (not the limit) is charged. The keeper-module alternative for HSS throttling is documented, not built. Nothing was sent: Foundry with the mock HSS, Halmos, a local anvil chain and Postgres test schemas.

## S7 Rule-triggered flash deleverage (lane V)
- Added `contracts/src/interfaces/IFlashExecutor.sol`, `contracts/src/rules/DeleverageRuleModule.sol` + `DeleverageRuleModuleFactory.sol`; changed `FlashExecutor` (`onlyOperatorOrVault`: the registered vault is the position owner and receives every output), `TakeVault` (`setFlashExecutor`, `approveDeleverageTemplate`, `setDeleverageRoute`, `deleverage`, `runDeleverage`, `deleverageOf`, `previewDeleverage`; the `exit` body moved to `_unwind`), `ExitMath` (`fairIn`, `grossUp`), `RuleReasons.DELEVERAGE = 20`; Foundry `test/TakeVaultDeleverage.t.sol`; Halmos `test/halmos/{Deleverage.halmos.t.sol,DeleverageHalmosMocks.sol,FlashExecutorVault.halmos.t.sol}`; TS `src/flash/deleverage.ts`, `src/rules/deleverage.ts`, the variant in `src/rules/service.ts`, vault ABIs/encoders/client, `DELEVERAGE_*` env, `npm run demo:deleverage` (`demo:fork -- --vault`). Details: docs/modules.md "Rule-triggered flash deleverage (S7, lane V)" and contracts/README.md.
- Decisions: the vault, not the module or the committed route, computes the repayment from the pool's own health factor and liquidation threshold (`f = (T - HF) / (T - c*LT)`, +5%), clamped to the committed `maxRepay` and the debt, because a number fixed at registration cannot follow a gap move (the first fork run with a fixed number landed at HF 1.30 against a 1.5 target); the sale and its `minOut` come from the owner-set Chainlink feeds (`fairIn(grossUp(...))`); the variant is a separate contract and code hash (the owner approves it for registration AND for deleverage; the plain module can never deleverage) and the vault requires the HEALTH reason from the module's own `check()`; failure semantics: module caller -> `DeleverageFailed` + the committed full exit (500k gas guard so nobody can force it), owner/operator -> clean revert; `registerRule` of a deleverage-capable module needs the route committed first; the route is set once per take; one executor per vault (`FlashExecutor.vault` is one slot).
- Findings: the full-exit fallback cannot withdraw the collateral of a Bonzo position with debt outstanding (the first demo run's fallback showed it), so for levered takes a failed deleverage relies on the off-chain monitor; nested 256-bit divisions (`minOut(grossUp(x))`, `fairOut(fairIn(x))`) time out Halmos even with fixed divisors and amounts < 2**24, so they are fuzzed and fast-checked instead, while the vault still proves `minOut >= repay + premium` for symbolic prices.
- Open / BLOCKERS (manual): deploy the executor (and `setVault`) and the `DeleverageRuleModuleFactory`; the vault owner's `setFlashExecutor`, `approveRuleTemplate` + `approveDeleverageTemplate` of the factory's `moduleCodehash()`, and `setFeed` for the debt, collateral and collateral aToken; HBAR for each module; a testnet run (Bonzo's incentives controller and oracle currently reject deposits and pricing, README Known gaps). Nothing was sent: Foundry, Halmos, a local anvil fork of testnet and mocks.

## S3 Contract factory (lane V)
- Added `src/factory/*` (templates, workdir, tools, pipeline, ship, deploy, fork, strength, agent, store, wire, cli, fixtures, tests), `tools/factory-agent/*` (isolated Claude Agent SDK package with its own lockfile: the SDK peer-requires zod 4; `policy.mjs` is the sandbox), `contracts/test/halmos/PerTakeBase.sol`, `BrokenLeaves` in `broken/BrokenRules.sol`, migration `011_factory.sql` (`factory_jobs`, `rule_modules.test_hash/code_hash/factory_job_id`), `RuleStore.markOffchain`, `readRuleArtifacts(root, variant, outDir)`, `npm run factory`, `.factory/` in `.gitignore`. Details: docs/modules.md "Contract factory (S3, lane V)" and contracts/README.md "The per-take deploy gate".
- Decisions: the per-take properties are rendered from FIXED templates with literals only (no model text reaches them) and proved leaf by leaf with every other leaf held neutral, so N conditions are N small proofs; the project copy keeps `foundry.toml` verbatim because the solc metadata hash in the runtime code includes the remappings (a copy without the `hedera-forking` remapping built a different `RuleModule` code hash, which would have broken the owner's approval); composition never audits (pre-approved code hash), free-form requires Slither and re-applies the gate's files after every agent run; Slither High/Medium in byte-identical approved library files are recorded, not blocking; a reject sets `kill_conditions.enforcement = 'offchain'` (only when not a dry run); `forge build` is re-run after Slither (it cleans `out/` and skips tests); the fork simulation is a local anvil chain with the repo's mocks (no Hedera upstream), skipped with the reason when anvil is missing; ship is dry unless `LIVE_TX=1` AND `dryRun === false`, the deployer signs outside the sandbox.
- Open / BLOCKERS (manual): `ANTHROPIC_API_KEY` + budget for free-form generation and the audit (never run: paid); bash/awk for the auditor skill on Windows (Git for Windows); the owner's `approveRuleTemplate` for the rule factory hash (S2) or, for free-form code, the NEW hash; the operator key and `LIVE_TX=1` to ship; whether HashScan's Sourcify endpoint accepts the built request **[verify]**. Nothing was deployed or sent: forge, halmos, slither, local anvil and mocks.

## Integration (final verification)
- Commits over the ~1,500-line cap, kept as they are (history is not rewritten): `48f74e2` (N4 x402, 1,969 lines), `37440be` (N1 X bot intake, 1,729), `37b4b23` (S3 templates, 1,678), `9f9e6d0` (S3 pipeline, 1,572), `eaae233` (S3 agent sandbox, 2,227 incl. a 1,551-line lockfile), `75b39a1` (S2 install/keep/poke, ~1,503) and the vendored skill `0f7331e` (2,696). The M11 over-cap commits are documented above.
- Verified: whole-tree `tsc`, vitest (1,700 passed / 28 skipped), forge (287 passed), Halmos (7 contracts, 66 properties), `contracts:strength` (15 variants), `demo:dry --mock-llm`, `demo:fork`, `demo:vault`, `demo:deleverage` (local anvil, no live transaction), `web:build`.

## 2026-12-05 18:58 EST

### Done
- Docs step after the S1-S7 and N1-N12 lanes (no code changed): `README.md` (status rows for every S and N feature, architecture diagram, directory map, every new npm script, verification numbers, safety gates, Going live step 5, Known gaps; `60ecec2`), `docs/modules.md` (S/N entry-point/ports/gates table, cron jobs, migrations, stale Agent SDK note; `c32e098`), `docs/blockers.md` (new, `19d4e8a`), `env.example` (header and pointer; every variable of `src/config/env.ts` was already present with a comment, none missing; `9b2f23b`).
- Features by commit range: S1 `c321557`..`56fa184` + `80bf968` (deploy script, fork demo) + `f072280` (executor routing); S2 `4ec74bd`..`6a70c6f`, `24df4e0`; S3 `37b4b23`..`b20763a`, `dccd6ad`, `9f85354`; S4 `c8026c3`..`8ba0ae3`; S5 consolidation + `cc4ce5b`; S6 `0bd4c0a`, `981d721`, `92e2f9c`; S7 `089bf05`..`50dca1d`, `2dd2283`; N1 `37440be`, `5c85c44`; N2 `5c1ab46`..`1885842`; N3 `17e1476`..`f332142`; N4 `7d289bd`..`f5f0f1a`; N5 `c124e34`..`f3fa4f3`, `4e67852`; N6 `96888c8`; N7 `847ce0a`..`7700dfd`; N8 `bd6abdf`..`fad3d6c`, `ca95eb8`; N9 `6d4df4d`, `b0d60b8`, `c852266`, `5054d73`; N10 `ce103de`..`7454c2d`; N11 `a043cbf`, `d1135e4`, `8b8a1e4`; N12 `c5b31df`..`6cdde05`, `4f2f65c`; fixups `96888c8`..`5f731e3`; integration `f4f4ea4`.
- Verification (integration run, not repeated here): `tsc` clean; vitest 1,700 passed / 28 skipped; forge 287 passed / 1 skipped; Halmos 66 properties in 7 contracts, 0 failed; `contracts:strength` 15 variants (13 broken caught, 2 controls pass); `demo:dry --mock-llm`, `demo:fork`, `demo:vault`, `demo:deleverage`, `web:build` pass; `web/` untouched; `LIVE_TX` stayed 0.
- Over-cap commits kept as they are (history not rewritten): `48f74e2` (N4, 1,969 lines), `37440be` (N1, 1,729), `37b4b23` (S3, 1,678 lines) and `9f9e6d0` (S3, 1,572 lines) — kept, not rewritten — plus those in the Integration entry.

### Decisions
- Per-feature detail stays in the lane entries above and `docs/modules.md`; the README status table carries status, key files and what is dry-run or blocked. The web UI for S and N features is documented as not built.
- `docs/blockers.md` is the single deduplicated list of manual actions (funding, credentials, third-party fixes, eligibility, signatures, deploy order) with the env var or command each unlocks and the feature IDs it gates; README Going live links to it.
- Reviewer leftovers recorded, not fixed here: S4 `reclaim` send skips the policy gate and simulation (`src/rules/schedule.ts`); `IRuleModule.sol` lives in `contracts/src/interfaces/`; the approved-but-needs_approval edge case in S6; `memory:consolidate` and `leaderboard` print usage inside an error on `--help`.

### Next steps
1. BLOCKERS (manual), in this order (details in `docs/blockers.md`): fund the testnet operator and set `HCS_AGENT_TOPIC_ID`; deploy `TakeVault`, the rule factory, `FlashExecutor` and the deleverage factory (funded key, `LIVE_TX=1`, `--broadcast`) and do the owner setup (limits, feeds, adapters, `approveRuleTemplate` / `approveDeleverageTemplate`, `setFlashExecutor`, HBAR to each module); run the pashov audit; ask Bonzo to fix the testnet oracle and incentives controller.
2. Credentials: `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY` + budget, X app and OAuth tokens, x402 facilitator and news endpoint, `AGENT_PUBLIC_URL`, Polymarket Deposit Wallet and Session Key, a wallet-bound SODAX gateway.
3. Humans: a HashPack `ScheduleSign` and `signMessages` check, threshold key holders' public keys, `ownerSig` verification, stock attestation and legal review, an eligible Polymarket account.
4. Then one supervised live testnet run with `LIVE_TX=1`: S4 schedule execution from a module frame, S1/S7 on a vault-owned Bonzo position, N5 registration.
5. Code follow-ups: web UI for S/N features, real auth in `resolveUser`, per-user spend caps, the `reclaim` policy-gate leftover.

## 2026-12-06 09:13 EST

### Done
- First live testnet run (LIVE_TX=1 for supervised commands only; the operator key `0.0.11706336` is owner and operator). Deployed and Sourcify-verified: TakeVault `0x54c09549ED92Cc15919164Cd5C3d518Fe0DB8ff5`, SaucerSwap V1/V2 and Bonzo adapters, RuleModuleFactory `0xb213729d1766538fd3e4516ba8788AB7fb8a2c9B`, DeleverageRuleModuleFactory `0xde0A90743ca819B0fb26dCD8c5419c4c81CC4F5a`, FlashExecutor `0x5D3C047EE934D2092d52F82BF6370706cF48d56f` (`setup()`, `setVault`, `setFlashExecutor` done). Owner setup: both module code hashes approved (the deleverage one twice), HBAR/WHBAR/aWHBAR and USDC feeds, limits, associations, 200 HBAR funding. Full list and env names: top of `docs/blockers.md`.
- Paid pashov audit of the vault surface through `tools/factory-agent` ($4.79, 0 high / 8 medium, mostly operator trust); report hash published as `POLICY_SET` (kind `vault`) on the agent topic `0.0.11722570`.
- First live take `0x482ae854…` (SAUCE via saucerswap_v1 through the vault): `openTake` + `vault.execute` settled, rule module `0x7Db6Cf4DfF07Ceea5a1ccde892615C22aF68872B` installed and armed. First live factory ship on the leftover take `0xf433fcd9…` (module `0xe22670AE…`, Sourcify exact_match).
- HSS (S4) on testnet: a module-frame schedule ran at its booked second; the first failed with `INSUFFICIENT_PAYER_BALANCE` (the module must hold POKE_GAS_LIMIT x gas price up front, 7.24 HBAR), the keeper's fallback poke re-armed it, the second (after a top-up) ran `poke()` and re-booked itself; 2.58 HBAR per scheduled poke.
- Fixes found by the live run: `9617ebf` executor retries a dependent step's simulation while the mirror node catches up; `4afd68a` drawdown kept off-chain when a route token has no vault feed; `93044d4` FlashExecutor `setup()` split from its script + `DeployDeleverageRuleModuleFactory.s.sol`; `7ae369c` / `17f6b92` rule and schedule read-backs retry (relay reads trail consensus), a registered-but-unrecorded module is recorded on retry; `02094ca` factory verification on Sourcify's v2 metadata endpoint (server-verify.hashscan.io now redirects there) and actually sent on live runs; `3d2d2f4` keeper flags a reserve below the priced gas limit. Docs `cbdd960`.
- Contracts for the next round (`b72d74f`, `654223a`): `AgentStep` schema and `src/agent/activity.ts` (run context over AsyncLocalStorage), `Profile.checkIntervalSec` + per-take override stored in the intake, `MorphService` port + placeholder `/takes/:id/morph`, web stream client (`streamCompose/Clarify/Confirm`, `getActivity`, `getMorph`), `MorphView` placeholder.

### Decisions
- Testnet scope: only WHBAR and USDC have Chainlink feeds, so a SAUCE exit route fails on-chain (`ExitRouteFailed`, the owner can `withdraw`); HBAR-funded long takes can only buy SAUCE and shorts need Bonzo (still broken).
- The 15-minute self-poke at about 2.6 HBAR a check (about 250 HBAR/day per take) is too expensive as a fixed constant: the interval becomes a per-take choice (profile default, compose override) and the factory/installer fund and arm the module.
- After every turn the API runs dry (LIVE_TX unset); the deployed addresses live in a scratch env file because `.env` cannot be edited from the agent: the owner adds the five lines from `docs/blockers.md`.

### Next steps
- In progress: agent harness (date/time in every prompt, fetch_page / web_search / market tools, tool loop, activity steps), streaming compose/clarify/confirm endpoints and `/takes/:id/activity`; background agents on the web rework (/new, /takes, /profile, dark mode, beui.dev components), the morph framework, and per-take check intervals in the contracts + factory funding/arming.
- After the interval change lands: redeploy both rule factories on testnet and approve the new code hashes on the vault (the deployed ones keep the 900 s constant).
- Leftover take `0xf433…` is `rejected` in the database but open on the vault with SAUCE (a manual debugging swap); module `0x7Db6…` will stop self-poking once its reserve drops under the gas-limit cost.

## 2026-12-06 10:13 EST

### Done
- Agent harness (`696062c`, which also carries the morph schema: a parallel commit took the staged index): every system prompt starts with the current date and time (New York + UTC, `src/llm/context.ts`); LlmClient calls take tools (bounded multi-step loop, tool errors returned to the model) and record `thinking`/`tool` activity steps; research tools in `src/agent/tools` (`web_search` via Brave / Tavily / Anthropic server-side search, `fetch_page` with an SSRF guard and HTML-to-text fenced as untrusted, `market_snapshot` from the oracles) for the thesis compiler and the Skeptic; the factory agent and auditor get the date too (`7ea5b18`). Live check: the Skeptic now cites today's HBAR price, public SAUCE prices and "the time stop at 2026-12-13 is about 7 days away, which is fine".
- Agent activity (`da1c3db`): `POST /takes/stream`, `/takes/:id/clarify/stream`, `/takes/:id/confirm/stream` (SSE: run, step, ping, outcome/error); every run publishes `agent_step` on the take's bus and persists to `agent_steps` (migration 038, `GET /takes/:id/activity`); service phases (thesis, plan, skeptic, morph, execute) and evidence-agent monitoring passes are recorded; `/meta.checks` prices a scheduled check (`777e772`).
- Morphs (background agent, `696062c`, `fd0f4ff`, `14f5d34`): versioned panel schema with server-resolved bindings, small-model layout with a template fallback, pg store (migration 037), `GET /takes/:id/morph` with live data, regenerate and actions (trim, exit, check interval), web renderer (card + full) on the theme variables.
- Per-take check intervals (background agent, `d2625a8`, `c06ec25`, `1b49093`, `7da47fe`): `pokeInterval` (300 s to 30 days) is a module init parameter bound in the params hash and the CREATE2 salt, `MIN_RESERVE` 8 HBAR, the installer and the factory fund (gas-limit hold + ~2.6 HBAR per check over the horizon, `RULE_RESERVE_MAX_HBAR` cap) and arm each module; `src/rules/cost.ts`. Redeployed on testnet: RuleModuleFactory `0x46c6bdbA6e1D035393ac0915B7e1deE159A45F7F` (codehash `0x8159…b0f9`), DeleverageRuleModuleFactory `0x6F37336CA5856477414c76c4f2914cfABcD5A6ff` (`0x4408…38e7`), both Sourcify exact_match and approved on the vault (the old approvals stay for the modules already registered).
- Web (background agent, `14a3b8d`..`1f7f1b9`): Tailwind v4 + beUI agent/motion components on the existing palette, /new as an agent transcript (current phase, latest 5 actions, "+N earlier"), approval cards for clarify/confirm/Skeptic, take cards with morph tiles, take page with the full morph and the activity feed, profile with the check-interval picker and cost per day, dark mode switch. Verified end to end in headless Edge against the dry-run API: 31 steps / 23 tool calls, Skeptic confirmation, confirm, take page.
- Fix found while verifying: `startApi` handed `createApi` its pg repo, which `createApi` reads as test wiring, so conditional triggers and agent steps were kept in memory in production (`2c7503c`).

### Decisions
- Activity rides on AsyncLocalStorage (`src/agent/activity.ts`): library code records steps without threading a parameter; outside a run it is a no-op.
- A take's interval is fixed in its module: changing it from the morph needs a new module (not done automatically).
- Agent steps also go into the bus replay buffer, so a take page that connects mid-run sees the whole run.

### Next steps
- Add the five `*_TESTNET` lines from `docs/blockers.md` (with the NEW rule factories) to `.env`; until then the API runs from a scratch env file.
- Port 8787 is shared with Empryo's phone-service bridge on 127.0.0.1: browsers reach the API over ::1, but a client resolving localhost to 127.0.0.1 gets the bridge. Consider `API_PORT` + `NEXT_PUBLIC_API_URL` on another port.
- Polymarket forecasting could use the research tools; the evidence agent's actions (trims/exits) do not record executor steps yet.

## 2026-12-06 10:46 EST (in progress)

### Working on now (mainnet push, approved by the owner)
- The mainnet operator `0.0.10976106` is funded (about 640 HBAR); every mainnet send below is capped per task and runs with `LIVE_TX=1` only in its own command (`.env` keeps `LIVE_TX` off and `NETWORK=testnet`).
- Background agents running in parallel:
  - SODAX wallet gateway: an `IEvmWalletProvider` over viem with the mainnet operator key, `submit` for swap intents, wired for mainnet + `LIVE_TX=1` only; then one live intent HBAR -> USDC (about $2, cap 60 HBAR) to prove submission and answer which hash `getStatus` takes.
  - Mainnet contracts: TakeVault + SaucerSwap V1/V2 + Stader adapters (no Bonzo: paused on mainnet), RuleModuleFactory, owner setup (feeds, small limits, associations, template approval), Sourcify verification (cap 150 HBAR).
  - Mainnet readiness: doctor and live-read checks on mainnet, a dry-run mainnet take end to end, a mainnet HCS agent topic (cap 5 HBAR).
  - Bridges readiness: live mainnet fee quotes per route, destination wallets from the same ECDSA key; no sends.
  - x402: find a real facilitator and endpoint that support Hedera; wire them; no mainnet spend.
  - SODAX open questions (research): intents from a contract, third-party recipients, limit-order status hash, solver minimum, stock issuer and eligibility.
- Next, once these land: a tiny live mainnet take through the mainnet vault, docs and `.env` lines for the mainnet addresses.
