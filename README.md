<p align="center">
  <img src="docs/assets/cover.png" alt="Hunch (on Hedera): trade what you believe" width="100%" />
</p>

<p align="center">
  <b>Type a market hunch. An AI agent trades it on Hedera, with exit rules enforced on-chain.</b>
</p>

<p align="center">
  <a href="https://hunch-on-hedera.vercel.app">Live app</a> ·
  <a href="docs/engineering.md">Engineering doc</a> ·
  <a href="contracts/README.md">Contracts</a> ·
  <a href="https://hashscan.io/mainnet/topic/0.0.10979613">Agent audit log on HashScan</a>
</p>

---

Everyone has market opinions. "Quantum computing stocks will have a strong Q1." "Gold hits a new high." Turning one into a trade is the hard part: which assets, which venues, how much, and above all, when to get out.

With Hunch you write the opinion in plain words and pick an amount. An agent turns it into a basket of positions on Hedera and, before anything is bought, writes down exactly what would prove you wrong. Those exit rules live in a smart contract built for your hunch, and that contract checks itself on a schedule through Hedera's Schedule Service. If the rule fires, the position is sold, whether or not our server is running.

<p align="center">
  <img src="docs/assets/landing.jpg" alt="Hunch landing page" width="100%" />
</p>

## From hunch to trade

**1. Write it.** One sentence and a dollar amount. Optional: a risk level, an entry price, how often the exit rules check themselves.

**2. The agent builds a plan.** It researches the idea with live prices, web search and page reads, then writes a thesis: what has to be true, for how long, and the kill conditions that end the trade (a price crossing a level, a loss limit, a time stop, or the evidence turning against you). Every hunch must have at least one kill condition the chain itself can check. Then it picks a basket across SaucerSwap, Stader, Bonzo and SODAX, with a fixed exit route for every position.

**3. A second agent argues against it.** The Skeptic checks the plan with the same research tools. A position that bets the wrong way, or a plan without an on-chain exit rule, is sent back. You see its objections next to the plan, and you confirm.

**4. It buys, then watches.** The trade goes through TakeVault, our vault contract with spending caps per token, an allowlist of venue adapters and the exit routes locked in at entry. A rule module is deployed for the hunch and books its own next check on Hedera. Meanwhile an evidence graph scores new findings into a conviction number: below your trim line the agent sells part, below your exit line it sells everything.

Every step, from the thesis to the exit, is hashed onto the Hedera Consensus Service, so anyone can check what the agent did and why.

<table>
  <tr>
    <td width="50%"><img src="docs/assets/write.jpg" alt="Writing a hunch" /><br /><sub>Write a hunch in plain words</sub></td>
    <td width="50%"><img src="docs/assets/hunch.jpg" alt="A hunch's page" /><br /><sub>One hunch: positions, P&amp;L, conviction, next on-chain check</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/assets/hunches.jpg" alt="All hunches" /><br /><sub>Every hunch with its basket and active exit rules</sub></td>
    <td width="50%"><img src="docs/assets/profile.jpg" alt="Profile limits" /><br /><sub>The limits the agent works inside</sub></td>
  </tr>
</table>

## Trade from X

Link your X account and Hedera wallet once. Then reply to any post, tag the bot, and say how much:

```
@bot in 50                 buy $50 of the post's idea
@bot fade 50               bet $50 against it
@bot if HBAR < 0.2, in 50  buy once the price gets there
@bot status | trim 25 | exit
```

Commands are parsed by code, not by the model. Your profile limits still apply, bigger hunches wait for your approval in the app, and the bot replies in the thread when it buys, trims or sells.

## What keeps the agent in check

Letting an AI move money is only reasonable if the dangerous parts are not up to the AI. In Hunch the model proposes and code decides:

| Layer | What it does |
| --- | --- |
| Policy engine | Four deterministic checks on every action, built on the Hedera Agent Kit v4's policy hooks: allowed assets, size and slippage caps, the decoded calldata (target, recipient, amount), then spend tracking. Anything over your approval amount waits for you. |
| Simulation | Every EVM step is simulated against the Hedera mirror node from the real sender before it is sent. A revert stops the trade. |
| Sagas | Steps run in order with an idempotency key claimed before sending, so a retry never buys twice and a failed step undoes the ones before it. |
| TakeVault | On-chain caps per token, per transaction and per day, an adapter allowlist, balance checks after every call, and exits only through the routes committed when the hunch opened, with minimum outputs priced from Chainlink feeds. |
| Rule modules | Each kill condition is a contract anyone can `poke()`. It can call the vault's exit for its own hunch and nothing else. |
| Proofs | The vault's six invariants and every rule primitive are proved with Halmos (symbolic execution). A strength check runs the same properties against deliberately broken contracts and fails unless each one is caught. |
| Audit trail | Thesis, plan, review, every execution and the exit go to HCS as hashed envelopes that anyone can recompute. |

