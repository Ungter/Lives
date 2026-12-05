# contracts/ — FlashExecutor (PROPOSAL 6.18) and TakeVault (PROPOSAL 6.7), verified per 6.20

Foundry project, solc 0.8.26. Dependencies are git submodules under `lib/` (forge-std, halmos-cheatcodes, hedera-forking).

| Command (from the repo root) | What it does |
|---|---|
| `npm run contracts:build` | `forge build` |
| `npm run contracts:test` | unit tests with mocks (`test/FlashExecutor.t.sol`); the fork tests skip unless `FORK_TESTS` is set |
| `npm run contracts:halmos` | Halmos symbolic checks, default pattern `^check_` (`halmos.toml`), about 6 minutes, every check must PASS |
| `node scripts/dev/with-foundry.mjs --cwd contracts forge test --ffi --match-path "test/fork/*"` with `FORK_TESTS=1` | read-only fork tests against Bonzo testnet (hedera-forking) |

## Halmos

`test/halmos/FlashExecutor.halmos.t.sol` models tokens, pool and router as symbolic mocks (`HalmosMocks.sol`). The router ignores
`amountOutMin` and the pool reports prover-chosen collateral, debt and health factor, so every guarantee comes from the executor's own
checks. Properties: repayment >= loan + premium (rounded up), each strategy reverts unless its health-factor, leverage, minOut and
minProfit checks pass, `executeOperation` rejects any caller other than the pool and any initiator other than the executor, nothing is
left in the executor afterwards. `FlashMath.ceilDiv` is proven for inputs below 2**24 only (a 256-bit symbolic division is slow for the
SMT backend); the full range is covered by the fuzz tests.

Halmos selects tests by name, so extra runs never join the default one. Run them one function at a time from `contracts/`:

```
# Template strength: a deliberately broken executor (health-factor check removed) MUST produce a counterexample. ~100 s.
halmos --contract HalmosBrokenHealth --function checkBroken_leverageLoop_healthFactor
# other broken variants: HalmosBrokenLeverage, HalmosBrokenMinOut, HalmosBrokenProfit, HalmosBrokenSweep (functions checkBroken_*)

# Vacuity guard: each success path is reachable, so the properties are not vacuously true. These MUST fail (assert(false) is reached).
halmos --contract HalmosReach --function reach_collateralSwap
```

(`forge build` output without `--ast` makes Halmos skip test contracts; delete `out/` and `cache/` if it reports "No tests".)

## TakeVault (S1, PROPOSAL 6.7, 6.20)

`src/TakeVault.sol` holds a user's funds; the agent (operator) can only act through owner-allowlisted adapters, inside per-token limits,
and every exit goes through the routes committed at `openTake`.

| File | Role |
|---|---|
| `src/TakeVault.sol`, `src/interfaces/ITakeVault.sol` | the vault: owner (limits, adapters, feeds, rule templates, pause, withdraw, two-step ownership), operator (`openTake`, `execute`, `registerRule`), `exit` |
| `src/libraries/ExitMath.sol` | `priceValid` (Chainlink answer checks), `fairOut`, `minOut`, `usdValue`; S2's rule modules reuse it |
| `src/adapters/` | `SaucerSwapV1Adapter` (UniswapV2 router), `SaucerSwapV2Adapter` (SwapRouter `exactInput`), `StaderAdapter` (HBARX stake/unstake/claim), `BonzoAdapter` (deposit/withdraw/borrow/repay with `onBehalfOf` = vault) |
| `script/DeployTakeVault.s.sol` | written, never executed: needs `LIVE_TX=1`, `DEPLOYER_PRIVATE_KEY` and `--broadcast` |

Design points worth knowing before reading the code:
- **Adapter calls** are `adapter.fn(tokenIn, amountIn, tokenOut, ...)`. The vault reads that prefix, approves exactly `amountIn` (or sends it as
  native value), runs the call, resets the allowance, and checks its **own balances**: at most `amountIn` left and the declared `tokenOut`
  arrived. An adapter cannot return output anywhere else and still pass. Funds leave only to an allowlisted adapter or the owner.
- **Limits** are per token: `perTx` (a token with `perTx == 0` cannot be spent at all) and `perDay`, counted per UTC day (`block.timestamp / 1 days`,
  a fixed window, not rolling). `exit` is exempt from limits (it is the safety path) and works while paused.
- **Exit** unwinds only the routes committed at `openTake` (adapter, packed path, `maxSlippageBps`), selling what the take holds (tracked from
  verified balance deltas). `minOut = ExitMath.minOut(ExitMath.fairOut(amount, feeds...), maxSlippageBps)` is computed at exit time from the
  owner-set Chainlink feeds; a stale, non-positive, incomplete-round or future-dated answer fails the route instead of exiting at an unchecked
  price. Each route is independent; a failed one emits `ExitRouteFailed` and the take stays open for a retry.
