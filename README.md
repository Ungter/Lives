# Living Takes

A Hedera DeFi agent prototype. You type a *take* ("HBAR is going to the moon", $50, risk dial 1). The agent turns it into a falsifiable
**thesis with machine-checkable kill conditions**, builds a **basket** of positions on Hedera venues (SaucerSwap, Stader, SODAX, Bonzo),
runs every step through a **four-stage policy engine** and a **mirror-node simulation**, executes it as an **idempotent saga**, and writes
every decision to an **HCS audit trail**. A **watcher** exits the position automatically when a kill condition fires; an **evidence graph**
with a code-scored **conviction** decides hold / trim / exit as new findings arrive. The spec is [PROPOSAL.md](PROPOSAL.md) (this build
covers the must-have tier M1–M11 and the should/nice tiers S1–S7 and N1–N12, §12; the web shows the agent's live steps, the Skeptic's
review, each basket's morph panel and the check interval, the rest of S/N is backend and CLI).

> **Nothing here sends a Hedera transaction by default.** Every sender (swaps, vault calls, flash runs, HCS submits, SODAX intents) is
> dry-run unless `LIVE_TX=1`. The first supervised live run was on Hedera testnet on 2026-12-06 (contracts deployed and verified, one vault take,
> a rule module with a Schedule Service self-check, a factory ship; addresses in [docs/blockers.md](docs/blockers.md)); nothing was sent on mainnet.
> See [Known gaps](#known-gaps-and-verify-items).

## Status (M1–M11, S1–S7, N1–N12)

| | Module | Status | Key files |
|---|---|---|---|
| M1 | Take intake (web + API) | implemented; streams the agent's steps (`/takes/stream`); /profile links an X account and a Hedera wallet; still one dev user (no real auth) | `src/api`, `web/` |
| M2 | Thesis compiler, mandatory kill conditions | implemented | `src/agent/thesis`, `src/catalog` |
| M3 | Basket planner over venues (SaucerSwap V1/V2, Stader, SODAX, Bonzo) | implemented; live quotes read-only; SODAX needs a wallet-bound gateway to submit | `src/agent/planner`, `src/venues`, `src/tools/bonzo.ts` |
| M4 | Execution engine: simulation, sagas, idempotency | implemented; **dry-run only** until a live testnet step | `src/executor` |
| M5 | Guardrails: HAK v4 policies and hooks, router | implemented | `src/policy`, `src/router`, `src/tools`, `src/services/toolkit.ts` |
| M6 | HCS audit trail | implemented; **dry-run only** (envelopes logged and indexed in `hcs_messages`) | `src/hcs` |
| M7 | Kill-condition watcher, automatic exit, entry triggers | implemented; live prices from Pyth (entitled markets) with Chainlink-on-Hedera fallback | `src/watcher`, `src/services/watcher.ts`, `src/services/triggers.ts` |
| M8 | Evidence graph, conviction, live UI | implemented | `src/agent/evidence`, `src/services/agent.ts`, `web/` |
| M9 | Profile and hybrid-retrieval memory | implemented | `src/memory` |
| M10 | This README | done | `README.md`, `docs/modules.md` |
| M11 | Flash executor on Bonzo testnet + liquidation monitor | implemented; all four strategies and a monitor-driven liquidation run end to end on a local testnet fork (`npm run demo:fork`); live testnet **blocked** by Bonzo's oracle and incentives controller | `contracts/`, `src/flash`, `src/watcher/liquidation` |
| S1 | TakeVault: on-chain caps, adapter allowlist, committed exit routes | implemented; Foundry + Halmos (6 invariants, `ExitMath`), fork demo `npm run demo:vault`; **deployed on testnet** (addresses in `docs/blockers.md`), pashov audit 0 high / 8 medium, first live take swapped through it | `contracts/src/TakeVault.sol`, `contracts/src/adapters`, `src/vault` |
| S2 | Rule modules: on-chain kill conditions anyone can `poke()` | implemented; Halmos 20/20, strength check; factory deployed on testnet, first module registered live | `contracts/src/rules`, `src/rules`, `scripts/dev/strength-check.mjs` |
| S3 | Contract factory: per-take Halmos gate, optional free-form + audit | implemented; first live composition ship on testnet (Sourcify `exact_match`); free-form generation **never run (paid)** | `src/factory`, `tools/factory-agent` |
| S4 | HSS self-scheduling of rule modules (HIP-1215) | implemented; **ran on testnet**: a module-frame schedule fired at its booked second and the poke re-booked itself (about 2.6 HBAR per check, 4M gas held up front); the check interval is per take (profile default, compose override) and the installer and factory fund and arm each module | `contracts/src/rules/RuleSchedule.sol`, `src/rules/schedule.ts`, cron `rule-schedule` |
| S5 | Nightly memory consolidation + `MEMORY_DIFF` | implemented; diffs need `ownerSig` (presence-checked), HCS dry-run, memory writes need embeddings; no UI | `src/memory/consolidate.ts`, `src/api/memory-routes.ts`, `npm run memory:consolidate` |
| S6 | Conviction trims/exits with guards and owner approval | implemented; `GET/POST /takes/:id/pending*`; auth is the dev-user seam; sends dry-run | `src/agent/evidence/guards.ts`, `src/services/agent.ts`, `src/api/pending-routes.ts` |
| S7 | Rule-triggered flash deleverage from the vault | implemented; fork demo `npm run demo:deleverage` (HF 1.08 to 1.56); **testnet blocked** by Bonzo | `contracts/src/rules/DeleverageRuleModule.sol`, `src/flash/deleverage.ts`, `src/rules/deleverage.ts` |
| N1 | X bot: mention intake, `in`/`fade`/`if`/`exit`/`status`/`trim`/`confirm`, handle binding | implemented; X app keys and bot tokens configured (`npm run xbot:auth`), posting needs `X_POSTING_ENABLED=1` + `LIVE_TX=1`; handle + wallet linking on /profile | `src/xbot`, `src/services/xbot.ts`, `src/agent/thesis/fade.ts` |
| N2 | Tokenized stock legs via SODAX | implemented, off unless `STOCKS_ENABLED=1` + owner-signed eligibility; mocks only | `src/stocks`, `src/api/stocks-routes.ts`, `src/catalog/sodax-stocks.ts` |
| N3 | Conditional takes (limit orders or watcher triggers) | implemented; limit orders need a wallet-bound SODAX gateway, otherwise watcher | `src/conditional`, `src/venues/sodax/gateway.ts`, `npm run takes:arm` |
| N4 | x402-paid news and a sellable evidence feed | implemented; dry-run default, tested against a local fake seller/facilitator | `src/x402`, `npm run x402` |
| N5 | ERC-8004 identity + reputation, HCS-14 UAID | implemented; testnet registries are live, **nothing registered** (dry-run) | `src/identity`, `npm run identity` |
| N6 | Skeptic agent between plan and confirm | implemented; objections and the confirm step on /new; checks facts with the research tools (prices, web search, page fetch) and knows today's date | `src/agent/skeptic`, `src/services/skeptic.ts` |
| N7 | Scheduled-transaction approvals (HashPack `ScheduleSign`) | implemented; dry-run, HashPack UX **[verify]**, no inbox UI | `src/approvals`, `npm run approvals` |
| N8 | Threshold-key (multisig) vault owners | implemented; nothing created or signed on a network | `src/multisig`, `npm run multisig` |
| N9 | Saved macro skills | implemented; runs through the executor, dry-run | `src/skills`, `npm run skills` |
| N10 | Bridges: LayerZero, CCIP, Axelar | implemented; quotes are live reads, **no send ever made** | `src/venues/bridges`, `npm run bridges` |
| N11 | HCS-computed leaderboard | implemented; read-only, mirror run not done live | `src/leaderboard`, `npm run leaderboard` |
| N12 | Polymarket legs on breaking news | implemented with mocks; **geoblocked here**, needs funding and a Deposit Wallet | `src/polymarket`, `npm run poly` |

On the web: the agent's live steps (every run, per take), the Skeptic's review (N6), each basket's morph panel with trim / exit / check-interval actions, the check interval (S4) and X + wallet linking (N1). The other S and N features are backend and CLI only. Every manual step they need is in [docs/blockers.md](docs/blockers.md).

Should-have tier: **S5** nightly memory consolidation (`src/memory/consolidate.ts`, cron at `CONSOLIDATION_HOUR_UTC`, `npm run memory:consolidate`, `/memory/*` API) is implemented. Hard-rule profile changes it finds are proposals that need `POST /memory/diffs/:id/confirm` with an `ownerSig`; the MEMORY_DIFF hash is dry-run on HCS until `LIVE_TX=1`; applying memories needs `OPENROUTER_API_KEY` (embeddings). The diff has no UI yet (backend only).

**N6** Skeptic agent (`src/agent/skeptic`, `SKEPTIC_ENABLED`, default on) reviews every proposal between plan and confirm: a high-severity wrong-sign leg or missing on-chain-checkable kill condition blocks `confirm` (after one bounded revision round), medium objections need `POST /takes/:id/confirm {"acknowledgeSkeptic": true}`, low ones are notes. The review is on `take.skeptic`, in the evidence graph and in a `SKEPTIC_REVIEW` HCS envelope. `SKEPTIC_FADE=1` opens paper-only fade records (`skeptic_fades`, no transactions) for the N11 leaderboard. Known gap: the review appears in the API only (no UI), and the X bot's hand-built `ServiceDeps` must pass `skeptic` to be reviewed.

**N5** ERC-8004 identity + reputation and the HCS-14 UAID (`src/identity`, tables `identities` / `reputation_records`, migration 033, `npm run identity -- show|uaid|register --dry|reputation --take <id> --dry|publish|verify|sync`): the official registries are live on Hedera testnet (Identity `0x8004A818…BD9e` = 0.0.7919997, Reputation `0x8004B663…8713` = 0.0.7919998, verified on the mirror node), so nothing is vendored or deployed; mainnet stays off. The agent and the Skeptic each get a registration file (served at `/.well-known/agent-registration.json` and `/identity/:key/registration.json`), a deterministic `uaid:aid`, a signed `IDENTITY` record (EIP-191 over canonical JSON, verifiable offline) and one `giveFeedback` outcome record per closed take (thesis hash, realized P&L, kill reason; dry run unless `LIVE_TX=1`, policy-gated). Nothing was registered or sent: BLOCKERS in docs/modules.md "Identity and reputation (N5)".

**N7** Scheduled-transaction approvals (`src/approvals`, table `approvals`, migration 032): a policy `needs_approval` on an executor step becomes a `ScheduleCreateTransaction` (operator pays and holds the admin key, the owner is the scheduled payer, expiry `APPROVAL_EXPIRY_SEC`) wrapping the step's `ContractExecuteTransaction` or transfer. Dry-run by default (built, frozen, hashed, stored pending); with `LIVE_TX=1` the schedule is created and the take pauses until the owner signs `ScheduleSign` in HashPack; the saga resumes when the mirror node reports the schedule executed, and the approved step is never sent a second time. API `GET /approvals`, `GET /approvals/:id`, `POST /approvals/:id/bytes` (frozen ScheduleSign bytes, RETURN_BYTES), `POST /approvals/:id/reject` (ScheduleDelete, dry-run unless live); CLI `npm run approvals -- list | show | sign --dry | reject | sync`. Known gaps: backend only (no inbox UI); parked conviction trims/exits keep their in-app approval; HashPack's `ScheduleSign` UX is **[verify]** and needs a human with HashPack.

**N2** Tokenized stock legs via SODAX (`src/stocks`, table `stock_eligibility`, migration 034, `npm run stocks:refresh [-- --pyth]`): the mainnet catalog's `kind: "stock"` assets are generated from the `@sodax/sdk` registry (`isRealWorldAsset`; testnet never gets stocks). They are off unless `STOCKS_ENABLED=1` AND the user has an owner-signed jurisdiction attestation (`POST /profile/stocks-eligibility {jurisdiction, ownerSig}`; `STOCKS_OWNER_ADDRESS` makes the signature verified, blocked jurisdictions store `eligible: false`): the planner excludes stock legs otherwise and the policy engine denies any stock reference (`stocks_disabled` / `stocks_not_eligible`; selling a held stock in an exit is exempt so funds are never trapped). Legs under the SODAX planning floor ($5, the SDK exposes no minimum) are merged into a same-exposure sibling or dropped. A failing stock leg compensates per `STOCK_FAILURE_MODE` (`reroute` swaps settled funds back to USDC, `cash` keeps them and the take is `partial`), recorded as a `LEG_EXECUTED` with status `partial`. Mark-to-market uses Pyth equity feeds when the key is entitled, else SODAX quotes. Known gaps: SODAX stock swaps were never submitted (mocks only); the $5 floor and the blocked-jurisdiction list need solver/legal review **[verify]**; no UI.

**N10** Additional bridges (`src/venues/bridges`, `npm run bridges`): LayerZero V2 (USDT0 OFT), Chainlink CCIP (FRNT, xGold; CCIP-BnM on testnet) and Axelar ITS (SAUCE, HBARX, BONZO, DOVU, PACK, axlUSDC) are live on Hedera mainnet and testnet (contracts verified read-only on the mirror node, sources in `src/venues/bridges/README.md`). They are venues `layerzero`/`ccip`/`axelar` with quote (fee in tinybars, estimated time), `buildTx`, approval, tracking by tx hash or message id, tools `*_bridge_tool` + `bridge_status_tool`, and are used only for explicit requests (SODAX stays the default bridge; the planner takes `bridgeIn.via`). The policy engine decodes the three entry points and denies a send unless the recipient on the destination chain is our own address (`BRIDGE_DEST_ADDRESSES`, default the operator's EVM address), the destination and token have a lane, no payload is attached and the amount is within `BRIDGE_MAX_PER_TX_USD`. Dry-run only; fee quotes are live reads. Known gaps: no send was ever made (mocks and read-only quotes only); bridge-in needs the user's wallet on the source chain (`remoteSigner`) and is not available for CCIP; USDC (the take funding asset) is not bridgeable with these three, so planner bridge-in via them needs a take funded in the bridged token **[verify]**; HTS allowances to the OFT/router/token manager are plan preconditions, not automatic steps.

**N12** Polymarket legs on breaking news (`src/polymarket`, tables `poly_orders`, `poly_fills`, `poly_positions`, `poly_float_ledger`, `bridge_transfers`, migration 035, `npm run poly`): for a thesis with `events`, on mainnet at risk dial 2+ and only with `POLYMARKET_ENABLED=1` and a passing `polymarket.com/api/geoblock` check, the planner adds a Polymarket leg per event. When the plan runs, the agent searches Gamma (liquidity, spread, time to resolution and resolution-source filters), lets the model choose only an id from the results and the Skeptic review the match, forecasts the probability **without seeing any price**, then trades YES or NO only where `p - ask - fees >= POLY_MIN_EDGE`, sized by quarter Kelly and capped by the per-take and daily budgets and the settled float. Orders are CLOB V2 limit orders signed by the Session Key (official client), fills arrive on the user websocket, new evidence moves or cancels orders, a negative edge or conviction below tauExit sells, and winners are redeemed after UMA resolution (`POLY_ORDER` / `POLY_CANCEL` / `POLY_FILL` / `POLY_REDEEM` on the take topic). A float manager keeps the pUSD float between `POLY_FLOAT_FLOOR_USD` and `POLY_FLOAT_CEILING_USD`: refill from Hedera USDC through a SODAX swap intent to Polygon and the Bridge API deposit address, sweep back above the ceiling and daily (`BRIDGE_OUT` / `BRIDGE_IN`), and trades spend only the settled float. Everything is dry-run (paper float, recorded orders) unless `LIVE_TX=1` and the account is eligible. Known gaps: nothing was traded or bridged for real; this machine is geoblocked (US), so the feature stays off here (open question 12); the SODAX third-party recipient is **[verify]** (`POLY_SODAX_ROUTE=direct|via_own`); withdrawing pUSD and redeeming need the owner's Deposit Wallet (the Session Key cannot), so sweeps park as `awaiting_owner` and live redemptions need a `RedeemPort`; the deposit-wallet signature type (POLY_1271) is **[verify]**.

**N8** Threshold-key (multisig) vault owners (`src/multisig`, table `multisig_owners`, migration 036, `npm run multisig`): the TakeVault owner may be a Hedera account whose key is a `KeyList` with a threshold (t of n, 2 to 10 distinct keys). `multisig create --threshold 2 --keys <pubkeys> --dry` builds, freezes and prints the `AccountCreate` (automatic token association unlimited, no alias, so the owner address is the account's long-zero EVM address); the vault's two-step `transferOwnership` / `acceptOwnership` hands it over (accept is a scheduled `ContractExecute` from the threshold account). Every owner action (`setLimits`, `setAdapter`, `approveRuleTemplate`, `withdraw`, `revokeOperator`, `pause`, `setOperator`, `setFeed`, ownership) is encoded with `src/vault/encode.ts` and proposed by the agent through N7's `ScheduleCreate` (an approval row with `source: "owner"`, scoped to the vault); the key holders each send a `ScheduleSign` (`multisig sign <approvalId> --signer 0.0.x` freezes the bytes for one holder) and the schedule executes when the key's threshold is met. `multisig status <scheduleId|approvalId>` reads the mirror node's schedule signatures against the owner's key and stores `collected/required` on the approval. Profile hard-rule cap changes compile (`compileProfileToPolicy`) to per-token `setLimits` and become scheduled owner transactions for a registered threshold owner (a direct call for the owner's wallet otherwise). Dry-run until `LIVE_TX=1`. Known gaps: nothing was created or signed on a network (needs the key holders); a schedule that executed is trusted as done (a reverted inner call is not re-read from the contract); ED25519/ECDSA key lists only (no contract keys); the vault must be deployed (S1) before any of this is useful.

**N4** x402-paid data (`src/x402`, table `x402_payments`, migration 024, `X402_PAYMENT` envelopes, `npm run x402`): the agent can buy news/sentiment from the endpoints in `X402_NEWS_ENDPOINTS` through the market sampler (x402 v2, Hedera `exact` scheme, USDC or HBAR). Every purchase passes the policy engine's own x402 rule (per-request max, per-take budget, daily cap; `X402_*` env caps and the profile's `dataPer*Usd`, the lower wins; only configured origins can be paid) and is a dry-run unless `LIVE_TX=1` (the default result is `payment_required_dry_run`: nothing signed). Paid items are sanitized and fenced as untrusted `x402` findings and carry their cost (`meta.cost`). With `X402_SELL_ENABLED=1`, `GET /x402/takes/:id/evidence` sells a take's evidence graph and conviction series behind a 402 (verified and settled by `X402_FACILITATOR_URL`). Tested against a local fake seller and facilitator only; no real endpoint, facilitator or funded payer yet.

**N9** Saved macro skills (`src/skills`, table `skills` kind `macro`, migration 023): a successful take (`POST /skills/macros {takeId, name}`) or an explicit step list becomes a parameterized macro (amounts, allowlisted assets, slippage; venue and action are fixed per step). `POST /skills/macros/:id/run`, the `run_macro_tool`/`list_macros_tool` tools and `npm run skills -- list | save --take <id> | run <id> --dry` expand it to a plan with fresh idempotency keys and run it through the executor, so the policy engine gates every step and a deny at step k compensates steps 1..k-1. `SKILL_SAVED` is published on the agent topic (dry-run until `LIVE_TX=1`). Known gaps: no UI; macro takes have no `legs` rows to exit through (only saga compensation); the PROPOSAL example (wrap, stake HBARX, LP) needs Stader, so it is mainnet-only.

**S1** TakeVault (`contracts/src/TakeVault.sol`, adapters for SaucerSwap V1/V2, Stader and Bonzo, `src/vault`, `npm run demo:vault`): on-chain per-token per-tx and per-day caps, an adapter allowlist, balance-delta checks after every adapter call and exits only through routes committed at `openTake` with `minOut` computed on-chain from Chainlink feeds; two-step ownership, owner pause that never blocks `withdraw`/`revokeOperator`. The six invariants of PROPOSAL 6.7 are proved with Halmos on the real contract and fuzzed with Foundry invariant tests (`contracts/README.md`). With `TAKE_VAULT_<NETWORK>` set, `executePlan` opens the take with its exit routes, venue legs go through `vault.execute` and exits through `vault.exit`; unset, nothing changes. Known gaps: never deployed (`script/DeployTakeVault.s.sol` is written, not executed), no audit yet, feeds only exist for the tokens the owner sets, SODAX legs stay on the operator account.

**S2** Rule modules (`contracts/src/rules`, `src/rules`, `npm run rules`): a take's kill conditions that the chain can decide (Chainlink `priceCross`, Bonzo `healthFactorBelow`, `timeAfter`, `drawdownBelow`, combined with `AnyOf`/`AllOf`) become one module registered on the vault; anyone can `poke()` it and it calls `vault.exit` for its own take and nothing else. Parameters are storage and modules are full contracts built by one factory (S4 replaced the EIP-1167 clones), so the owner approves ONE code hash for every composition (`contracts/README.md`). Every primitive's `check()` is proved exact for every input with Halmos (stale, future `updatedAt`, exactly the max age, non-positive answer, incomplete round, deviation against the optional secondary feed, combinators, "only `vault.exit`"), `npm run contracts:strength` runs the properties against nine deliberately broken modules and demands a counterexample for each, and a local anvil test drives the real vault, feeds and clones from the TypeScript installer. With `RULE_FACTORY_<NETWORK>` next to a vault, a take that opens gets its module deployed and registered (policy-gated, dry-run unless `LIVE_TX=1`) and a cron keeper pokes fired rules; evidence conditions, pairs without a Chainlink proxy and pools without Bonzo stay with the watcher. Known gaps: the factory was never deployed (CREATE2 and the implementation address on Hedera are **[verify]**), the owner must approve the clone hash once, no secondary feed is configured (Supra is unverified on Hedera), `DrawdownBelow` measures the whole vault, no audit.

**S4** HSS self-scheduling (`contracts/src/rules/RuleSchedule.sol`, `src/rules/schedule.ts`, cron job `rule-schedule`, migration 010, `npm run rules -- schedule`): a rule module books its own `poke()` through the Hedera Schedule Service (HIP-1215 `scheduleCall` at `0x16b`, called from the module's own frame, so modules are full contracts and no longer EIP-1167 proxies), re-arms while its take is open and the rule has not fired, books the exact `TimeAfter` deadline, shifts a full second forward with bounded `hasScheduleCapacity` probes, and takes its HBAR reserve from its own balance (`receive()`, returned to the vault by `reclaim()` once the take closed). Tested against a mock HSS in Foundry, Halmos (re-arm iff open and not triggered, target = itself, never exits unless `check()`) with four more broken variants in the strength check, and on a local anvil chain. Off-chain, the keeper re-arms or pokes modules whose booked second passed, reconciles vault against database, looks schedules up on the mirror node and publishes `SCHEDULE_ARMED`. **Needs a live testnet step:** an HBAR reserve sent to each module, the factory deployed, and a testnet check that a self-booked schedule really executes (see Known gaps).

**S7** Rule-triggered flash deleverage (`contracts/src/TakeVault.sol` `deleverage`, `contracts/src/rules/DeleverageRuleModule.sol`, `FlashExecutor` callable by its vault, `src/flash/deleverage.ts`, `src/rules/deleverage.ts`, `npm run demo:deleverage`): for a take with a Bonzo leg at risk dial 3, the `HealthFactorBelow` rule module calls `vault.deleverage` instead of `vault.exit`. The vault (not the module) repays what the position needs to get back to the committed target health factor (from the pool's own numbers, capped by a route the operator committed once), sells the collateral that covers it at a Chainlink-derived `minOut`, and the flash executor reverts unless the health factor ends at or above the target. A module of another take, a price/time trigger or a plain module cannot reach it; if the flash fails the module's call falls back to the committed full exit (owner and operator get the revert instead). Foundry, Halmos (access, committed numbers, vault caller on the executor, three broken variants) and a fork demo on the real Bonzo pool (HBAR -20%: HF 1.08 -> 1.56, one `poke()`); `FLASH_EXECUTED` carries the take id. **Needs a live testnet step:** a vault-owned Bonzo position needs Bonzo's incentives controller and oracle to accept it (Known gaps), the owner approvals and an executor registered for the vault.

**S3** Contract factory (`src/factory/*`, `tools/factory-agent`, `contracts/test/halmos/PerTakeBase.sol`, migration 011, `npm run factory`): a job turns a take's kill conditions into a verified rule module. Composition (default) instantiates the approved primitives, free-form lets the Claude Agent SDK (isolated subprocess, restricted to forge/halmos/slither and files in a per-job copy of the Foundry project) write a module that implements `IRuleModule`. Both face the same per-take Halmos gate, filled from FIXED templates (fires on a fresh cross, holds while the thesis holds, never fires on stale / non-positive / incomplete / future data, only `vault.exit` or `vault.deleverage`, no funds moved), generated unit and fuzz tests, Slither, an optional paid pashov audit (free-form only), a local anvil simulation, then a dry-run ship: deploy transaction, Sourcify/HashScan request, `registerRule`, `RULE_DEPLOYED` with the code, test, Halmos and audit hashes, `rule_modules` row and the template saved as a skill. A failing gate rejects the job and the take stays on off-chain monitoring. `npm run factory -- strength` runs the broken-module strength check over the generated properties. A real composition run (forge, 19 Halmos properties, Slither, anvil) is in `docs/modules.md`. **Needs a live step:** the audit and free-form generation are paid (never run here), plus the operator key and `LIVE_TX=1` to ship.

"Dry-run only" means: simulated against the mirror node, logged, never sent. "Needs a live testnet step" means an operator action is
required before it can run for real (listed in [Going live](#going-live-testnet)).

## Architecture

```mermaid
flowchart LR
  subgraph Web["web/ (Next.js)"]
    UI[agent transcript /new · take page + morph · hunch list · profile]
  end
  subgraph API["src/api (Hono)"]
    R[routes + SSE]
    SVC[take service]
  end
  subgraph Agent["src/agent"]
    TH[thesis compiler]
    PL[basket planner]
    EV[evidence graph + conviction]
  end
  subgraph Services["src/services"]
    RT[runtime: composition root]
    AG[evidence agent]
    WS[watcher service]
    TR[entry triggers]
  end
  subgraph Exec["execution"]
    POL[policy engine<br/>preTool · postNormalize · postCore · postTool]
    EX[executor: simulate → send → saga]
    VEN[venue adapters<br/>SaucerSwap · Stader · SODAX · Bonzo]
    FL[flash client + FlashExecutor.sol]
  end
  subgraph Watch["src/watcher"]
    KW[kill-condition watcher]
    LQ[liquidation monitor]
    PY[price chain<br/>Pyth Hermes → Chainlink on Hedera]
  end
  UI -->|HTTP + SSE| R --> SVC
  SVC --> TH --> PL
  PL -->|dry-evaluates each leg| POL
  SVC -->|confirm| EX
  EX -->|every stage| POL
  EX --> VEN
  EX -->|LEG_EXECUTED · TAKE_OPENED · EXIT| HCS[(HCS topics)]
  EX -->|mirror /contracts/call| MIR[(mirror node)]
  PY --> KW -->|exitTake| EX
  PY --> LQ --> FL --> POL
  AG --> EV -->|EVIDENCE · CONVICTION| HCS
  AG -->|exit / trim| EX
  KW -->|decision node| AG
  TR -->|armed take fires| EX
  EV --> DB[(Postgres + pgvector)]
  EX --> DB
  RT -.wires.-> API & Agent & Exec & Watch
    subgraph Chain["on-chain (contracts/, deployed on testnet)"]
    TV[TakeVault<br/>caps · adapters · committed exits]
    RM[rule modules<br/>poke · HSS self-schedule · deleverage]
  end
  subgraph Edge["entry and owner surfaces (mostly backend)"]
    XB[X bot · conditional takes · macros]
    AP[approvals · multisig owner]
    SK[skeptic · x402 · identity · leaderboard]
    PM[Polymarket · bridges · stocks]
  end
  EX -->|TAKE_VAULT_NETWORK set| TV
  RM -->|vault.exit / deleverage| TV
  FAC[contract factory] -->|registerRule| RM
  XB --> SVC
  AP -->|ScheduleCreate| EX
  SK --> SVC
  PM --> EX
```

The lanes only touch through `src/shared/schemas.ts` (zod), `src/shared/ports.ts` (interfaces) and each module's `index.ts`
([docs/modules.md](docs/modules.md)); `src/services/runtime.ts` is the one place that wires them together.

## Directory map

| Path | What |
|---|---|
| `src/shared` | zod schemas and the port interfaces every module codes against |
| `src/config`, `src/lib`, `src/db`, `src/llm`, `src/hcs` | env loader and capability matrix, hash/http/mirror/rpc helpers, Postgres client and migrations, AI SDK models and embeddings, HCS envelopes, publisher and reader |
| `src/catalog` | per-network asset allowlist with keyword search |
| `src/venues` | SaucerSwap V1/V2, Stader HBARX, SODAX adapters and the registry |
| `src/agent/thesis`, `planner`, `evidence` | thesis compiler, basket planner, evidence graph with conviction scoring |
| `src/policy`, `src/router`, `src/tools` | four-stage policy engine and HAK v4 hooks, phase × network tool router, policy-gated HAK tools and the Bonzo adapter |
| `src/executor` | plan DAG, simulation, idempotent ledger, sagas, SDK sender, exit and trim |
| `src/watcher` | price sources (Pyth Hermes, Chainlink on Hedera, fallback chain), kill-condition engine, mirror poller; `watcher/liquidation` is the Bonzo liquidation monitor |
| `src/flash` | Bonzo reads, flash strategy planner and gated executor |
| `src/fork` | local Hedera forks: HTS-emulating JSON-RPC forwarder, anvil, fork mirror and sender, fork-only cheats, Bonzo world setup |
| `src/memory` | profile store and hybrid (BM25 + vector + recency + outcome) memory retrieval |
| `src/api` | Hono HTTP API, SSE graph stream, Postgres repository |
| `src/services` | composition root, evidence agent, watcher and API services, entry triggers, HAK toolkit, `dev.ts` |
| `contracts` | Foundry project: `FlashExecutor.sol`, `TakeVault.sol` + adapters, `rules/` (rule modules, factory, HSS schedule, deleverage variant), unit, fork and Halmos tests |
| `src/vault`, `src/rules`, `src/factory` | TakeVault client/encoders/routing, rule-module compiler, installer, keeper and schedule keeper, contract factory pipeline (`tools/factory-agent` is its sandboxed Agent SDK subprocess) |
| `src/xbot`, `src/conditional`, `src/skills` | X bot (mention polling, grammar, handle binding), conditional take arming and limit orders, saved macros |
| `src/approvals`, `src/multisig`, `src/identity` | scheduled-transaction approvals, threshold-key vault owners, ERC-8004 identity/reputation and HCS-14 UAID |
| `src/agent/skeptic`, `src/x402`, `src/leaderboard` | Skeptic review and fades, x402 client/news/sell feed, HCS-computed leaderboard |
| `src/stocks`, `src/polymarket`, `src/venues/bridges` | stock legs and eligibility, Polymarket trading and float, LayerZero/CCIP/Axelar adapters |
| `web` | standalone Next.js app (own `package.json`) |
| `scripts/demo` | `dry-run.ts`, the end-to-end dry-run demo; `m11-fork.ts`, M11 on a local testnet fork; `vault-fork.ts` and `vault-deleverage-fork.ts`, the vault and the flash deleverage on a fork |
| `scripts/takes`, `scripts/dev` | conditional take CLI; Foundry/uv PATH wrapper and `strength-check.mjs` |
| `scripts/setup`, `scripts/dev` | HCS topic creation, `doctor`, the Foundry/uv PATH wrapper |

## Setup

1. **Node 22+** and npm.
2. **Postgres with pgvector** (container `lives-pg`, e.g. `docker run -d --name lives-pg -e POSTGRES_PASSWORD=... -p 5432:5432 pgvector/pgvector:pg17`);
   put the URL in `DATABASE_URL`.
3. **Foundry** (`foundryup`) and **Halmos** (`uv tool install halmos`). `scripts/dev/with-foundry.mjs` finds both even when the PATH of an
   open terminal does not have them yet. Contract libraries are git submodules: `git submodule update --init --recursive`.
4. **Environment:** copy `env.example` to `.env` and fill it in (accounts, API keys, topic ID). `.env` is gitignored; never commit it.
5. Install and migrate:
   ```
   npm install
   npm --prefix web install
   npm run db:migrate
   npm run doctor
   ```
   `npm run doctor` checks tools, database, accounts, balances, contracts, tokens and API keys, and never prints secret values.

## Running

| Command | What |
|---|---|
| `npm run dev` | API (`:8787`) + kill-condition watcher + evidence agent + entry triggers in one process (+ liquidation monitor with `LIQUIDATION_MONITOR=1`) |
| `npm run dev:api` / `npm run dev:watcher` | one half only; graph events cross processes through Postgres `LISTEN/NOTIFY` |
| `npm run dev:web` | the Next.js app on `:3000` (`NEXT_PUBLIC_API_URL`, default `http://localhost:8787`) |
| `npm run demo:dry` | the end-to-end dry-run demo; `-- --mock-llm` scripts the model (no paid calls); also `--text=`, `--amount=`, `--risk=` |
| `npm run demo:fork` | M11 on a local fork of Hedera testnet (below); `-- --drop=12` sets the HBAR drop, `--keep` leaves anvil running |
| `npm run demo:vault` | S1 on a local fork: vault legs within limits, on-chain denials (`PerTxLimit`, `PerDayLimit`, `AdapterNotAllowed`, `NotOwner`, `NotAuthorized`), committed exit |
| `npm run demo:deleverage` | S7 on a local fork: HBAR drops, one rule-module `poke()` flashes the vault's Bonzo position back to the target health factor |
| `npm run dev:xbot` / `xbot:once` / `xbot:parse -- "<text>"` / `xbot:auth` | N1 X bot loop, one poll, offline grammar check, bot-account login that writes `X_USER_ACCESS_TOKEN`/`X_USER_REFRESH_TOKEN` to `.env` (`dev` starts the bot when `X_BEARER_TOKEN` and `X_BOT_USER_ID` are set) |
| `npm run takes:arm` / `takes:armed` / `takes:cancel` | N3 conditional takes |
| `npm run rules` | S2/S4/S7 rule modules: `compile`, `hashes`, `install`, `check`, `poke`, `schedule` (`-- --help`) |
| `npm run factory` | S3 contract factory jobs (`strength` subcommand; `--audit` or `FACTORY_AUDIT=1` for the paid audit) |
| `npm run memory:consolidate` | S5 nightly consolidation by hand (`--dry`, `--user`, `--day`) |
| `npm run skills` | N9 `list`, `save --take <id>`, `run <id> --dry` |
| `npm run x402` | N4 `probe`, `payments`, `news` |
| `npm run approvals` / `identity` / `multisig` | N7 (`list`, `show`, `sign --dry`, `reject`, `sync`), N5 (`show`, `uaid`, `register --dry`, `reputation`, `publish`, `verify`, `sync`), N8 (`create`, `propose`, `status`, `sign`, `register`) |
| `npm run bridges` / `poly` / `leaderboard` | N10 (`list`, `quote`, `build`, `status`, `verify`), N12 (`search`, `forecast --dry`, float), N11 (read-only; `-- --source=mirror --topic <id>`) |
| `npm run stocks:refresh [-- --pyth]` | N2 regenerates `src/catalog/sodax-stocks.ts` from the SODAX registry |

`npm run demo:dry` runs, on testnet, in a throwaway Postgres schema: take → thesis → basket (every leg dry-evaluated by the policy engine)
→ mirror-node simulation → dry-run execution → HCS envelopes (printed, never sent) → a synthetic price crosses the kill level → the
watcher fires → dry-run exit. It forces `LIVE_TX=0`.

## Decision pipeline

1. **Take** (`POST /takes`): text is sanitized (`<graph>`/`<node` markup stripped), the user's profile and relevant memories are loaded.
2. **Thesis + kill conditions** (`compileThesis`): the model proposes exposures, horizon, assumptions and kill conditions; code enforces
   catalog-only assets, bearish inversion, and at least one machine-checkable condition (defaults: `timeAfter(horizon)` and
   `drawdownBelow(profile.maxDrawdownBps)`).
3. **Basket** (`planBasket`): candidates per instrument allowed by the risk dial, quoted on live venues; the model only proposes weights;
   a deterministic normalizer applies the profile caps; each leg gets a committed **exit route**; each leg is dry-evaluated by the policy engine.
4. **Four-stage policy** (`src/policy`): `preTool` (phase, banned/allowed assets) → `postNormalize` (caps, slippage, impact, leverage) →
   `postCore` (decoded calldata: target allowlist, recipients, amounts) → `postTool` (spend tracking, audit). Rules are deterministic; a
   violation is a `deny`, or `needs_approval` above the autonomy threshold. The same engine backs the HAK hooks the LLM-facing tools run under.
5. **Simulation** (`mirror /contracts/call`): every EVM step is simulated from the funded sender before anything is sent; a revert aborts.
6. **Saga execution** (`src/executor`): DAG order, `executions` row claimed by idempotency key *before* sending, compensation on failure,
   `LEG_EXECUTED` / `TAKE_OPENED` published. Dry-run unless `LIVE_TX=1`.
7. **HCS** (`src/hcs`): canonical-JSON envelopes with recomputable hashes (`THESIS`, `PLAN`, `LEG_EXECUTED`, `EVIDENCE`, `CONVICTION`,
   `EXIT`, `TOOL_AUDIT`, ...), indexed locally in `hcs_messages`.
8. **Watcher / evidence / conviction** (`src/watcher`, `src/services/agent.ts`): the watcher evaluates kill conditions on price ticks and a
   timer; findings are labelled by the model (polarity, strength, hypotheses) but **scored in code**, which updates conviction and decides
   hold / trim (`conviction < tauTrim`) / exit (`< tauExit`). Decisions above the autonomy threshold are parked for owner approval.
9. **Exit** (`exitTake`): unwinds through the committed exit routes, exactly once per take (claim in `watcher_state`), publishes `EXIT`.

## M11 on a local testnet fork

Bonzo testnet cannot run M11 (Known gaps), so `npm run demo:fork` runs it on a local fork instead: anvil forks Hedera testnet through
`src/fork/forwarder.ts`, a JSON-RPC forwarder that uses hedera-forking's HTS emulation, so HTS tokens hold their real testnet balances.

- **Real:** the Bonzo LendingPool and its tokens, the SaucerSwap V1 router and pairs, the operator and borrower accounts, and the agent's
  code: `planFlash`, `executeFlash`, the policy engine, the liquidation monitor and the Chainlink price source.
- **Supplied on the fork:**
  - The incentives controller becomes a no-op.
  - The oracle reads settable feeds seeded from Chainlink's Hedera testnet answers.
  - The WHBAR/USDC pool is set to the oracle price (on testnet it quotes about $2.50 per HBAR).
  - Balances are dealt through the emulation's storage slots.
- **Flow:** an LP seeds the reserves. The borrower borrows at 99% of max LTV. The operator runs a leverage loop, a deleverage and a
  collateral swap through `FlashExecutor`. Then HBAR drops 12%: the price source ticks, and the monitor plans and sends the liquidation.
  It settled about 3 s after the drop, with a 3.56 USDC profit.

Transactions go to anvil on localhost through the fork sender (impersonation, no keys). `LIVE_TX` is set only inside the demo's env and
only reaches that sender. Needs Foundry and the local Postgres. `set FORK_TESTS=1&& npx vitest run src/fork` checks the forwarder against
live testnet state.

## Verification

`npm run check` = `tsc` → `vitest run` → `forge test` → `halmos` → `next build` (web). Individual pieces:

| Command | What |
|---|---|
| `npm run typecheck` | strict TypeScript over `src`, `scripts` |
| `npm test` | vitest; DB tests use the local Postgres in an isolated schema and skip when it is unreachable |
| `npm run contracts:test` | Foundry unit tests with mocks (fork tests skip without `FORK_TESTS`) |
| `npm run contracts:fork` | read-only fork tests against Bonzo testnet |
| `npm run contracts:halmos` | symbolic `check_*` properties (several minutes) |
| `npm run contracts:strength` | S2/S3/S4 strength check: the Halmos properties must pass on the controls and produce a counterexample for every deliberately broken module (15 variants) |
| `npm run web:build` | web typecheck, lint and production build |
| `set LIVE_READ=1&& npx vitest run src/venues src/flash src/watcher` | live read-only tests (mirror node, JSON-RPC, SaucerSwap, Hermes, Chainlink); Windows cmd syntax. Also gates the live-read cases of `src/stocks`, `src/identity`, `src/venues/bridges` |

Last runs (2026-12-06, see [handoff.md](handoff.md)): `tsc` clean; vitest 1,791 passed / 28 skipped; forge 299 passed / 1 skipped;
Halmos 68 properties in 7 contracts (RuleModule now 22 with the per-take interval), 0 failed or timed out (run `forge build --ast --force`
first if Halmos reports `KeyError: 'ast'`); `contracts:strength` 16 variants; web `tsc` and lint clean. `demo:*` and `web:build` were last run
in the integration entry. Postgres-backed tests skip without a reachable database.

## Safety switches

- `LIVE_TX` (default `0`): the only way a transaction is sent. Without it the executor simulates and logs, the HCS publisher logs
  envelopes with synthetic sequence numbers (`dry_run` rows), SODAX submission and flash execution refuse, and the demo forces it to `0`.
- Policy defaults are conservative (per-tx $250, per-day $500, 100 bps slippage, autonomy threshold $100, `ask` / `threshold` / `auto`
  per user); hard-rule changes to a stored profile need `ownerSig`.
- Calldata the policy engine cannot decode needs approval instead of being guessed (Stader and FlashExecutor have decoders in
  `src/services/decoders.ts`).
- Idempotency keys (`<takeId>:<stepId>`) on every step, SODAX intents included; a crashed send is reconciled from the mirror node, never re-sent.
- Tests never hit paid APIs or send transactions; live read tests are gated by `LIVE_READ=1`.
- Further gates added by S/N (all off or dry-run by default, listed in `env.example`):
  - Vault routing needs `TAKE_VAULT_<NETWORK>` (+ `TAKE_VAULT_ADAPTERS_<NETWORK>`); rule modules need `RULE_FACTORY_<NETWORK>`, the S7 variant `DELEVERAGE_RULE_FACTORY_<NETWORK>`. Unset means the previous behaviour.
  - `FACTORY_AUDIT=1` (paid audit; free-form generation also needs `ANTHROPIC_API_KEY`). A factory ship is dry unless `LIVE_TX=1` and the job is not a dry run.
  - X bot posts only with `X_POSTING_ENABLED=1` and `LIVE_TX=1`; handle trades need both an X sign-in and a verified wallet signature.
  - `STOCKS_ENABLED=1` plus an owner-signed jurisdiction attestation for stock legs; `POLYMARKET_ENABLED=1` plus a passing geoblock check for Polymarket; `X402_SELL_ENABLED=1` to sell evidence. x402 purchases are bounded by `X402_*` caps and only configured origins.
  - Bridges: the policy engine denies any recipient outside `BRIDGE_DEST_ADDRESSES` (default our own address) and anything above `BRIDGE_MAX_PER_TX_USD`.
  - Owner-level changes (profile hard rules, memory diffs, stock eligibility) need `ownerSig`, still only checked for presence unless `STOCKS_OWNER_ADDRESS` is set; vault owner actions can go through a threshold-key owner (N8) and scheduled approvals (N7).
  - `SKEPTIC_ENABLED` (default on) blocks `confirm` on high-severity objections.

## Going live (testnet)

Testnet steps 1 and 5 (contracts) were done on 2026-12-06; the rest needs an operator. Deployed addresses and the `.env` lines: [docs/blockers.md](docs/blockers.md).

1. Done: supervised `LIVE_TX=1` runs with the funded testnet operator; the API runs dry otherwise. Keep takes small.
2. The flash executor is deployed (`setup()` and `setVault` done, `FLASH_EXECUTOR_TESTNET`); still to do: seed the Bonzo testnet reserves (wrap HBAR → WHBAR → deposit; USDC), grant `approveDelegation` on the variable debt token, open the
   borrower's position, then set `LIQUIDATION_MONITOR=1`. **Blocked** until Bonzo prices its testnet reserves and fixes the incentives
   controller (see Known gaps); `npm run demo:fork` runs the same steps on a local fork meanwhile.
3. Optional: add HBAR/USD to the `PYTH_API_KEY` grants for streaming HBAR prices; until then HBAR/USD comes from Chainlink (`npm run doctor`
   lists which feeds the key reads).
4. Mainnet (SODAX, Stader, real SaucerSwap prices) only with a small float and a wallet-bound SODAX gateway.
5. Should/Nice tiers (each is dry-run until its step is done; the full deduplicated list with exact actions is [docs/blockers.md](docs/blockers.md)):
   - Contracts: done on testnet (vault, adapters, both rule factories with per-take intervals, deleverage factory, flash executor; owner setup; one AI audit). Mainnet repeats the same steps; get a human audit before real funds.
   - Accounts and keys: done: `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, X app + bot tokens (N1). Open: x402 facilitator and news endpoint (N4), `AGENT_PUBLIC_URL` and `LIVE_TX=1 npm run identity -- register` (N5), Polymarket Deposit Wallet and Session Key (N12), key holders' public keys (N8).
   - Humans: HashPack `ScheduleSign` (N7, N8), owner wallet signatures for `ownerSig`, stock attestation and Polymarket withdrawals.

## Known gaps and [verify] items

- **Live sends so far (testnet, 2026-12-06):** contract deploys and owner setup, HCS publishing, one vault take (`openTake` + `vault.execute`),
  rule-module installs and Schedule Service self-checks, a factory ship. SODAX submission, bridges, x402, Polymarket and anything on mainnet
  were never sent.
- **HSS self-scheduling (S4) ran once on testnet (2026-12-06).** A schedule booked from the module's own frame (a full contract, which avoids
  hiero-consensus-node#27263) executed at its booked second and the poke booked the next one. Measured: the scheduled call cost 2.58 HBAR, less than the
  4M gas limit (about 7.3 HBAR at 181 tinybars a gas), but the module must hold the whole limit or the call fails with `INSUFFICIENT_PAYER_BALANCE`, so
  `MIN_RESERVE` is now 8 HBAR and the check interval is a per-take module parameter (300 s to 30 days; at 15 minutes a take costs about 250 HBAR a day).
  The installer and the factory send each new module its reserve from the operator (gas-limit hold + about 2.6 HBAR per check over the horizon,
  capped by `RULE_RESERVE_MAX_HBAR`) and arm it; nothing funds it from the vault, and changing a live take's interval needs a new module. A rule that fired but left the take open (a route failed) is not re-scheduled on-chain, the off-chain keeper retries it.
  HSS throttling under many open takes is the PROPOSAL's open question 4: one schedule per module, spread by a jittered back-off; the keeper-module
  alternative is described in `contracts/README.md` and not built.
- **The contract factory (S3) has shipped one composition live (testnet) and run one paid audit (the vault surface, $4.79).** Free-form generation and the
  fix loop are exercised only through mocks and the sandbox policy tests; generation quality and the fix loop's convergence are untested against the real model. The audit skill expects
  bash and awk (Git for Windows on Windows). The gate proves the module against mocks of the feeds, the pool and the vault; Hedera behaviour (HTS, the Schedule Service, the
  real oracles) stays with testnet runs. The verification request goes to Sourcify's v2 metadata endpoint (HashScan shows Sourcify's matches; server-verify.hashscan.io now
  redirects there); the first live module verified as `exact_match`. Slither's High/Medium findings in the approved library (`src/rules`) are recorded, not blocking: they were audited with the code hash.
  A rule the templates have no property for (an `allOf` root, nested combinators, a `<` level of 1, a deadline before 1970-01-24) is rejected and the take stays off-chain.
- **Rule-triggered deleverage (S7) was only run on a local fork.** The vault's whole path (committed route, module poke, flash loan, repay, aToken
  pull, SaucerSwap sale, health factor check) ran against the real Bonzo pool and SaucerSwap router state through anvil, with the oracle feeds,
  incentives controller and pool price supplied locally. **[verify]** on testnet: a vault-owned position (the vault must be HTS-associated with the
  tokens), that the aToken `transferFrom` the executor does is allowed by Bonzo's incentives controller, and that SaucerSwap's WHBAR/USDC depth covers the
  sale at the committed slippage (testnet pools trade far from the market). The fallback full exit cannot withdraw collateral while debt is
  outstanding, so for a levered Bonzo take a failed deleverage ends in `DeleverageFailed` + `ExitRouteFailed` and relies on the off-chain monitor.
  A gap move beyond the committed `maxRepay` (sized for a poke that finds HF 1.02) also ends there. Two nested-division laws of `ExitMath` are fuzzed,
  not proved by Halmos (solver timeout).
- **Prices:** Pyth grants are per market. The key reads USDC, USDT, BTC, ETH and SOL; HBAR, DAI and LINK get 403 "Not entitled" and fall
  back to Chainlink on Hedera (polled every 15 s, the deviation band as confidence). SAUCE has no feed on either, so kill conditions on it are
  undecidable and USD normalization falls back to declared values; HBARX/USD is derived from Chainlink on mainnet only. The demo uses a
  manual price source.
- **SODAX:** on mainnet with `LIVE_TX=1` the gateway signs with the operator's wallet (`src/venues/sodax/wallet.ts`); live HBAR→USDC and
  USDC→AAPL intents were delivered on 2026-12-06. The recipient must be associated with the output token first (auto-association runs out of
  gas on delivery), SOLVED is not delivered, and the wallet signs operator steps only, so SODAX legs cannot spend from the vault. Bridge-in/out
  are planned and quoted only. The solver's floor is about $1; the per-asset minimum notional is our planning floor; the bridge fee is assumed 0.
- **Funding:** takes are funded in `FUNDING_ASSET` (default HBAR on both networks; `USDC` is the alternative, and a SODAX bridge-in needs it).
  The mainnet vault holds 100 HBAR since 2026-12-06. On testnet the planner builds no leg
  for the funding asset itself, and testnet has no V2 HBAR/USDC pool to add liquidity to, so a bullish HBAR take on testnet builds no basket;
  a bullish SAUCE take buys SAUCE (whose exit route then fails on-chain for lack of a feed), and a bearish take needs risk dial 3 and Bonzo
  borrowing (broken on testnet).
- **Dry-run fidelity:** dependent steps cannot be simulated honestly without the earlier steps' effects; with `dryRunDependentReverts` (set by
  the services) their revert is recorded as `simulationUnverified`. Independent steps always gate.
- **Mainnet V2 quotes** go through the mirror node (Hashio blacklists the mainnet QuoterV2) and the public mirror rate-limits
  `/contracts/call` (HTTP 429): use a private mirror or RPC endpoint for mainnet.
- **Bonzo:** the HAK Bonzo plugin is v3-era (no hooks), so `src/tools/bonzo.ts` reimplements the pool calls. Supply and repay need an ERC-20
  approve step in the plan. Health factors are read for the operator account only.
- **Bonzo testnet oracle:** the AaveOracle has no asset sources and its Supra fallback has no assets, so every price read reverts with
  `UnsupportedAsset()` and all six reserves are empty. Borrowing, liquidations and health factors of accounts with collateral revert; only
  deposits, withdrawals without debt and mode-0 flash loans work. That blocks the borrower position, the leverage loop and live liquidations
  on testnet. `test_fork_oracleCannotPriceAnyReserve` tracks it (it fails once Bonzo prices the reserves), and
  `test_fork_chainlinkSourcesPriceTheReserves` shows the fix: point the oracle at Chainlink's Hedera testnet feeds (owner only, so a fork or Bonzo).
- **Bonzo testnet deposits:** the aTokens' incentives controller (`0xdfd4…b760`) rejects them in `handleAction` with `CALLER_NOT_AUTHORIZED`
  (traced on the fork), so every deposit reverts on testnet too, and borrows would as well. The fork demo replaces the controller with a no-op.
- **Fork emulation:** hedera-forking emulates the int64 HTS `mintToken` only, so the WHBAR helper's `deposit()` (wrap HBAR) reverts on the
  fork, and the demo deals WHBAR instead. `FlashExecutor.setup()` also reverts there (no `associateToken` for contracts), but the emulation
  does not enforce associations.
- **Flash:** `FlashExecutor` is deployed on testnet but unusable while Bonzo's testnet oracle is broken; `check_ceilDiv_isCeiling` is proven only below 2^24 (fuzz-covered above); only some `reach_*` /
  `checkBroken_*` Halmos functions were run (commands in `contracts/README.md`).
- **X bot (N1):** `src/xbot` polls `GET /2/users/{id}/mentions` (`npm run dev:xbot`, `xbot:once`, `xbot:parse -- "<text>"`; the all-in-one `npm run dev`
  starts it only when `X_BEARER_TOKEN` and `X_BOT_USER_ID` are set). Commands are parsed by code (`in`, `fade`, `if … , in`, `exit`, `status`, `trim`);
  the model reads only the cleaned referenced post. Posting needs `LIVE_TX=1` **and** `X_POSTING_ENABLED=1`, otherwise replies are logged. The app
  keys and the bot's OAuth 2.0 tokens are configured (`npm run xbot:auth`). Handle binding: /profile "Trade from X" signs in with X and links a
  Hedera wallet by a `hedera_signMessage` signature from a browser wallet extension over WalletConnect (`WALLETCONNECT_PROJECT_ID`; the wallet
  needs an account on the app's network, so HashPack needs a testnet account); a handle trades only with both. Mentions older than 30 minutes are ignored, `fade` of a bullish post needs risk dial 3 (it is a short),
  and a take that needs clarification must be answered in the app. X replies to a take opened by a *different* process are found by polling `hcs_messages`.
- **Identity and approval:** one dev user (X handles bind to app users, but policy and profile still resolve through the runtime's single user); owner approval is an API-level flag, `ownerSig` is checked for presence,
  not verified. Approval and clarifications still live in `watcher_state` under `api:intake:<id>`; the entry condition moved to
  `conditional_triggers` (migration 030; old entries are backfilled and still read as a fallback).
- **Conditional takes:** `POST /takes/conditional`, `POST /takes/:id/cancel`, `npm run takes:arm|takes:armed|takes:cancel`. Mainnet price
  entries "buy X below L" on SODAX assets become native SODAX limit orders (swap intent, `deadline = 0`; dry-run unless `LIVE_TX=1` and a
  wallet-bound gateway is injected; the default gateway has none), everything else is watched by the trigger loop. A filled limit order
  marks the take `open` but the executor ledger does not reconcile the fill (no execution rows); the SDK hash `getStatus` keys on for
  limit orders is a [verify] item.
- **Web screens still missing:** memory diffs, pending decisions, the approvals inbox, macros, leaderboard, identity and vault-owner screens (the web has the agent's live steps, the Skeptic's review, morphs, check intervals and X + wallet linking). Still not built: Supra as a second oracle (unverified on Hedera), the HSS keeper-module alternative, Hedera DID issuance for the UAID (documented only), a CCIP bridge-in, contract-key owners for N8, and a Polygon signer/`RedeemPort`/`WithdrawPort` for live Polymarket sweeps and redemptions. Capabilities marked `[verify]` in PROPOSAL §11 (Stader testnet, HLiquity) stay `false` in `src/config/networks.ts`.
- **Contracts are deployed on testnet only and have had one AI audit** (pashov, vault surface: 0 high / 8 medium, mostly operator trust), no human audit. The vault invariants and the rule primitives are proved with Halmos on the real contracts and fuzzed with Foundry; the adapters' HTS association and transfers worked live on testnet for one SaucerSwap leg. Day limits use a fixed UTC day, not a rolling window; a failed exit route emits `ExitRouteFailed` and keeps the take open. SODAX legs stay on the operator account (SODAX intents from a contract are **[verify]**), and Chainlink feeds on testnet exist only for HBAR/USD and USDC/USD.
- **Auth and signatures:** the S6 pending-decision endpoints trust the `userOf` dev-user seam (real auth belongs in `resolveUser`); `ownerSig` is presence-checked except for stock eligibility with `STOCKS_OWNER_ADDRESS`; the wallet link verifies a `hedera_signMessage` SignatureMap against the account key on the mirror node (not yet signed with a real HashPack account); HashPack's `ScheduleSign` UX is **[verify]**.
- **Approvals/multisig:** a schedule that executed is trusted as done (a reverted inner `ContractExecute` is not re-read); owner approvals publish to the agent topic; a threshold owner needs the vault deployed first and a `transferOwnership` from the current owner's wallet.
- **Memory (S5):** `tauTrim`/`tauExit` changes are proposals (only `preferredVenues` and `trimPct` apply directly); without embeddings the nightly job applies retirements and the profile part and defers memory writes.
- **Skeptic/X/stocks/macros:** a model failure asks the owner to confirm instead of clearing; X replies go to the mention post; stock swaps and the $5 floor were never tested with SODAX, and `BLOCKED_STOCK_JURISDICTIONS` needs legal review; macro takes only unwind through the legs `attachMacroLegs` records and native Hedera steps (association, transfers) are not expressible; a limit-order fill opens the take without executor ledger rows.
- **Bridges/Polymarket/x402:** nothing was sent; bridge steps do not go through the TakeVault; the USDC take funding asset is not bridgeable with LayerZero/CCIP/Axelar; x402 was tested against a local fake seller and facilitator only (facilitator HBAR/`0.0.0` fee-payer support is **[verify]**); this machine is geoblocked for Polymarket.
- **Leaderboard (N11):** P&L uses USD amounts from receipts, not on-chain price lookups; fades are paper positions scored as the negative of the faded take's return (floored at -100%).
- **Agent harness:** every prompt carries the current date and time; the thesis compiler and the Skeptic call `web_search` (Brave or Tavily when a key is set, else Anthropic's server-side search), `fetch_page` (public http(s) only, text fenced as untrusted) and `market_snapshot`. The Polymarket forecaster and the evidence labeller do not use the tools yet; trims and exits the evidence agent runs do not record executor steps.
- **Local ports:** Empryo's phone-service bridge also listens on `127.0.0.1:8787`; the API binds `0.0.0.0` + `[::]`, so browsers reach it over `::1`, but a client resolving `localhost` to `127.0.0.1` gets the bridge. Set `API_PORT` and `NEXT_PUBLIC_API_URL` to another port if that bites.
- **`web/`** pins TypeScript 5.9 (Next compatibility); the root uses TypeScript 7. Start the dev server from the repo root (`npm run dev:web`): with `web/` as the working directory, a log file the tooling writes under `web/` makes Next reload in a loop.
- **[verify] markers in code:** Bonzo reserve list on testnet, SaucerSwap fee tier 1500 tick spacing, SODAX bridge fee and money-market rates,
  Stader contract IDs (plugin defaults confirmed by a live `isStakePaused()` read).