## Built on Hedera

| Hedera piece | How Hunch uses it |
| --- | --- |
| Schedule Service (HIP-1215) | Each rule module calls `scheduleCall` from its own frame to book its next `poke()`, re-arms while the hunch is open, and pays from its own HBAR reserve. You pick the interval per hunch, from 5 minutes to 30 days. No keeper bot is needed. |
| Consensus Service | The agent's audit log: one topic for the agent, one per hunch. |
| Smart contracts (EVM) | TakeVault, venue adapters, the rule module factory and the flash executor, all verified on Sourcify. |
| Hedera Agent Kit v4 | Tools and the policy and hook system the four-stage engine plugs into. |
| Mirror node | Pre-send simulation, account keys for wallet linking, schedule status, the HCS timeline. |
| Hedera Token Service | SAUCE, USDC, WHBAR and HBARX positions, plus the token associations the vault needs. |
| WalletConnect (HIP-820) | Linking a HashPack wallet with `hedera_signMessage`. |
| x402 | The agent can pay per request for news, through the Blocky402 facilitator, under its own budget rule. |

Venues: SaucerSwap V1 and V2, Stader (HBARX), Bonzo (lending and flash loans), SODAX (cross-chain swaps). Prices come from Pyth (Hermes) and Chainlink feeds on Hedera.

## Deployed on Hedera

Every contract is verified on Sourcify, so the source shows on HashScan.

**Mainnet.** The vault holds HBAR, the agent writes to its mainnet topic, and swaps through SODAX sign with the operator wallet (HBAR to USDC and USDC to tokenized AAPL, both delivered).