- **Entry value**: `openTake` records the vault's USD value (1e18, from the feeds) in `takeInfo` for S2's `DrawdownBelow`.
- **Rules**: `registerRule` needs an owner-approved code hash, and `exit` by a rule module requires it to be that take's registered rule and
  `check()` to report triggered. **Pause** stops the agent only: the owner can always `withdraw`, `revokeOperator` and `exit`.
- **Hedera**: tokens are associated through the HTS precompile `0x167` (best effort, with `associate(token)` for an explicit one); the vault has
  `receive()` for a small HBAR reserve; in-contract HBAR amounts are tinybars (8 decimals).

Tests:

| Command | Covers |
|---|---|
| `npm run contracts:test` | `TakeVault.t.sol` (every function and revert path), `Adapters.t.sol`, `ExitMath.t.sol` (fuzz over the full range), `TakeVault.invariant.t.sol` (handler-based, one invariant function per property of 6.7) |
| `npm run contracts:halmos -- --contract TakeVaultHalmos` | the six invariants on the real contract (`check_*`, about 10 s) |
| `npm run contracts:halmos -- --contract ExitMathHalmos` | `priceValid` exact for every input; `minOut` and `fairOut` bounds (bounded, below) |
| `npm run contracts:halmos -- --contract TakeVaultHalmosReach --function ^reach_` | vacuity guard: every success path is reachable, so every `reach_` MUST fail |
| `npm run contracts:halmos -- --function ^checkBroken_` | template strength: vaults with the limit check, the balance checks or the minOut math broken MUST produce a counterexample |
| `npm run demo:vault` | the real vault and V1 adapter on a local anvil fork of Hedera testnet (`scripts/demo/vault-fork.ts`, no live transaction) |

