# Living Takes: Technical Proposal (Draft v0.2)

> Working name. Target track: ETHGlobal Agentic Markets, Hedera "Smartest DeFi Agent".
> Facts about third-party protocols were checked against public docs on Dec 2–3, 2026 and are cited inline. Items marked **[verify]** still need confirming against live contracts.
> Repository: [github.com/Ungter/Lives](https://github.com/Ungter/Lives).

---

## 1. Summary

Living Takes is an agent that turns a market take ("HBAR is going to the moon", "AI power demand is underrated") into a position on Hedera. The position's exit rules are enforced on-chain. After entry, the agent keeps checking whether the take still holds, and it learns the user's preferences over time.

Take-to-basket products already exist (e.g. Thesis). Three properties set this one apart:

1. **Falsifiable takes.** Before any money moves, every take is compiled into kill conditions a machine can check: price, loan health, time and drawdown.
2. **Self-enforcing positions.** Kill conditions are deployed as small rule contracts. The agent composes or writes them, Halmos symbolically verifies each one against the take's kill conditions, a multi-agent auditor audits them, and Hedera's own Schedule Service wakes them. They can unwind a position even when the agent is offline.
3. **Living evidence.** After entry the agent keeps an evidence graph for each take, built on the Self-Context design. It updates a conviction score from live data, including data paid for with x402, and trims or exits within the user's limits. Every step is provable on HCS. Where a take is about a news event, the agent can also trade it on Polymarket, reached from Hedera through a SODAX bridge.

<!-- fig:glance -->

---

## 2. Glossary

| Term | Meaning |
|---|---|
| **Take** | The user's free-text market opinion, typed in the app or taken from an X post. |
| **Thesis** | Structured form of a take: direction, exposures, horizon, confidence, assumptions. |
| **Kill condition** | Machine-checkable statement that, if true, means the thesis failed: `PriceBelow`, `HealthFactorBelow`, `TimeAfter`, `DrawdownBelow`, or an evidence threshold. |
| **Basket / leg** | The set of on-chain positions that express the thesis. A leg is one venue action (swap, stake, supply, borrow, LP, stock). |
| **Risk dial** | User setting that limits which instrument classes a basket may use. |
| **TakeVault** | Per-user contract that holds take funds and enforces caps, allowlists and exit routes. |
| **Adapter** | Fixed, audited contract that performs one venue action for the vault. |
| **Rule module** | Small contract bound to one take that holds no funds. It checks kill conditions and can only call `vault.exit`. |
| **Flash executor** | Contract that runs atomic Bonzo flash-loan strategies: leverage loops, deleverage, collateral swaps and liquidations. |
| **Symbolic check** | A Halmos test that proves a property for every possible input of the real contract, or returns a counterexample. |
| **Exit route** | Unwind path committed when a take opens (adapter, path, max slippage). Rule modules cannot change it. |
| **Evidence graph** | Self-Context-style working graph for each take: hypotheses, findings, dead ends. |
| **Conviction** | Score in [0,1], computed deterministically from labelled evidence. It drives trim and exit decisions. |
| **Profile** | Typed user preferences. Hard rules are enforced by policies and vault caps. |
| **Lesson** | Consolidated takeaway from closed takes, retrieved for future decisions. |
| **Skill** | Reusable artifact the agent produced: an audited rule template or a saved macro of existing tools. |
| **pUSD** | Polymarket's collateral token: an ERC-20 on Polygon backed 1:1 by USDC. |
| **Session key** | Polymarket signer the owner authorizes to trade for a wallet; it cannot withdraw. |
| **Float** | The capped pUSD balance the agent keeps on Polymarket so trades never wait for a bridge. |

---

## 3. What it does

**Create a take**
- Type a take in the web app, or reply `@bot in $50` under any X post.
- The agent produces a thesis, kill conditions and a basket, with a reason and a "gains if right" check for every leg.
- The user confirms. If the amount is under their autonomy threshold, execution starts immediately.

**Execute across Hedera**
- Spot swaps: SaucerSwap V1/V2.
- Liquid staking: Stader HBARX.
- Lending and borrowing: SODAX money market on mainnet; Bonzo on testnet.
- LP positions: SaucerSwap V2 concentrated liquidity.
- Tokenized stocks: Robinhood stock tokens via SODAX, mainnet only, behind an eligibility gate.
- Bridging in and out: SODAX cross-network swaps.
- Native Hedera actions: transfers, token association, HCS, scheduled transactions, threshold-key multisig.

**Flash-loan strategies (Bonzo testnet)**
- Leverage loops, deleverage and collateral swaps in one atomic transaction.
- Liquidation monitoring: the watcher tracks Bonzo borrowers' health factors and liquidates underwater positions when the trade is profitable within caps.

**Trade breaking news on Polymarket (mainnet)**
- Bridges a capped float from Hedera to Polymarket through SODAX, forecasts news markets independently, and trades YES or NO only where its forecast beats the price.
- Places, moves and cancels limit orders as evidence changes, and sweeps proceeds back to Hedera.

**Enforce exits on-chain**
- Kill conditions become a rule module. Halmos proves it fires exactly when the kill conditions say, then it is audited and registered with the vault.
- The Hedera Schedule Service wakes it for time exits and periodic checks.

**Keep the take alive**
- Watchers stream oracle prices, chain events, news and X mentions into the take's evidence graph.
- Conviction updates; crossing a threshold triggers a trim, exit or rotation, subject to policy.
- The bot keeps replying in the original X thread with status and post-mortems.

**Conditional takes**
- Example: `@bot if HBAR breaks $0.06, in $50`.
- Stored as an armed trigger that executes when the oracle crosses the level.

**Learn the user**
- A preference profile, retrieval over past takes and lessons, and nightly consolidation that produces a reviewable memory diff.

**Prove everything**
- Each take has an HCS topic carrying the thesis, plan, hashes of code and audit reports, transactions, evidence summaries, exits and post-mortems.
- The agent's identity is registered via ERC-8004 / HCS-14.

<!-- fig:states -->

---

## 4. Architecture

```mermaid
flowchart TB
  IN["Intake<br/>web app · X bot · conditional triggers"]
  subgraph CORE["Agent core"]
    TC["Thesis compiler<br/>+ Skeptic review"] --> BP["Basket planner"]
    EG["Evidence graph<br/>+ conviction"]
  end
  POL["Policy layer<br/>HAK v4 hooks + policies · scheduled-tx approval"]
  EX["Execution engine<br/>simulation · sagas"]
  FAC["Contract factory<br/>compose / generate · Foundry · Halmos · Slither · pashov audit · deploy"]
  W["Watchers<br/>Pyth Hermes · mirror node · news via x402 · X mentions"]
  MEM["Memory<br/>profile · lessons · nightly consolidation"]
  PMK["Polymarket on Polygon<br/>pUSD · CLOB"]
  subgraph HEDERA["Hedera"]
    V["TakeVault"] --> AD["Adapters"] --> VEN["SaucerSwap · Stader · SODAX · Bonzo"]
    FLX["Flash executor"] --> VEN
    RM["Rule modules"] --> V
    HSS["HSS 0x16b"] --> RM
    CL["Chainlink feeds<br/>+ Supra"] --> RM
    HCS[("HCS topics")]
  end
  IN --> TC
  BP --> POL --> EX --> V
  BP --> FAC --> RM
  W --> EG --> POL
  MEM <--> CORE
  EX --> HCS
  EG --> HCS
  FAC --> HCS
  EX --> FLX
  EX -- "SODAX bridge" --> PMK
  MEM --> HCS
```

**Runtime services, all TypeScript/Node.js:**

| Service | Role |
|---|---|
| `api` | Web app backend and auth (X OAuth, wallet binding). |
| `agent` | Thesis compiler, planner, evidence loop. |
| `executor` | Transaction building, simulation, sagas, SODAX and Polymarket bridge transfers. |
| `watcher` | Price, chain, news and mention ingestion; Bonzo health-factor tracking for liquidations; Polymarket order and fill stream; trigger engine. |
| `factory` | Contract generation, testing, Halmos checks, audit and deploy, in a sandboxed workdir. |
| `xbot` | Mention polling and replies. |
| `cron` | Nightly consolidation, schedule re-arming, health checks. |

Persistence is Postgres with `pgvector` and full-text search (`tsvector`). The job queue runs on Postgres (pg-boss), or on Redis (BullMQ).

---

## 5. Concept → component → framework map

| Concept | Component | Frameworks / standards |
|---|---|---|
| LLM orchestration with policy-governed tools | Agent core | Vercel AI SDK + `@hashgraph/hedera-agent-kit-ai-sdk`, `@ai-sdk/anthropic` (Claude). Alternative: LangChain + `@hashgraph/hedera-agent-kit-langchain` |
| Hedera-native actions | Toolbox (core) | `@hashgraph/hedera-agent-kit` v4 core plugins, `@hiero-ledger/sdk` |
| Deterministic guardrails | Policy layer | HAK v4 hooks & policies (4 lifecycle stages), custom `BaseTool` tools |
| On-chain spend limits and allowlists | TakeVault | Solidity, Foundry, `@hashgraph/smart-contracts` system-contract interfaces |
| Self-enforcing exits | Rule modules | Solidity templates, Chainlink Data Feeds (`AggregatorV3Interface` from `@chainlink/contracts`), Supra push feeds as the second source |
| Self-wake on-chain | Scheduling | Hedera Schedule Service, HIP-1215 `scheduleCall` at `0x16b` |
| Agent writes its own contracts | Contract factory | Claude Agent SDK, Foundry (`forge` build/test/fuzz), Slither, `hashgraph/hedera-forking` |
| Symbolic verification of contracts | Contract factory, vault and executor CI | Halmos (a16z): symbolic execution of Foundry `check_` tests; Foundry invariant tests |
| Property tests for off-chain logic | Agent services | fast-check (TypeScript) |
| Agent audits its own contracts | Contract factory | pashov `solidity-auditor` skill (v3, 12 parallel agents) via Claude Agent SDK skills |
| Flash-loan atomic strategies | Flash executor (testnet) | Aave v2 `IFlashLoanReceiver` on Bonzo Lend testnet, SaucerSwap routers |
| Liquidation monitoring | Watchers | Bonzo `getUserAccountData` via JSON-RPC, borrower discovery from mirror node contract logs |
| DEX trading and LP | Adapters / tools | `hak-saucerswap-plugin`, SaucerSwap REST API, V1 router, V2 SwapRouter/QuoterV2 |
| Liquid staking | Adapter | Stader HBARX staking contract |
| Lending / borrowing | Adapters / tools | SODAX money market (`@sodax/sdk`), `@bonzofinancelabs/hak-bonzo-plugin` (testnet) |
| Bridging and cross-chain swaps | Tools | SODAX intents (`@sodax/sdk`, Swaps/Bridge HTTP API). Optional: LayerZero, CCIP, Axelar |
| Prediction-market trading on breaking news | Polymarket tools (6.19) | Polymarket Gamma API, CLOB V2 API with session keys, Bridge API; pUSD collateral; funded from Hedera via SODAX |
| Tokenized stocks | Tools | SODAX Robinhood stock tokens (`isRealWorldAsset`), mainnet only |
| Live data reaction | Watchers | Pyth Hermes (`@pythnetwork/hermes-client`), Hedera mirror node REST |
| Paying for data | x402 client | `@x402/hedera` (client entry), `@x402/fetch`, Blocky402 or self-hosted facilitator |
| Per-task working memory | Evidence graph | Self-Context (arXiv 2612.01681): graph ops + fold/unfold |
| Long-term memory | Memory | Postgres + pgvector + `tsvector` (hybrid BM25/embedding retrieval); embeddings from Gemini Embedding 2 via OpenRouter at 1,536 dimensions |
| Memory consolidation | Cron job | LLM summarizer → typed `MemoryDiff`, hash published to HCS |
| Audit trail | HCS | `TopicCreateTransaction` (submit key), `TopicMessageSubmitTransaction`, HAK `HcsAuditTrailHook` |
| Atomic native batches | Execution engine | HIP-551 batch transactions |
| Human approval for large moves | Approval flow | Hedera scheduled transactions (`ScheduleCreate` / `ScheduleSign`) in HashPack |
| Multisig owners | Vault ownership | Hedera threshold keys (`KeyList`) |
| Agent identity and reputation | Identity | ERC-8004 Identity/Reputation registries (Hedera testnet), HCS-14 UAID (Hashgraph Online standards SDK) |
| Social intake | X bot | X API v2 (pay-per-use), OAuth 2.0 |
| Wallet connection | Frontend | `@hashgraph/hedera-wallet-connect` (HashPack), Next.js |
| Graph visualization | Frontend | React Flow (or Cytoscape.js) |
| Simulation | Executor | Mirror node `POST /api/v1/contracts/call` (`estimate`), Foundry fork + `hedera-forking` |
| Dev-time Hedera knowledge | Build tooling | `hedera-dev/hedera-skills` (hss-system-contract, chainlink-data-feeds, supra-push-oracle, x402-payments, policy/hook creation, submission validator) |

---

## 6. Component design

### 6.1 Intake

**Web app**
- A take composer with an amount, a risk-dial override and an optional condition.
- Shows the proposed thesis, kill conditions and basket for confirmation.

**X bot**
- Ingestion:
  - Default: poll `GET /2/users/{id}/mentions`, an owned read at $0.001 per resource.
  - Alternative: X Activity API webhooks.
  - The referenced post comes from `referenced_tweets` / `conversation_id`.
- **Deterministic command grammar** (parsed by code, not the LLM):

  ```
  in <amount>        fade <amount>       if <ASSET> <op> <price>, in <amount>
  exit [take]        status [take]       trim <pct> [take]
  ```

  The amount, user and command always come from the parser. The LLM only reads the post *content* to build the thesis.
- **Handle binding:** an X handle can trade only after the user signs in with X OAuth 2.0 in the app and binds it to their vault by signing with HashPack.
- **Idempotency:** the mention post ID is the idempotency key, enforced with a unique constraint plus a row lock. A retried mention never trades twice.
- **Replies:** use the summoned-reply write ($0.010). Avoid URLs in bot posts where possible ($0.20 per post with a URL); the app links to HashScan instead.

**Conditional takes**
- Stored as `armed` takes with a trigger spec (feed, operator, level, expiry).
- Evaluated by the watcher's trigger engine.
- For simple price entries on SODAX assets, a SODAX limit order (a swap intent with `deadline = 0n`) can express the condition natively.

### 6.2 Thesis compiler

**Input:**
- the take text and source post (sanitized)
- the user profile
- the risk dial
- a market snapshot: Pyth prices, 24h change, venue liquidity
- the **asset/venue catalog**: a fixed allowlist for the active network

**Output:** strict JSON validated with `zod`. Invalid output is retried, then rejected.

```ts
type Thesis = {
  direction: "long" | "short" | "relative";
  exposures: { factor: string; sign: 1 | -1; assets: AssetId[] }[];
  events?: { question: string; side: "yes" | "no" }[]; // news/event exposures → Polymarket legs (6.19)
  horizonDays: number;
  confidence: number;            // 0..1, model-stated, informational only
  assumptions: string[];         // become hypothesis nodes in the evidence graph
  killConditions: KillCondition[]; // >= 1 machine-checkable condition required
};
type KillCondition =
  | { kind: "priceCross"; pair: PricePair; op: "<" | ">"; level: number } // e.g. "HBAR/USD": Pyth off-chain, Chainlink on-chain
  | { kind: "healthFactorBelow"; market: MarketId; level: number }
  | { kind: "timeAfter"; unix: number }
  | { kind: "drawdownBelow"; bps: number }
  | { kind: "evidence"; convictionBelow: number };   // off-chain only
```

**Rules:**
- **Falsifiability:** if no on-chain-checkable condition can be derived, the compiler asks the user. If the user doesn't answer, it defaults to `timeAfter(horizon)` plus `drawdownBelow(profile.maxDrawdown)`.
- **Retrieval:** the catalog sits in a cached prompt, with keyword (BM25) lookup for long-tail assets. Thesis reported embedding search picking off-topic names.
- **Bearish takes** invert exposure signs. Short legs are allowed only when the risk dial permits borrowing.

### 6.3 Basket planner

1. **Candidate legs:** each exposure maps to catalog instruments allowed by the risk dial.

   | Dial | Allowed instruments |
   |---|---|
   | 0 | Spot only |
   | 1 | + liquid staking, + LP |
   | 2 | + lending yield, + Polymarket legs (mainnet, N12) |
   | 3 | + borrowing (shorts / leverage, ≤ `profile.maxLeverage`) |

2. **Checks for each leg:**
   - sign check ("gains if right")
   - venue availability on the active network
   - price impact from a router or quoter quote, under the cap
   - minimum size (SODAX stock swaps have a quote minimum)
   - policy compatibility
3. **Weights:** the LLM proposes weights. A deterministic normalizer enforces the per-leg max weight, a per-venue max, and a reserve kept for gas and HSS scheduling.
4. **Exit routes:** for every leg the planner records the unwind path, committed to the vault at open (6.7).
5. **Output:** a `Plan` — a DAG of steps with preconditions (association, approvals, balances), compensations and simulation requirements.

<!-- fig:riskdial -->

### 6.4 Execution engine

**Step types:**
- **Native:** HTS association, transfers, HCS messages. Batched atomically with HIP-551 where possible.
- **Vault EVM:** `vault.execute(takeId, adapter, data)` through the JSON-RPC relay (Hashio) or `ContractExecuteTransaction`.
- **Async intent:** SODAX swaps, bridges and money-market actions. Submit, then poll status until settled. Polymarket bridge transfers and CLOB orders are async steps too (6.19).

**Simulation before every EVM step:**
- Mirror node `POST /api/v1/contracts/call` with `estimate: true`.
- Since HIP-1217 the payer needs a sufficient balance even for simulations.
- Generated contracts additionally run on a Foundry fork with `hedera-forking` emulating HTS.

**Saga semantics:**
- Every step declares a compensation.
- Example: a stock leg fails after the swaps settled. The engine either re-routes the stock leg's funds to USDC or keeps them as cash in the vault, then records a `partial` state on HCS.
- No step retries without its idempotency key.

**Accounting:**
- Entry prices come from receipts (actual amounts in and out), not quotes.
- Mark-to-market uses Pyth, with venue quotes as a fallback.

### 6.5 Policy layer (two tiers)

**Off-chain: Hedera Agent Kit v4 hooks and policies.** Every tool, including custom SaucerSwap, Stader, SODAX, Bonzo and vault tools, is built on `BaseTool` so policies apply. HAK v4 has four interception points:

| Stage | Policies |
|---|---|
| Pre-tool execution | Tool allowed in the current phase; user autonomy level; network binding |
| Post-parameter normalization | Per-tx and daily caps (USD-normalized via Pyth); token and contract allowlist; slippage ≤ cap; leverage ≤ profile; banned assets from profile; Polymarket per-take and daily budgets, float ceiling, minimum edge |
| Post-core action (tx formed, not sent) | Decode the tx and re-check the target and amounts; require approval above threshold |
| Post-tool execution | Spend tracking; HCS audit (`HcsAuditTrailHook`); notifications |

**Human approval for large moves (native Hedera):**
- Above the threshold, the agent does not execute. It creates a `ScheduleCreateTransaction` wrapping a `ContractExecuteTransaction` from the owner account. The user approves with `ScheduleSign` in HashPack.
- The schedule executes once signed, or expires.
- HAK `AgentMode.RETURN_BYTES` covers flows where the user signs directly. **[verify]** HashPack's UX for `ScheduleSign`.

**On-chain:** the TakeVault re-enforces caps and allowlists, so a compromised agent key or a policy bug cannot exceed them (6.7).

**Profile → policy compilation:** hard rules in the profile ("no leverage", "max $100/day", "no memecoins") compile into policy parameters *and* vault limits. Changing one requires an owner signature.

<!-- fig:defense -->

### 6.6 Hedera toolbox

| Venue / service | Actions | Integration | Network |
|---|---|---|---|
| Hedera core | transfer, associate, create topic, submit message, schedule, query | HAK v4 core plugins | both |
| SaucerSwap V1 (Uniswap v2-style) | swap, quote, add/remove liquidity | `hak-saucerswap-plugin`, router contracts, adapter | both (testnet prices don't track the market) |
| SaucerSwap V2 (Uniswap v3-style CL) | swap, quote, mint/increase/decrease position, collect fees | plugin + SwapRouter/QuoterV2, adapter | both |
| Stader HBARX | stake, unstake | adapter around the staking contract | mainnet; testnet **[verify]** |
| SODAX | cross-network swaps (bridge in/out), stock tokens, money market supply/borrow/repay/withdraw, limit orders | `@sodax/sdk` / HTTP API (API key) | mainnet only |
| Polymarket (Polygon, off-Hedera) | market search; limit orders: place, move, cancel; redeem | Gamma API, CLOB V2 API with a session key, Bridge API; funded and swept via SODAX | mainnet only; geo-restricted |
| Bonzo Lend (Aave v2 fork) | supply, borrow, repay, withdraw, flash loan, liquidationCall | `@bonzofinancelabs/hak-bonzo-plugin`, adapter, flash executor | testnet only (mainnet paused since the Jul 11, 2026 oracle exploit) |
| HLiquity | open trove (HBAR → HCHF) | adapter (optional) | mainnet; min debt 1,800 HCHF, so out of scope for small takes |
| Pyth (off-chain) | price stream for watchers, mark-to-market and policy USD values | Hermes client (API key) | both; no supported on-chain contract on Hedera since Aug 26, 2026 |
| Chainlink Data Feeds | on-chain prices for rule modules and exit `minOut` | `AggregatorV3Interface.latestRoundData` | both; testnet feeds update on deviation or heartbeat (3–46 min measured by the Predera template) |
| Supra push oracle | second on-chain source for deviation checks | Supra push feeds | both **[verify]** feed coverage |
| HCS / HSS / HTS system contracts | audit trail, scheduling, association | SDK + `0x167` / `0x16b` | both |
| Optional bridges | messaging / token bridging | LayerZero, CCIP, Axelar (hedera-skills) | varies |

**Tool router:**
- The agent exposes tools by phase, keeping each LLM call's tool list small:

  | Phase | Tools exposed |
  |---|---|
  | intake | catalog search, quotes |
  | plan | quotes, liquidity, simulation |
  | execute | vault and venue tools |
  | monitor | read-only + trim/exit + Polymarket order moves/cancels |
  | factory | factory tools only |

- Tools also filter by the active network's capability matrix (§11).

**Macro skills:** a successful multi-step sequence can be saved as a parameterized macro. Example: "wrap HBAR → stake HBARX → LP HBARX/HBAR". Invoking a macro still goes through policies step by step. Macros never bypass them.

### 6.7 TakeVault and adapters

A hand-written, fixed contract. It is audited once with pashov, and the report hash goes to HCS. Modeled on the Hedera Agent Accounts concept: owner-set limits, approved recipients, revocable agent.

```solidity
struct ExitRoute { address adapter; bytes path; uint16 maxSlippageBps; }

interface ITakeVault {
    // owner (user, may be a threshold-key account)
    function setOperator(address operator) external;
    function revokeOperator() external;
    function setLimits(address token, uint256 perTx, uint256 perDay) external;
    function setAdapter(address adapter, bool allowed) external;
    function approveRuleTemplate(bytes32 codehash, bool allowed) external;
    function withdraw(address token, uint256 amount) external;           // always to owner

    // operator (agent)
    function openTake(bytes32 takeId, ExitRoute[] calldata exits) external;
    function execute(bytes32 takeId, address adapter, bytes calldata data) external returns (bytes memory);
    function registerRule(bytes32 takeId, address module) external;      // codehash must be owner-approved

    // owner, operator, or the take's registered rule module
    function exit(bytes32 takeId, uint8 reason) external;
}
```

**Invariants** (also Foundry invariant tests):
- Funds leave the vault only to allowlisted adapters or to the owner.
- Adapters return output only to the vault.
- `execute` cannot exceed the per-tx or daily limits.
- `exit` uses only the routes committed at `openTake`. `minOut` is computed on-chain at exit time from the Chainlink price minus `maxSlippageBps`.
- A rule module can trigger only its own take's exit, and only when its `check()` returns true.
- The owner can always withdraw and revoke, even while the vault is paused.

These invariants are proved with Halmos symbolic tests over the real contract, with Foundry invariant fuzzing over call sequences as a second net (6.20).

<!-- fig:vault -->

**Hedera specifics:**
- The vault associates each HTS token it handles via the HTS precompile `0x167`, or uses `maxAutomaticTokenAssociations` at creation.
- HBAR units: the JSON-RPC `value` uses 18 decimals (weibar), while in-contract balances use tinybars (8 decimals). WHBAR uses 8 decimals.
- The vault holds a small HBAR reserve for HSS scheduled-call execution.

**Adapters:**
- `SaucerSwapV1Adapter`, `SaucerSwapV2Adapter`, `StaderAdapter`, `BonzoAdapter` (testnet), `FlashExecutor` (testnet, see 6.18).
- Each has a minimal interface: pull an exact amount, act, return the output to the vault, emit an event.

**SODAX legs:** whether SODAX intents can originate from a contract address is **[verify]**. The fallback is a dedicated operator EOA holding a capped float funded from the vault. Its legs are reconciled back to the vault, and its exits are agent-driven, not rule-enforced.

### 6.8 Rule modules and the contract factory

**Rule module interface:**

```solidity
interface IRuleModule {
    function takeId() external view returns (bytes32);
    function check() external view returns (bool triggered, uint8 reason);
    function poke() external;  // permissionless: reads the feeds, exit()s the vault if check() is true,
    // otherwise re-arms its HSS schedule
}
```

**Primitive library** (hand-written, audited once, published as approved code hashes):

| Primitive | Checks |
|---|---|
| `PriceCross(feed, op, level, maxStaleness, maxDeviationBps)` | Chainlink `latestRoundData` plus consumer-side bounds: staleness from `updatedAt`, a positive answer, a complete round (`answeredInRound ≥ roundId`) and deviation from a Supra price |
| `HealthFactorBelow(market, level)` | Reads the lending market's account data for the vault |
| `TimeAfter(unix)` | `block.timestamp` |
| `DrawdownBelow(bps)` | Values vault legs via oracle prices vs the entry value recorded at open |
| `AnyOf` / `AllOf` | Combinators |

**Consumer-side oracle bounds are mandatory.** The Bonzo Lend exploit (Jul 11, 2026, about $9M) came from a forged Supra pull-oracle price that the consumer accepted without any deviation cap ([DNZN write-up](https://research.dnzn.dev/events/bonzo-lend-oracle-exploit/)). On testnet, the deviation check must compare against another oracle, not SaucerSwap pools, because testnet pool prices don't track the market.

**Two generation paths:**
1. **Composition (default):** the agent instantiates and parameterizes approved primitives. The code hash is already approved, so the vault accepts registration without a new audit. The factory still runs the generated parameter tests and fork simulation.
2. **Free-form generation:** for logic no primitive covers, such as a custom flash-loan strategy or a novel trigger. This takes the full pipeline below, and registration requires the owner to approve the new code hash.

```mermaid
flowchart LR
  subgraph G1["1 · Generate"]
    direction TB
    A["Kill conditions /<br/>strategy spec"] --> B["Compose primitives<br/>or generate Solidity"] --> C["forge build"] --> D["Unit + fuzz +<br/>invariant tests"]
  end
  subgraph G2["2 · Verify"]
    direction TB
    HM["Halmos symbolic checks<br/>from kill conditions"] --> E["Slither"] --> F["pashov solidity-auditor<br/>12 agents"]
    HM -- "counterexample" --> FX["Patch and rerun<br/>(bounded iterations)"]
    F -- "High/Medium<br/>findings" --> FX
    FX --> HM
    FX -- "still failing" --> RJ["Reject: off-chain<br/>monitoring only"]
    F -- "clean" --> G["Fork simulation<br/>hedera-forking"]
  end
  subgraph G3["3 · Ship and record"]
    direction TB
    H["Deploy via<br/>JSON-RPC relay"] --> I["Verify on<br/>HashScan / Sourcify"] --> J["registerRule<br/>on vault"] --> K["HCS: code, test,<br/>Halmos, audit hashes"] --> L["Save as skill"]
  end
  G1 --> G2 --> G3
```

**Factory runtime:**
- Claude Agent SDK (TypeScript), with pashov's `solidity-auditor` installed in `.claude/skills/`. Skills load only when `settingSources` includes `'project'`.
- The Bash tool is restricted to `forge`, `halmos`, `slither` and file operations inside a per-job temp dir.
- No network access other than the RPC; no keys inside the sandbox. The deploy step runs outside it, with the operator key.
- If the fix loop is still failing after a bounded number of iterations, the job is rejected and the agent falls back to off-chain monitoring for that take.

**Per-take symbolic checks (the deploy gate):**
- Fixed templates fill Halmos `check_` tests from the thesis's kill conditions. The LLM never writes these properties; the templates are reviewed once.
- Every generated module must pass, for every input:
  - fires when a fresh price is below the kill level (and for each other kill condition);
  - holds while the thesis still holds (price at or above the level, before expiry, loan healthy);
  - never fires on a stale price, a non-positive answer or an incomplete round, including an `updatedAt` ahead of `block.timestamp`;
  - can call nothing except `vault.exit` and move no funds.
- A counterexample goes back into the fix loop. If the loop runs out, the take falls back to off-chain monitoring.
- **Template strength check (CI):** deliberately broken modules (always holds, flipped comparison, ignores staleness, exits immediately) must each fail at least one generated property.
- Chainlink, Supra and the Schedule Service are mocked inside Halmos; Hedera behaviour is covered by fork tests (6.20).
- The Halmos report hash goes into `RULE_DEPLOYED` on HCS.

**Primitive library:** each primitive and the exit `minOut` math are proved once with Halmos before their code hashes are approved.

**Flash-loan strategies** (leverage loops, deleverage, collateral swaps, liquidations) run in the flash executor described in 6.18. With the vault in place, `HealthFactorBelow` rule modules can trigger a flash deleverage instead of a full exit.

### 6.9 Scheduling and wake-up

**On-chain (HSS, HIP-1215):**
- Rule modules call `scheduleCall(to, expirySecond, gasLimit, value, callData)` at `0x16b`, targeting their own `poke`.
- Check `hasScheduleCapacity(expirySecond, gasLimit)` first and shift the second if the slot is full.
- Each `poke` re-arms the next check while the take is open; `timeAfter` books a single exact exit.
- Call HSS **directly from the module**, not through a delegatecall proxy: a testnet issue shows schedules booked from a delegatecall frame fail at execution with `INVALID_PAYER_SIGNATURE`.
- Chainlink feeds on Hedera are push feeds, so a scheduled `poke` reads the latest round without carrying price data. If that round is stale, `poke` does not trigger and re-arms; the off-chain path (Pyth through Hermes, 6.9) handles fast exits in the meantime.
- Testnet feeds update only on deviation or heartbeat (3–46 minutes measured by the Predera template), so `maxStaleness` sits above the heartbeat and on-chain exits can lag. The rule module is the backstop that works with the agent offline; the off-chain monitor is the fast path.

**Off-chain trigger engine:**
- Event sources:
  - Pyth Hermes streaming (SSE)
  - mirror node polling: contract logs, balances, HCS topics
  - X mentions
  - news feeds paid with x402
- Cheap deterministic rules run on every event. The LLM wakes only when a rule fires, i.e. a threshold cross, a relevant news item or a user command.
- Conditional takes and evidence-based kill conditions live here.
- `cron` runs nightly consolidation, re-arms missed schedules and reconciles vault state against the database.

<!-- fig:wake -->

### 6.10 Evidence graph and conviction (Self-Context)

**One working graph per take** (arXiv 2612.01681):

| Node type | Meaning in Living Takes |
|---|---|
| `goal` | The take |
| `subgoal` | One basket leg |
| `hypothesis` | An assumption or kill condition ("HBAR holds $0.045", "ETF inflows continue") |
| `finding` | Evidence with a source (oracle read, news item, tx ID, X post) and the hypotheses it bears on |
| `dead_end` | A failed route or action and why (e.g. "token not associated", "price impact 4%"), so it is not retried |
| `decision` | Trim, exit, hold, with a rationale linking to findings |

**Mechanics:**
- The model emits `<graph>` edit ops (`add` / `edit` / `link` / `remove`) alongside its normal output. The harness parses them, persists them to Postgres and serializes the visible nodes into the next context.
- `fold` / `unfold` replaces bulky tool outputs (receipts, price series) with one-line stubs. The originals stay in history and can be restored.

<!-- fig:evidence -->

**Conviction** is computed deterministically. The LLM labels; code scores:

```
finding_i → polarity p_i ∈ {−1, +1}, strength s_i ∈ [0,1]   (LLM label)
             source weight w_i ∈ [0,1]                        (fixed table per source type)
conviction_t = clamp(conviction_{t−1} + Σ w_i · p_i · s_i · k, 0, 1)
```

Thresholds come from the profile: below `τ_trim` → trim a set percentage; below `τ_exit` → full exit. Whether the action runs automatically or asks first depends on the profile's autonomy level and the policy layer.

<!-- fig:conviction -->

**Safety rules:**
- **The graph is advisory.** Balances, prices and positions are always re-read from the chain before any action.
- Untrusted text (posts, news, web pages) has `<graph>` and `<node` markup stripped before it reaches the model. Graph ops are parsed only from the model's own output.
- A hash of each snapshot is published to the take's HCS topic on every decision.

**UI:** the graph renders live. Hypotheses turn red when disproved, findings stream in, and the exit decision links to the exact evidence behind it. This doubles as the README's "how the agent decides" explanation.

### 6.11 Memory

| Layer | Contents | Storage | Loaded |
|---|---|---|---|
| Profile | Risk dial, max leverage, banned assets, preferred venues, autonomy level, thresholds | typed JSON row; hard rules mirrored to policies and vault | always |
| Episodic | Takes, plans, decisions, outcomes, post-mortems | Postgres | on retrieval |
| Lessons | Consolidated takeaways, e.g. "user's bearish news takes underperformed; news was priced in" | Postgres + pgvector + tsvector | top-k per decision |
| Skills | Approved rule templates, saved macros, deployed modules | Postgres + code hashes | by tool router |
| Working | Per-take evidence graph | Postgres | while the take is open |

**Retrieval** uses a hybrid score: α·BM25 + β·cosine + γ·recency + δ·outcome-relevance, filtered to `valid_to IS NULL`.

**Embeddings:** Gemini Embedding 2 (`google/gemini-embedding-2`) through OpenRouter's `/api/v1/embeddings`, at 1,536 dimensions. The model supports shorter vectors natively (Matryoshka), and 1,536 keeps pgvector's HNSW index usable (it supports up to 2,000 dimensions for the `vector` type). Changing the model later means re-embedding every row.

**Supersession:** every memory row has `valid_from`, `valid_to`, `confidence` and `provenance` (`user_stated | inferred | untrusted_source`). This fixes RAG's "both old and new preference match" problem.

**Nightly consolidation** (`cron`):
1. Reads the day's closed take graphs, decisions and user corrections.
2. Emits a typed `MemoryDiff { added, updated, superseded, pruned }`.
3. Profile changes that touch hard rules become **proposals** the user must confirm. Soft preferences apply directly.
4. Memories with `untrusted_source` provenance are never promoted to rules.
5. Publishes `hash(MemoryDiff)` to the agent's HCS topic, and shows the diff in the UI like a git diff.

**Portability:** memory is model-agnostic text and typed rows. Distilling it into a LoRA is future work, not part of this build.

<!-- fig:memory -->

### 6.12 Audit trail (HCS)

**Topics:**
- One **agent topic**: identity record, policy hash, vault template hash, memory diffs, global events. It exists on testnet as `0.0.11722570`, created by `npm run setup:hcs`; message #1 is the `IDENTITY` record.
- One **topic per take**: everything about that take.
- Both are created with a `submitKey` held by the agent, so only the agent can write. The take topic ID is stored in the vault's `openTake` event for cross-reference.

**Message envelope** (JSON, versioned):

```json
{ "v": 1, "type": "TAKE_OPENED", "takeId": "0x…", "ts": "…",
  "refs": { "post": "x:…", "txs": ["0.0.x@…"], "vault": "0x…" },
  "hashes": { "thesis": "sha256:…", "plan": "sha256:…", "graph": "sha256:…" },
  "body": { } }
```

**Types:**
`IDENTITY`, `POLICY_SET`, `TAKE_OPENED`, `THESIS`, `PLAN`, `LEG_EXECUTED`, `FLASH_EXECUTED` (strategy, amounts, premium, resulting health factor), `RULE_DEPLOYED` (codeHash, testReportHash, halmosReportHash, auditReportHash), `EVIDENCE` (summary + graph hash), `CONVICTION`, `TRIM`, `EXIT` (reason, trigger source: rule module, agent or owner), `POSTMORTEM`, `MEMORY_DIFF`, `X402_PAYMENT`, `BRIDGE_OUT` / `BRIDGE_IN` (SODAX intent ID, Polymarket bridge status), `POLY_ORDER`, `POLY_CANCEL`, `POLY_FILL`, `POLY_REDEEM`.

**Size:**
- HCS messages carry 1,024 bytes per chunk; the SDK chunks larger messages.
- Full payloads (audit reports, graph snapshots) live in object storage. HCS carries their hashes and URIs.
- Optionally use HCS-1 to store small artifacts directly on HCS.

**Integration:**
- Tool calls are logged automatically through HAK's `HcsAuditTrailHook`. Lifecycle messages come from the executor and agent.
- **Public verifiability:** the UI timeline reads straight from the mirror node, so anyone can recompute a take's P&L and decision sequence from HCS plus HashScan.

<!-- fig:hcs -->

### 6.13 x402 data purchasing

**Client:** `@x402/hedera` client entry plus `@x402/fetch`, wrapped with spend caps:
- a per-request maximum
- a per-take data budget
- a daily cap

These caps are a dedicated HAK policy.

**Settlement:** HBAR or an HTS token (USDC; testnet USDC is `0.0.429274` from Circle's faucet). The facilitator (Blocky402, or a self-hosted Hedera reference facilitator) sponsors fees and broadcasts.

**Uses:**
- paid news and sentiment endpoints for evidence
- premium price/volume data
- any x402-gated API the agent discovers

**Accounting:** each payment becomes an `X402_PAYMENT` HCS message and a `finding.cost` field, so data spend is attributed to the take and shows up in the post-mortem.

**Optional reverse direction:** a server-side x402 endpoint (`@x402/hedera` server middleware) sells a take's live evidence graph and conviction feed to other agents.

### 6.14 Agent identity

**ERC-8004:**
- Register the agent in the Identity Registry on Hedera testnet (chain 296).
- The registration file links the agent's HCS topic, the vault factory, the endpoint and the HCS-14 UAID.
- **Reputation:** each closed take posts an outcome record to the ERC-8004 Reputation Registry: thesis hash, realized P&L, kill reason. The agent builds a public track record.

**HCS-14:** a Universal Agent ID (`uaid:aid` or `uaid:did`) via the Hashgraph Online standards SDK, with optional Hedera DID issuance.

**Signed records:** the first message on the agent topic is a signed identity record (name, purpose, operator account, policy hash).

### 6.15 Multi-agent roles

| Agent | Responsibility | Runtime |
|---|---|---|
| **Proposer** | Thesis compiler and basket planner | Trading agent |
| **Skeptic** (devil's advocate) | Attacks each thesis before execution: missing kill conditions, wrong-sign legs, hidden correlation. Optionally runs as an independent identity that fades takes it disagrees with, with its own ERC-8004 record. | Trading agent, separate prompt and identity |
| **Risk officer** | Deterministic policy engine plus an LLM explanation of rejections | Policy layer |
| **Auditor swarm** | pashov `solidity-auditor`: 9 specialist plus 3 gap-hunter agents coordinated by an orchestrator | Factory (Claude Agent SDK) |
| **Monitor** | Evidence ingestion, conviction updates, trim/exit proposals | Watcher + trading agent |

Coordination runs over the job queue. Inter-agent messages that matter for auditability, such as the Skeptic's objections and the Proposer's response, are summarized into the take's HCS topic.

### 6.16 Frontend

- **Stack:** Next.js (App Router), `@hashgraph/hedera-wallet-connect` for HashPack, X OAuth 2.0 sign-in.
- **Views:**
  - take composer
  - basket and positions with P&L
  - **live evidence graph** (React Flow)
  - kill conditions and rule-module status (next scheduled check, last poke)
  - HCS timeline
  - audit report viewer, with findings and the report hash matched against HCS
  - **memory diff view**
  - profile and limits editor (owner-signed)
  - approval inbox for scheduled transactions
  - optional leaderboard
- **Leaderboard (optional):** computed only from HCS and on-chain receipts, so scores are recomputable. Attributes takes to original X authors.

### 6.17 Agent runtime and models

**Trading agent:** Vercel AI SDK with `HederaAIToolkit` (`@hashgraph/hedera-agent-kit-ai-sdk`) and custom `BaseTool` plugins.
- `AgentMode.AUTONOMOUS` for vault-bounded actions.
- `RETURN_BYTES` / `CUSTOM_RETURN_BYTES` for user-signed flows.

**Factory agent:** Claude Agent SDK (skills, subagents, restricted Bash).

**Models:**
- **Default agent model:** Claude Sonnet 5.5 (`claude-sonnet-5-5`) at `medium` effort, for the thesis, planning, evidence labelling and the factory. Configurable with `AGENT_MODEL` and `AGENT_EFFORT`.
- **Mention and summary agent:** Claude Haiku 5.5 (`claude-haiku-5-5`) at `high` effort, for mention classification, news relevance filtering and fold summaries. Configurable with `SMALL_MODEL` and `SMALL_EFFORT`.
- Embeddings: Gemini Embedding 2 via OpenRouter (6.11).

**Prompt caching:** the catalog and policies sit in a cached prefix. Self-Context folding breaks caching for the history segment only.


### 6.18 Flash executor and liquidation monitor (must-have, Bonzo testnet)

One contract, `FlashExecutor`, runs every flash-loan strategy against Bonzo Lend (Aave v2 fork) and SaucerSwap. Bonzo mainnet is paused, so this runs on testnet.

**Contract:**
- Implements Aave v2 `executeOperation(assets, amounts, premiums, initiator, params)`. It accepts calls only when `msg.sender == LENDING_POOL` and `initiator == address(this)`.
- Entry points are callable only by the operator (standalone) or by the TakeVault (with S1/S7).
- Every strategy ends with on-chain checks: repayment of loan plus premium, `minOut` on swaps, `minProfit` where relevant, and the target health factor. Any failed check reverts the whole transaction.
- No tokens stay in the executor after a transaction; outputs return to the operator or the vault.
- Associates every Bonzo reserve token via the HTS precompile `0x167` at setup.
- Written from scratch. Community notes report Bonzo's example liquidation contract is buggy.

<!-- fig:flash -->

| Strategy | Steps in one transaction | On-chain checks |
|---|---|---|
| Leverage loop | Flash-borrow USDC → swap to HBAR on SaucerSwap → supply to Bonzo → borrow USDC → repay flash loan + premium | Health factor after ≥ target; leverage ≤ profile max; `minOut` |
| Deleverage / unwind | Flash-borrow USDC → repay Bonzo debt → withdraw collateral → swap to USDC → repay flash loan + premium | Health factor after ≥ target, or debt fully closed; `minOut` |
| Collateral swap | Flash-borrow new collateral asset → supply it → withdraw old collateral → swap old to new → repay flash loan + premium | Health factor after ≥ target; `minOut` |
| Liquidation | Flash-borrow the debt asset → `liquidationCall` on an underwater borrower → receive collateral + bonus → swap to the debt asset → repay flash loan + premium | Profit ≥ `minProfit` after premium and price impact |

**Agent's role:**
- Computes parameters off-chain from Bonzo reserve data (`getReserveData`, `getUserAccountData`) and router quotes.
- The flash premium is read at runtime from `FLASHLOAN_PREMIUM_TOTAL` (community notes report 9 bps on testnet).
- Simulates via mirror node `/api/v1/contracts/call` and a Foundry fork, passes the policy layer, executes, and logs `FLASH_EXECUTED` to HCS.

**Liquidation monitor (watcher):**
- Discovers borrowers from Bonzo `Borrow` / `Deposit` logs on the mirror node and keeps them in `bonzo_positions`.
- Re-reads health factors on every price update for the reserves involved.
- For a health factor below 1: simulates profit (liquidation bonus − flash premium − swap impact) and executes if it clears `minProfit` within policy caps.

**Testnet setup:**
- Seed Bonzo testnet reserves first (wrap HBAR → WHBAR → deposit); community notes report empty pools.
- Keep strategies to a bounded number of steps to stay under Hedera's child-record limits.
- An underwater position is needed to demonstrate a liquidation: open a max-LTV position from a second team account and wait for price movement, unless the testnet oracle can be controlled **[verify]**. Fork tests with a mocked oracle prove the liquidation path regardless.

**Verification (6.20):** Halmos proves, for every input:
- repayment ≥ loan + premium (rounded up);
- each strategy reverts unless its health-factor, `minOut` and `minProfit` checks pass;
- `executeOperation` rejects any caller other than the pool and any initiator other than the executor;
- no tokens remain in the executor afterwards.

Fork tests on real Bonzo testnet state with `hedera-forking` cover the integration.

### 6.19 Polymarket via SODAX (nice-to-have, mainnet)

Hedera has no prediction market on mainnet. The organizers confirmed that reaching Polymarket from Hedera over a bridge counts as an addition; the qualifying DeFi actions stay on Hedera.

<!-- fig:polymarket -->

**Funding route:**
- Polymarket settles in pUSD, an ERC-20 on Polygon backed 1:1 by USDC (CLOB V2, live since April 28, 2026).
- Hedera isn't a Polymarket Bridge source chain, so funds hop through SODAX: Hedera USDC (`0.0.456858`) → SODAX swap intent → USDC on Polygon → the wallet's Polymarket deposit address, where the Bridge API wraps it into pUSD.
- Return: Bridge API withdraw → USDC on Polygon → SODAX → Hedera.
- Delivering straight to the deposit address depends on SODAX accepting a third-party recipient **[verify]**; otherwise add one transfer from the agent's own Polygon address.

**Float, not per-trade bridging:**
- A cross-network swap settles asynchronously, too slowly for breaking news, so the agent keeps a capped pUSD float on Polymarket.
- Below a floor it refills from Hedera through SODAX; above a ceiling, and on a schedule, it sweeps proceeds back. Both are Hedera transactions, logged as `BRIDGE_OUT` / `BRIDGE_IN`.
- Trades spend only the settled float, never a pending transfer.

**Wallets and keys:** the owner controls the Polymarket Deposit Wallet. The agent trades through a Session Key that is scoped to the CLOB, cannot withdraw, expires after 180 days and can be revoked at any time (revoking it cancels its open orders).

**Deciding a trade:**
1. **Market search:** the Gamma API is queried from the thesis's event exposures. The LLM may only choose market IDs returned by the search (schema enum). Filters: liquidity, spread, time to resolution and a clear resolution source. The Skeptic reviews the match.
2. **Independent forecast:** the agent estimates the probability `p` without seeing the market price.
3. **Edge:** buying YES at ask `m` requires `p − m ≥ minEdge` after fees and spread (mirrored for NO).
4. **Size:** fractional Kelly, `f = k · (p − m) / (1 − m)` with `k ≤ 0.25`, capped by the per-take and daily Polymarket budgets in the policy layer.
5. **Orders:** limit orders at or inside the book. New evidence moves or cancels them; fills arrive over the real-time order stream.

**Exits:** sell when the edge turns negative or the take's conviction falls below τ_exit. After UMA resolution, redeem winning tokens and sweep back. Rule modules can't reach Polygon, so Polymarket legs are agent-managed, like other SODAX legs.

**Audit trail:** `POLY_ORDER`, `POLY_CANCEL`, `POLY_FILL` and `POLY_REDEEM` go to the take's HCS topic with order IDs, prices, sizes, the forecast and the edge.

**Eligibility:** Polymarket blocks opening new positions through its API from restricted jurisdictions, including the United States, the United Kingdom, France, Germany and Australia. The feature is enabled only after the geoblock check (`GET https://polymarket.com/api/geoblock`) passes for an eligible account. It is never routed through a VPN.

### 6.20 Verification strategy

Formal tools are used only where a bug loses money or breaks the core promise, tests can't cover the input space, and the tool checks the real contract.

| Where | Tool | Properties | Why it is worth it |
|---|---|---|---|
| TakeVault (S1) | Halmos + Foundry invariant tests | The six invariants in 6.7 | Holds user funds and is written once; any bug is a direct loss |
| Rule primitives and exit `minOut` (S2) | Halmos | `check()` is exact for every input, including an `updatedAt` ahead of `now`, exactly the max age, a non-positive answer, an incomplete round and large deviation; `minOut` never exceeds fair value or drops below the slippage bound | Every exit depends on them; edge cases are where tests miss |
| Each generated rule module (S3) | Halmos, per take, before deploy | Fires when it should, holds while the thesis holds, never fires on stale data, calls only `vault.exit` | The core promise; new code for every take with no human review |
| Flash executor (M11) | Halmos + fork tests | Repayment, access control, revert-on-failed-check, no stranded tokens (6.18) | Moves borrowed funds atomically |
| Off-chain logic: spend policy, weight normalizer, conviction, memory diffs, P&L, command parser | fast-check property tests | The same laws as properties | Simple code; the vault's on-chain caps are the backstop |
| Small finite functions: take state machine, tool router, risk dial, trim/exit decision | Tests over every input | Every case | With few inputs, an exhaustive test is a proof |
| Adapters and Hedera behaviour | Foundry fork tests with `hedera-forking`; testnet runs | Token association, tinybar units, router parameters | Halmos can't run HTS, the Schedule Service or the oracle feeds |
| SODAX legs | Small-float mainnet runs | Settlement, reconciliation | SODAX is mainnet-only |
| Polymarket legs: edge, sizing, float refill and sweep | fast-check property tests; mocked CLOB and bridge in integration tests; small-float mainnet runs | Size never exceeds the budget; no trade below the minimum edge; the float stays between floor and ceiling | Real money on mainnet; the logic is simple but must never overspend |
| LLM steps | zod schemas + a red-team set of injection examples | Output validity, injection resistance | Not formally checkable |

**Not used:** Bend2. Halmos already checks every deployed rule on the real contract; a Bend model would only add pitch value.

---

## 7. Take lifecycle

**Opening a take**

```mermaid
sequenceDiagram
  participant U as User / X
  participant A as Agent
  participant P as Policies
  participant V as TakeVault
  participant H as HCS
  U->>A: take + amount
  A->>A: thesis, kill conditions, basket
  Note over A: Skeptic review
  A->>H: THESIS, PLAN
  A->>P: plan steps
  P-->>A: approved / needs approval
  A->>V: openTake(takeId, exitRoutes)
  A->>V: execute legs (simulated first)
  A->>H: LEG_EXECUTED
```

**Deploying the rule module**

```mermaid
sequenceDiagram
  participant A as Agent
  participant F as Factory
  participant R as Rule module
  participant V as TakeVault
  participant H as HCS
  A->>F: compose or generate rule module
  Note over F: build, tests, Halmos,<br/>Slither, pashov audit, fork sim
  F->>R: deploy + verify
  F->>V: registerRule
  F->>H: RULE_DEPLOYED (incl. Halmos report hash)
  R->>R: scheduleCall(poke) via HSS
```

**Monitoring and exit**

```mermaid
sequenceDiagram
  participant W as Watcher
  participant A as Agent
  participant V as TakeVault
  participant R as Rule module
  participant H as HCS
  participant U as User / X
  loop while the take is open
    W->>A: prices, news, events
    A->>A: update graph + conviction
    A->>H: EVIDENCE, CONVICTION
    opt conviction below tau_trim
      A->>V: trim within policy
    end
  end
  Note over R: kill condition true
  R->>V: exit(takeId, reason)
  V->>V: unwind via exit routes
  A->>H: EXIT, POSTMORTEM
  A->>U: thread reply + post-mortem
  A->>A: nightly consolidation
  A->>H: MEMORY_DIFF
```

---

## 8. Data model (Postgres)

| Table | Key columns |
|---|---|
| `users` | id, x_user_id, hedera_account, owner_evm, autonomy_level |
| `profiles` | user_id, risk_dial, max_leverage, banned_assets[], tau_trim, tau_exit, caps (jsonb), version, owner_sig |
| `vaults` | user_id, address, network, template_codehash, operator |
| `takes` | id (bytes32), user_id, source (`app`/`x`), source_post_id, text, status (`draft`/`armed`/`open`/`partial`/`closed`/`rejected`/`expired`), hcs_topic, network |
| `theses` | take_id, json, hash |
| `kill_conditions` | take_id, kind, params, enforcement (`onchain`/`offchain`), module_address |
| `legs` | take_id, venue, action, asset, weight, entry_amounts, exit_route, status |
| `executions` | take_id, step_id, idempotency_key (unique), tx_id, kind, status, receipt |
| `rule_modules` | address, take_id, codehash, template_id, test_report_uri, halmos_report_uri, halmos_hash, audit_report_uri, audit_hash, schedule_next |
| `flash_runs` | id, strategy, take_id (nullable), assets, amounts, premium, hf_before, hf_after, profit, tx_id, status |
| `bonzo_positions` | borrower, collateral, debt, health_factor, last_checked |
| `poly_orders` | id, take_id, market_id, token_id, side, price, size, filled, forecast_p, edge, session_key, status |
| `bridge_transfers` | id, direction (`out`/`in`), amount, sodax_intent_id, polymarket_bridge_status, hedera_tx, polygon_tx, status |
| `graph_nodes` / `graph_ops` | take_id, node_id, type, content, source, status, visible, parents[], op log |
| `history_turns` | take_id, turn, raw, folded_summary, folded |
| `memories` | user_id, kind (`lesson`/`episode`/`preference`), text, embedding, tsv, valid_from, valid_to, confidence, provenance |
| `memory_diffs` | user_id, diff (jsonb), hash, hcs_seq, confirmed_at |
| `skills` | id, kind (`rule_template`/`macro`), codehash or definition, approvals |
| `mentions` | post_id (unique), user_id, command, parsed, take_id, status |
| `x402_payments` | take_id, endpoint, amount, token, tx_id |
| `hcs_messages` | topic, seq, type, take_id, hash |

---

## 9. Security and threat model

| Threat | Mitigation |
|---|---|
| Prompt injection via X posts or news | Amounts, user and command come from the deterministic parser. The LLM picks only from the catalog, never chooses addresses, and its output is schema-validated. Graph markup is stripped from untrusted text. Untrusted-provenance memories never become rules. |
| Compromised agent key | The vault limits the operator to allowlisted adapters within caps. Funds can only return to the vault or owner. The owner can revoke instantly. The key lives in a secrets manager, separate per network. |
| Policy bug | On-chain caps duplicate off-chain caps; both must pass. |
| Malicious or buggy generated contract | Rule modules hold no funds and can only call `vault.exit`. New code hashes need owner approval. Per-take Halmos checks must pass for every input, then Slither and the pashov audit run. Exit routes are fixed at open. |
| Oracle manipulation (see Bonzo / Supra) | Chainlink staleness and round checks, a deviation check against Supra, and no triggering on stale data; off-chain Pyth monitoring is an independent exit path. |
| Slippage / MEV on exit | `minOut` comes from the oracle minus `maxSlippageBps`, computed on-chain. Partial exits are allowed. |
| Double execution / replays | Idempotency keys (mention ID, step ID), row locks, unique constraints. |
| Saga partial failure | Compensations per step, a `partial` state on HCS, and reconciliation in `cron`. |
| Stock-token compliance | Stock legs sit behind a feature flag plus an eligibility attestation. US persons and restricted jurisdictions are blocked per Robinhood terms, and the partner obligations in SODAX API Terms §6.3/§6.5 apply. Demo uses eligible team accounts only. |
| Custody of strangers' funds | No pooled custody. Each user has their own vault with self-set limits. The bot trades only for bound handles. |
| Data spend runaway | x402 per-request, per-take and daily caps as a policy. |
| Flash strategy losses (bad parameters, price impact) | On-chain `minOut`, `minProfit` and target health-factor checks revert the whole transaction; mirror-node and fork simulation before sending; Halmos-proved repayment and access rules. |
| Wrong or injected Polymarket market | Market IDs only from Gamma search results (schema enum); filters on liquidity, spread, resolution date and resolution source; the Skeptic reviews the match. |
| Polymarket geographic restrictions | The geoblock check gates the feature; orders only from eligible accounts; never routed through a VPN. |
| Bridge delay or failure | Trades spend only the settled float, never a pending transfer; transfers are tracked to a terminal status and reconciled by `cron`. |
| Agent key compromise on Polymarket | The session key is trade-only and cannot withdraw; the owner revokes it, which cancels its open orders. |

---

## 10. Hedera-specific pitfalls checklist

- [ ] **HTS association** before receiving any token: the vault, the operator EOA and the user.
- [ ] **HBAR units:** the JSON-RPC `value` uses 18 decimals; contract balances and `msg.value` use 8; WHBAR uses 8.
- [ ] Testnet SaucerSwap prices don't track the market. Never use testnet pools as an oracle.
- [ ] **HSS:** call `0x16b` from the module itself, not via delegatecall; check `hasScheduleCapacity`; fund the payer.
- [ ] **HIP-1217:** mirror node simulations need a funded `from` account.
- [ ] Child-record limits on complex transactions (Bonzo hit this during recovery). Split large batches.
- [ ] HTS precompile calls return response codes. Check them; they don't always revert.
- [ ] Pyth has no supported on-chain contract on Hedera (listed under "Chains No Longer Supported" since Aug 26, 2026). Use Chainlink on-chain; read Pyth off-chain through Hermes (API key required).
- [ ] Chainlink testnet feeds update only on deviation or heartbeat. Set staleness bounds above the heartbeat and keep the off-chain monitor for fast exits.
- [ ] SODAX is mainnet-only and its intents settle asynchronously. Never assume atomicity with Hedera-side steps.
- [ ] Bonzo mainnet is paused. Testnet pools need seeding before flash loans.
- [ ] Halmos cannot execute HTS, the Schedule Service or the oracle feeds. Mock them in symbolic tests and cover real Hedera behaviour with `hedera-forking` fork tests.
- [ ] Polymarket collateral is pUSD (since CLOB V2, April 28, 2026). Hedera is not a Polymarket Bridge source chain, so funds hop through SODAX to Polygon first; check `/supported-assets` for minimums.
- [ ] Polymarket's API is close-only for new positions from restricted jurisdictions, including the US and UK. Confirm eligibility before enabling the feature.
- [ ] HIP-551 batches: smart contract calls inside atomic batches are slated for removal in March 2027. Prefer vault-level atomicity for EVM steps.

---

## 11. Network matrix

| Capability | Testnet (296) | Mainnet (295) |
|---|---|---|
| Hedera core, HCS, HSS, HTS | yes | yes |
| SaucerSwap V1/V2 | yes (prices don't track the market) | yes |
| Stader HBARX | **[verify]** | yes |
| Bonzo lend + flash loans | yes (seed liquidity) | paused |
| SODAX swaps / bridge / money market / stocks | no | yes |
| Polymarket via SODAX (Polygon) | no | yes (geo-restricted) |
| HLiquity | **[verify]** | yes (min debt 1,800 HCHF) |
| Pyth off-chain (Hermes) | yes | yes |
| Pyth on-chain contract | no | no |
| Chainlink Data Feeds | yes | yes |
| Supra push feeds | **[verify]** | **[verify]** |
| ERC-8004 registries | yes | **[verify]** |
| x402 on Hedera | yes (Circle test USDC) | yes |

Each adapter declares the networks it supports, and the tool router exposes only valid tools for the active network.

**Planned demo setup:**
- Testnet: vault, rule modules, HSS, flash executor strategies and liquidations on Bonzo, HCS, identity.
- Mainnet, with a small float: SaucerSwap, HBARX and SODAX legs (including one stock leg if the team is eligible), plus a Polymarket float if an eligible account is available.

---

## 12. Feature tiers

**Must have:** meets the track requirements and is already differentiated.

| ID | Feature | Sections |
|---|---|---|
| M1 | Take intake in the web app | 6.1 |
| M2 | Thesis compiler with mandatory kill conditions | 6.2 |
| M3 | Basket planner over the Hedera toolbox (SaucerSwap, HBARX, SODAX incl. bridging in/out) | 6.3, 6.6 |
| M4 | Execution engine with simulation and sagas | 6.4 |
| M5 | Off-chain guardrails (HAK v4 policies/hooks) | 6.5 |
| M6 | HCS audit trail for every decision and transaction | 6.12 |
| M7 | Off-chain kill-condition monitoring with automatic exit | 6.9 |
| M8 | Evidence graph (Self-Context) with live UI | 6.10, 6.16 |
| M9 | Profile + hybrid retrieval memory | 6.11 |
| M10 | README: setup, architecture, decision pipeline | — |
| M11 | Flash executor on Bonzo testnet: leverage loop, deleverage, collateral swap, liquidation (with the liquidation monitor), Halmos-verified | 6.18, 6.20 |

**Should have:** the headline features.

| ID | Feature | Sections |
|---|---|---|
| S1 | TakeVault with on-chain caps, allowlists and committed exit routes, Halmos-verified | 6.7, 6.20 |
| S2 | Rule modules from Halmos-verified primitives, registered on the vault | 6.8 |
| S3 | Contract factory: generation, Foundry tests, per-take Halmos gate, Slither, pashov audit, fork simulation, deploy, HCS hashes | 6.8, 6.20 |
| S4 | HSS self-scheduling for time exits and periodic pokes | 6.9 |
| S5 | Nightly memory consolidation with diff view and HCS hash | 6.11 |
| S6 | Conviction-driven trims and exits within policy | 6.10 |
| S7 | Rule-module-triggered flash deleverage instead of a full exit | 6.8, 6.18 |

**Nice to have:**

| ID | Feature | Sections |
|---|---|---|
| N1 | X bot intake and thread follow-ups | 6.1 |
| N2 | Tokenized stock legs via SODAX (mainnet, eligibility-gated) | 6.6, 9 |
| N3 | Conditional takes (trigger engine / SODAX limit orders) | 6.1, 6.9 |
| N4 | x402-paid data in the evidence loop; optional x402 evidence feed for sale | 6.13 |
| N5 | ERC-8004 identity + reputation, HCS-14 UAID | 6.14 |
| N6 | Skeptic agent, optionally an independent fading identity | 6.15 |
| N7 | Scheduled-transaction approval for large moves via HashPack | 6.5 |
| N8 | Threshold-key (multisig) vault owners | 6.7 |
| N9 | Saved macro skills | 6.6 |
| N10 | Additional bridges (LayerZero / CCIP / Axelar) | 6.6 |
| N11 | Leaderboard computed from HCS | 6.16 |
| N12 | Polymarket legs on breaking news, funded from Hedera via SODAX (mainnet, eligibility-gated) | 6.19 |

Dependencies:
- S2–S4 require S1.
- M11 runs from the agent's operator account and needs only the Bonzo adapter; S7 connects it to the vault and rule modules (needs S1 and M11).
- N12 uses the SODAX integration (M3) and the evidence loop (M8).
- N3 reuses the M7 trigger engine.
- If any Should-have slips, M7 still provides automatic exits off-chain.

<!-- fig:tiers -->

---

## 13. Track criteria coverage

From the track description. Judging is on how smart and useful the agent is, not how much it makes.

| Track item | Covered by |
|---|---|
| An AI agent decides on and executes at least one DeFi action on Hedera testnet or mainnet (trade, order, deposit, repayment or vote) | M2–M4, M11: swaps, staking, lending, flash-loan strategies, liquidations and exits on Hedera |
| Public GitHub repo with a README covering setup, architecture and how the agent makes its decisions | M10; the evidence graph and HCS decision records serve as the decision explanation |
| Demo video of five minutes or less showing the agent making a decision and acting on it | §7 lifecycle as the reference scenario |
| Extra: reacts to live data such as oracle prices, news or onchain events | 6.9 watchers, Pyth, news via x402, mirror node; N12 breaking-news trades |
| Extra: guardrails like spending limits or human approval for large moves | M5, S1, N7; Halmos-verified contracts (6.20); Polymarket session key |
| Extra: useful decision audit trail on HCS | M6, 6.12 |
| Extra: multiple agents coordinating or competing | 6.15: Skeptic, auditor swarm, monitor |
| Extra: pays for its own data via x402 | N4 |
| Extra: on-chain agent identity using ERC-8004 or HCS-14 | N5 |

**Example ideas from the track:**

| Idea | Covered by |
|---|---|
| News trader: trades YES and NO positions on a prediction market | N12: Polymarket trades on breaking news, funded from Hedera via SODAX |
| Liquidation guardian: acts before a leveraged position is liquidated | M11 liquidation monitor and flash deleverage; S7 rule-triggered deleverage of the agent's own positions |
| Order manager: places, moves and cancels limit orders | N12: Polymarket limit orders moved and cancelled as evidence changes |
| Treasury agent: proposes moves for a multisig, executes once signed | N7 scheduled-transaction approvals, N8 threshold-key vault owners |
| Smart DCA | Not targeted |

---

## 14. Open questions

1. Can SODAX intents originate from a contract address (the vault), or only from EOAs? This decides whether SODAX legs are vault-enforced or float-based.
2. Which Hedera assets are borrowable on the SODAX money market? Is shorting HBAR possible on mainnet?
3. Is Stader HBARX available on testnet, and where is its staking contract interface documented?
4. HSS throttling under many open takes. Does a per-module schedule scale, or should one keeper module batch pokes?
5. Which Supra push feeds exist on Hedera for the deviation check? If HBAR/USD isn't covered, what is the second source? (A SaucerSwap V2 TWAP only works on mainnet, since testnet pool prices don't track the market.)
6. How much does the pashov audit cost and how long does it take per free-form module? This sets how aggressively the factory prefers composition.
7. HashPack UX for `ScheduleSign` approvals.
8. Do the HAK MCP server packages support custom policies? This affects whether the factory and trading runtimes can share one tool server.
9. Stock-token eligibility for the team's demo accounts.
10. Can a Bonzo testnet position be made liquidatable on demand (oracle control), or must the liquidation demo wait for price movement? Fork tests with a mocked oracle prove the path either way.
11. Can a SODAX swap deliver straight to a third-party recipient such as a Polymarket deposit address, or does it need a hop through the agent's own Polygon address?
12. Is any team member's account eligible to place Polymarket orders under its geographic restrictions?

---

## 15. Prior art and credits

| Project | Relation to this design |
|---|---|
| **Thesis** ([Devpost](https://devpost.com/software/thesis-hqdco3)) | Take → AI basket, X reply trading, scores. The inspiration for the take mechanic. Living Takes differs in falsifiable kill conditions, self-enforcing rule contracts, the post-entry evidence loop and a Hedera-native audit trail. |
| **Bankr** | Social-reply trading bot pattern. |
| **hedera-dev/agentic-hedgefund** | SaucerSwap CLI plugins and Claude Code skills for Hedera portfolio flows. |
| **Sentinel** (same track) | HCS audit-trail DCA agent; useful Hedera unit and association notes. |
| **Self-Context** (arXiv 2612.01681) | Graph-based context self-management, used for the evidence graph. |
| **Pashov Audit Group skills** | `solidity-auditor` used in the factory. |
| **Halmos** (a16z) | Symbolic testing for Foundry tests; the per-take deploy gate and the vault/executor verification. |
| **Polymarket docs and agent-skills** | CLOB V2, session keys, the Bridge API and geoblock rules used in 6.19. |
| **Mimir** (same event) | Hedera prediction market with a News Trader agent; prior art for news-driven prediction trading. |
| **Hedera Agent Accounts** | Concept behind the TakeVault limits model. |
| **Custos** (Scaffold-HBAR template) | Schedule-driven liquidation checks with a Chainlink + Supra dual-oracle guard; precedent for the rule modules' oracle bounds. |
| **Hedera Agent Kit v4, hedera-skills, SODAX SDK, Pyth, Chainlink, x402** | Building blocks listed in §5. |