| What | Address |
| --- | --- |
| TakeVault | [`0.0.10979607`](https://hashscan.io/mainnet/contract/0.0.10979607) |
| RuleModuleFactory | [`0.0.10979611`](https://hashscan.io/mainnet/contract/0.0.10979611) |
| SaucerSwap V1 / V2 adapters | [`0.0.10979608`](https://hashscan.io/mainnet/contract/0.0.10979608) · [`0.0.10979609`](https://hashscan.io/mainnet/contract/0.0.10979609) |
| Stader adapter | [`0.0.10979610`](https://hashscan.io/mainnet/contract/0.0.10979610) |
| Agent HCS topic | [`0.0.10979613`](https://hashscan.io/mainnet/topic/0.0.10979613) |
| Operator account | [`0.0.10976106`](https://hashscan.io/mainnet/account/0.0.10976106) |

**Testnet.** Here the full loop has run live: a hunch bought through the vault, and its rule module booked and ran its own scheduled check.

| What | Address |
| --- | --- |
| TakeVault | [`0x54c09549ED92Cc15919164Cd5C3d518Fe0DB8ff5`](https://hashscan.io/testnet/contract/0x54c09549ED92Cc15919164Cd5C3d518Fe0DB8ff5) |
| RuleModuleFactory | [`0x46c6bdbA6e1D035393ac0915B7e1deE159A45F7F`](https://hashscan.io/testnet/contract/0x46c6bdbA6e1D035393ac0915B7e1deE159A45F7F) |
| DeleverageRuleModuleFactory | [`0x6F37336CA5856477414c76c4f2914cfABcD5A6ff`](https://hashscan.io/testnet/contract/0x6F37336CA5856477414c76c4f2914cfABcD5A6ff) |
| FlashExecutor | [`0x5D3C047EE934D2092d52F82BF6370706cF48d56f`](https://hashscan.io/testnet/contract/0x5D3C047EE934D2092d52F82BF6370706cF48d56f) |
| SaucerSwap V1 / V2 adapters | [`0x0EF4…7B51`](https://hashscan.io/testnet/contract/0x0EF499b79839862800F808Ac59B44B1b4c0D7B51) · [`0xC2De…75aD`](https://hashscan.io/testnet/contract/0xC2De48F4F4C7d606e480C44a8f1aBAc7805775aD) |
| Bonzo adapter | [`0xC786…b8a0`](https://hashscan.io/testnet/contract/0xC78607Eb3c460Fa7152a5F4f609333621f53b8a0) |
| Agent HCS topic | [`0.0.11722570`](https://hashscan.io/testnet/topic/0.0.11722570) |
| Operator account | [`0.0.11706336`](https://hashscan.io/testnet/account/0.0.11706336) |

## Architecture

```mermaid
flowchart LR
  U[You: web app or X] --> API[API + agents<br/>thesis · plan · Skeptic]
  API --> POL[Policy engine<br/>+ mirror-node simulation]
  POL --> EX[Executor<br/>idempotent sagas]
  EX --> V[TakeVault]
  V --> VEN[SaucerSwap · Stader · Bonzo · SODAX]
  EX --> RM[Rule module<br/>per hunch]
  RM -- books its own poke --> HSS[Hedera Schedule Service]
  HSS -- poke --> RM
  RM -- rule fired --> V
  API --> EVG[Evidence graph<br/>conviction: hold · trim · exit]
  EVG --> EX
  EX --> HCS[HCS audit trail]
  API --> HCS
```

**Agents.** Claude Sonnet 5.5 writes the thesis, the plan and the Skeptic's review. Claude Haiku 5.5 handles small jobs (sorting mentions, judging news relevance, summarising). Each run is a bounded tool loop, and every step streams to the page as it happens. Memory is hybrid retrieval over Postgres and pgvector.

**Contract factory.** A separate agent on the Claude Agent SDK can turn a hunch's kill conditions into a rule module. It runs in an isolated process limited to forge, halmos and slither, and its output ships only after passing a per-hunch Halmos gate built from fixed templates: it fires on a fresh price cross, never on stale or bad oracle data, and can only call the vault's exit.

**Rescue instead of sell.** For a borrowing hunch on Bonzo, the health-factor rule can repay just enough debt with a flash loan to bring the position back to a target health factor, instead of selling it all. On a local fork of the real Bonzo pool, one `poke()` took the health factor from 1.08 to 1.56.

**Stack.** TypeScript throughout: a Hono API with server-sent events, Postgres with pgvector, Next.js 16 with Tailwind v4 on the web, Solidity with Foundry, Halmos and Slither for the contracts.

## Tested

From the last full run (2026-12-06):

| Suite | Result |
| --- | --- |
| TypeScript unit and integration tests (vitest) | 1,791 passed |
| Solidity tests (Foundry) | 299 passed |
| Halmos symbolic properties | 68 properties across 7 contracts, none failed |
| Strength check | 16 deliberately broken modules, each caught |

## Run it

Needs Node 22+, Postgres with pgvector, and for the contracts, Foundry and Halmos.

```bash
git clone https://github.com/Ungter/hunch-on-hedera && cd hunch-on-hedera
git submodule update --init --recursive
cp env.example .env              # accounts, API keys, topic id
npm install && npm --prefix web install
npm run db:migrate
npm run doctor                   # checks tools, database, accounts and keys; never prints secrets

npm run dev                      # API on :8787, watcher, evidence agent, triggers
npm run dev:web                  # web app on :3000
```

Nothing touches the network until you set `LIVE_TX=1`; until then every transaction is simulated and logged. `npm run demo:dry` runs the full path end to end (hunch, thesis, basket, simulation, execution, HCS, a price crossing the kill level, the exit) in a throwaway database schema. More commands, the full module list and the decision pipeline are in the [engineering doc](docs/engineering.md).

## Repo

| Path | What |
| --- | --- |
| `src/agent` | Thesis compiler, basket planner, evidence graph, Skeptic |
| `src/policy`, `src/executor` | Policy engine, simulation and sagas |
| `src/rules`, `src/factory` | Rule module installer and keeper, contract factory |
| `src/hcs`, `src/watcher` | Audit trail, kill-condition watcher, price sources |
| `src/xbot` | The X bot and account linking |
| `contracts/` | TakeVault, adapters, rule modules, flash executor, Halmos proofs |
| `web/` | The Next.js app |

## Team

Built for ETHGlobal by [Ted](https://github.com/Ungter) (agents, contracts, backend) and [aykk](https://github.com/aykk) (web app and design).