Halmos model: tokens are open-mint mocks that flag any approval or transfer the vault makes to someone who is neither an allowlisted adapter
nor the owner (`WatchToken`); adapters are prover-controlled (`SymAdapter`: pull any amount, mint any output to the vault or a thief, try to
forward what they pulled); feeds return prover-chosen answers (`SymFeed`). Bounds, as with `check_ceilDiv_isCeiling` above: token amounts
< 2**64 (HBAR's whole supply is < 2**63 tinybars), a single UTC day for the limit proofs, and the wide divisions in ExitMath are proven on
small ranges (`check_minOut_neverAboveFair` fair < 2**12, `check_minOut_atLeastTheSlippageBound` fair < 2**8, `check_fairOut_*` amount < 2**6 and
prices < 2**4; wider variants time out at 180 s because even a constant divisor bit-blasts a 256-bit division); the full uint128 range
is covered by the fuzz tests in `test/ExitMath.t.sol`. `ExitMath.priceValid` is proved exact for every input. Hedera's HTS precompile has no code under Halmos (association is best effort and is treated as "not associated").

## Rule modules (S2, PROPOSAL 6.8, 6.20)

A take's kill conditions that the chain can decide by itself become one `RuleModule` registered on the vault (`registerRule`). Anyone can
`poke()` it; it calls `vault.exit(takeId, reason)` for its own take when `check()` is triggered, and nothing else.

| File | Role |
|---|---|
| `src/rules/RuleTypes.sol` | `Kind`, `Op`, the flat `Node` struct (a tree through `childMask`), `RuleReasons` (16 price, 17 health, 18 time, 19 drawdown) |
| `src/rules/PriceCross.sol`, `HealthFactorBelow.sol`, `TimeAfter.sol`, `DrawdownBelow.sol` | the primitives, as libraries so Halmos can prove each one for every input |
| `src/rules/RuleModule.sol` | the module: storage-initialized tree, `check()`, permissionless `poke()`, an internal `_afterPoke` hook for S4's schedule re-arm |
| `src/rules/RuleModuleFactory.sol` | deploys EIP-1167 clones of one `RuleModule` (CREATE2, salt = the composition's `paramsHash`) |
| `script/DeployRuleModuleFactory.s.sol` | written, never executed (`LIVE_TX=1`, `DEPLOYER_PRIVATE_KEY`, `--broadcast`) |

**Primitives** (`check()` fails closed: unusable data means "not triggered"):
- `PriceCross(feed, op, level, maxStaleness, maxDeviationBps, secondaryFeed)`: a Chainlink answer strictly `<` or `>` the level. An answer is usable
  only when it is positive and at most 2**120, from a complete round (`answeredInRound >= roundId`), with `updatedAt` neither 0 nor ahead of
  `block.timestamp` and at most `maxStaleness` old (exactly the maximum is fresh); a feed that reverts or returns malformed data is unusable.
  The optional **secondary feed** must be usable too and within `maxDeviationBps` of the primary (after both are brought to the same decimals),
  otherwise the rule does not fire. Supra is **unverified on Hedera** (`src/config/networks.ts`), so nothing is configured by default: the
  primary Chainlink feed alone decides. Use a second independent AggregatorV3-compatible feed (a verified Supra feed, or a wrapper over another
  oracle) as the secondary only once it exists on the network.
- `HealthFactorBelow(market, level)`: `getUserAccountData(vault)` on the Bonzo (Aave v2) pool reports debt and a health factor strictly below
  `level` (1e18). No debt never fires; a pool that reverts or answers short never fires.
- `TimeAfter(unix)`: `block.timestamp >= unix` (the watcher's inclusive comparison).
- `DrawdownBelow(bps)`: `vault.navValue()` (the owner-set Chainlink feeds, same staleness checks as the exit) has fallen by at least `bps` from
  `takeInfo(takeId).entryValue` recorded at `openTake` (no vault change was needed). Not triggered when the take is not open or either value is
  incomplete (a held token had no valid price). Scope: the value is the whole vault's, so deposits after `openTake` hide a drawdown and owner
  withdrawals look like one (which only exits, the safe direction); one vault per user and one take at a time gives exactly the take's P&L.
- `AnyOf` / `AllOf` over child nodes (up to 16 nodes, every node but the root has exactly one parent with a lower index; the initializer
  rejects anything else). The reason is the first firing child's (`AllOf`: the first child's). A combinator with no firing child never fires.

**Why clones and storage parameters (the code-hash decision).** `registerRule` needs the module's `extcodehash` to be owner-approved. Immutables are
part of the runtime code, so a module with its feed and level as immutables would have a different hash for every take and the owner would have
to approve each one. Instead parameters live in **storage**, written once by `initialize`, and modules are **EIP-1167 minimal proxies**: a clone's
runtime code is the fixed 45 bytes `363d3d373d3d3d363d73 ++ implementation ++ 5af43d82803e903d91602b57fd5bf3`, so `extcodehash(clone)` is identical
for every composition and changes if the implementation address does. The owner approves ONE hash (`factory.cloneCodehash()`) and it covers every
composition. Safety: the implementation is ordinary immutable code (no `selfdestruct`, no `delegatecall`); its only immutable is the factory
address, so the approved hash implies "made by that factory"; `initialize` is callable by the factory alone, once, after validating the tree
(feeds are contracts with the stated decimals, unused fields are zero, the tree is acyclic and has no dead branch); and a module's reach is
limited by the vault itself, which only lets the take's registered module call `exit` for that take while `check()` is true. The worst a
mis-parameterized approved module can do is exit its own take early, which the operator may do anyway. `npm run rules -- hashes --factory <addr> --verify`
checks a deployed factory and implementation against the forge artifacts before the owner approves anything. Hedera: CREATE2 and DELEGATECALL are
standard EVM, but contract-created contracts are child-contract creations and the address of the implementation made in the factory's constructor
is a **[verify]** item (always read `implementation()`).

Tests:

| Command | Covers |
|---|---|
| `npm run contracts:test -- --match-path test/RuleModule.t.sol` | every primitive and edge (strict compare, exact max age, future `updatedAt`, zero/negative answer, incomplete round, reverting and malformed feeds, secondary deviation at the bound), combinators, the initializer's rejections, the factory (same code hash for every composition, predicted address, idempotent create), fuzz against a reference model, and the **vault integration**: an approved module registers, the price crosses, `poke` exits through the committed V1 route; an unapproved code hash, another factory's clone and a revoked approval are rejected; take A's module cannot exit take B; a stale answer never exits; pause does not block the exit |
| `npm run contracts:halmos -- --contract RuleModuleHalmos` | `check()` is exact for every input of every primitive (about 70 s): round data, block time, staleness bound, level and direction, secondary deviation (answers < 2**64), pool account data, vault entry and current value, combinator children; `poke` makes at most one call to the vault, `exit(ownTake, reason)`, only when `check()` is true; `initialize` only by the factory, once |
| `npm run contracts:strength` | template strength: `contracts/test/halmos/broken` holds nine modules with one defect each (always triggered, flipped comparison, ignores staleness, exits immediately, accepts a future `updatedAt`, ignores the round check, accepts a zero answer, makes an extra vault call, exits another take). `scripts/dev/strength-check.mjs` runs the same properties against each (`--function ^checkBroken_`) and fails unless every one produces a counterexample; two controls (the real module, and the broken-module reader with no defect) must pass. About 3 minutes |
| `npx vitest run src/rules` | the TypeScript side, including `rules.fork.test.ts`: a local anvil chain (no network) with the real vault, feeds and clones driven by the TS installer end to end |

ExitMath was proved by S1 (`ExitMathHalmos`); nothing was left open there.

## Deploy

`script/DeployFlashExecutor.s.sol`, `script/DeployTakeVault.s.sol` and `script/DeployRuleModuleFactory.s.sol` are written, never executed by the
pipeline. Each needs `LIVE_TX=1`, `DEPLOYER_PRIVATE_KEY` and `--broadcast`.
