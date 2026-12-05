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
| `src/rules/RuleModule.sol` | the module: storage-initialized tree, `check()`, permissionless `poke()`, which re-arms its own HSS schedule through `_afterPoke` (S4) |
| `src/rules/RuleSchedule.sol` | S4: the module's self-scheduling through the Hedera Schedule Service (`arm`, `reclaim`, capacity search, events), see "Self-scheduling" below |
| `src/interfaces/IHederaScheduleService.sol` | the HIP-1215 HSS interface at `0x16b` (`scheduleCall`, `hasScheduleCapacity`, `deleteSchedule`, ...) with its sources and response codes |
| `src/rules/RuleModuleFactory.sol` | deploys every `RuleModule` as a full contract (CREATE2, salt = the composition's `paramsHash`); one `moduleCodehash()` for all of them |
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

**Why storage parameters, and why full contracts and not clones (the code-hash decision).** `registerRule` needs the module's `extcodehash` to be
owner-approved. Immutables are part of the runtime code, so a module with its feed and level as immutables would have a different hash for every
take and the owner would have to approve each one. Instead parameters live in **storage**, written once by `initialize`, and every module is built
from the same creation code with the same constructor argument (the factory), so `extcodehash` is identical for every composition and changes if
the factory address does. The owner approves ONE hash (`factory.moduleCodehash()`, alias `cloneCodehash()`) and it covers every composition.
S2 deployed these as EIP-1167 minimal proxies; **S4 replaced that** because a module books its own HSS schedules and a schedule booked from a
DELEGATECALL frame (which is where a proxy runs the implementation's code) fails at execution with `INVALID_PAYER_SIGNATURE` on testnet
(hiero-consensus-node#27263). The cost is a full ~11 KB deployment per take (about 2.5M gas on a plain EVM; Hedera bills it as a child contract
creation, **[verify]** the HBAR price on testnet) instead of 45 bytes. Safety: the module is ordinary immutable code (no `selfdestruct`, no
`delegatecall`); its only immutable is the factory address, so the approved hash implies "made by that factory" (anyone can deploy the same code,
but only the factory can `initialize` it, and the vault refuses a module whose `takeId()` does not match); `initialize` is callable by the factory
alone, once, after validating the tree (feeds are contracts with the stated decimals, unused fields are zero, the tree is acyclic and has no dead
branch); and a module's reach is limited by the vault itself, which only lets the take's registered module call `exit` for that take while
`check()` is true. The worst a mis-parameterized approved module can do is exit its own take early, which the operator may do anyway.
`npm run rules -- hashes --factory <addr> --verify` checks a deployed factory and its reference module against the forge artifacts before the owner
approves anything. Hedera: the address of the reference module made in the factory's constructor is a **[verify]** item (always read
`implementation()`); `factory.predict` gives the address of each take's module.

### Self-scheduling through HSS (S4, PROPOSAL 6.9)

`RuleSchedule` (inherited by `RuleModule`) books the module's own `poke()` with `scheduleCall(to = address(this), expirySecond, gasLimit, 0, poke())`
at `0x16b` (HIP-1215, consensus node 0.68; interface and sources in `src/interfaces/IHederaScheduleService.sol`).
- **One schedule per module, never stacked.** A new one is booked only after the booked second (`nextPokeAt`) has been reached; an early `poke()` or
  `arm()` by anyone books nothing more.
- **Periodic while open.** `poke()` re-arms `POKE_INTERVAL` (900 s) ahead when the take is open on the vault and `check()` was false; a stale or
  unusable price round is "not triggered", so it re-arms. A triggered poke exits (`vault.exit`) and does not re-arm. If the exit leaves the
  take open (a route failed and can be retried), nothing is scheduled any more: the off-chain keeper (`src/rules/schedule.ts`) pokes again.
- **One exact exit.** When a `TimeAfter` deadline falls before the next periodic second, that deadline (not the interval) is booked, so the time exit
  runs at the deadline.
- **Capacity.** `hasScheduleCapacity(second, gas)` is checked first; a full second is shifted forward with HIP-1215's back-off (`wanted + 2^i + jitter`,
  jitter from `prevrandao`, at most `MAX_PROBES = 8` further probes), never earlier. With no capacity at all it emits `ScheduleFailed(SCHEDULE_EXPIRY_IS_BUSY)`
  and books nothing (`poke()` never reverts because of the schedule, so an exit can never be blocked by it). `PokeScheduled`, `PokeRescheduled`
  (the shifted case), `ScheduleFailed`, `ScheduleDeleted`, `Funded` and `Reclaimed` are the events.
- **Frame.** `scheduleCall` is issued from the module's own frame: the module is a full contract (see above), and the Foundry and Halmos tests assert
  that the booking's payer and target are the module and its calldata is exactly `poke()`. The mock cannot reproduce the live bug itself.
- **Who funds it.** The payer is the module, so the module needs HBAR (tinybars, `receive()`): the gas of the scheduled `poke()` (up to
  `POKE_GAS_LIMIT` = 4,000,000, enough for `vault.exit` through its routes; **[verify]** that Hedera charges only gas used) and HSS fees. It refuses to book
  below `MIN_RESERVE` (2 HBAR, **[verify]**). The owner or operator sends the reserve to the module's address (a plain HBAR transfer; the vault's own
  small HBAR reserve can be moved there with `withdraw`/transfer by the owner). Once the take is no longer open anyone may call `reclaim()`:
  it deletes the pending schedule (best effort) and sends the module's balance to the vault, its only outflow besides network fees.
- **Throttling (PROPOSAL open question 4).** HSS limits the scheduled work per second (`hasScheduleCapacity`). One schedule per module means N open takes
  cost N schedules every 15 minutes; the jittered back-off spreads takes that want the same second. If takes ever exceed the budget, the alternative
  is one **keeper module** that stores the rule modules to check and pokes a bounded batch per wake-up (one schedule for all takes); it trades the
  isolation of one failing poke for throughput. It is not built: the per-module design is the one the proposal specifies and the off-chain keeper
  already re-arms any module whose schedule did not fire.

Tests:

| Command | Covers |
|---|---|
| `npm run contracts:test -- --match-path test/RuleModule.t.sol` | every primitive and edge (strict compare, exact max age, future `updatedAt`, zero/negative answer, incomplete round, reverting and malformed feeds, secondary deviation at the bound), combinators, the initializer's rejections, the factory (same code hash for every composition, predicted address, idempotent create), fuzz against a reference model, and the **vault integration**: an approved module registers, the price crosses, `poke` exits through the committed V1 route; an unapproved code hash, another factory's clone and a revoked approval are rejected; take A's module cannot exit take B; a stale answer never exits; pause does not block the exit |
| `npm run contracts:test -- --match-path test/RuleSchedule.t.sol` | S4 on the mock HSS etched at `0x16b` (`test/mocks/MockScheduleService.sol`): the booking is made by the module, targets itself with `poke()`, no value; periodic and exact-deadline wake-ups; a busy second shifts forward (fuzz: never earlier, bounded); no stacking; re-arm while open and not triggered, none after an exit or a close, a stale round re-arms; a missed schedule is recovered by any poke; an underfunded module, an HSS failure code and a network without `0x16b` never block a poke or an exit; `reclaim`; and the same on the real `TakeVault` (register, arm, scheduled poke re-arms, price cross exits, reserve returns) |
| `npm run contracts:halmos -- --contract RuleModuleHalmos` | `check()` is exact for every input of every primitive (about 70 s): round data, block time, staleness bound, level and direction, secondary deviation (answers < 2**64), pool account data, vault entry and current value, combinator children; `poke` makes at most one call to the vault, `exit(ownTake, reason)`, only when `check()` is true; `initialize` only by the factory, once; **S4**: for every take status, block time, deadline and drawdown figures, after `poke()` the module has booked a schedule iff the take is open and `check()` was false, the booking's payer and target are the module, its calldata is exactly `poke()` and carries no value, a second poke books nothing more, and the module never exits unless `check()` is true (about 40 s) |
| `npm run contracts:strength` | template strength: `contracts/test/halmos/broken` holds thirteen modules with one defect each (always triggered, flipped comparison, ignores staleness, exits immediately, accepts a future `updatedAt`, ignores the round check, accepts a zero answer, makes an extra vault call, exits another take, **S4:** re-arms after its exit, schedules for a closed take, never re-arms, books the vault instead of itself). `scripts/dev/strength-check.mjs` runs the same properties against each (`--function ^checkBroken_`) and fails unless every one produces a counterexample; two controls (the real module, and the broken-module reader with no defect) must pass. About 6 minutes |
| `npx vitest run src/rules` | the TypeScript side, including `rules.fork.test.ts`: a local anvil chain (no network) with the real vault, feeds and modules driven by the TS installer end to end, and an S4 scenario with the mock HSS (`anvil_setCode` at `0x16b`): arm, scheduled re-arm, exit on the price cross, reclaim; `schedule.test.ts` covers the keeper |

ExitMath was proved by S1 (`ExitMathHalmos`); nothing was left open there.

## Rule-triggered flash deleverage (S7, PROPOSAL 6.8 last paragraph, 6.18)

A `HealthFactorBelow` rule can cut a vault-owned Bonzo position with a flash deleverage instead of a full exit. Position owner: the **vault**.

| File | Role |
|---|---|
| `src/FlashExecutor.sol` | the four strategy entry points are callable by the operator **or the vault registered with `setVault`** (S1 reserved the slot). The position owner is the caller (`onBehalfOf = msg.sender`), so for the vault every Bonzo call is on the vault's account and every output is swept back to the vault. Every check is unchanged (repayment + premium, `minOut` on the measured balance change, target health factor, no stranded tokens) |
| `src/TakeVault.sol` (`setFlashExecutor`, `approveDeleverageTemplate`, `setDeleverageRoute`, `deleverage`) | the owner approves the executor (its `vault()` must be this vault) and the rule-module code hashes that may deleverage; the operator commits one `DeleverageRoute` per take (`ITakeVault.sol`: debt asset, collateral asset, `maxRepay`, `targetHealthFactor`, `maxSlippageBps`, `via`); `deleverage(takeId, reason)` runs it |
| `src/rules/DeleverageRuleModule.sol`, `DeleverageRuleModuleFactory.sol` | the variant module: a `HealthFactorBelow` trigger calls `vault.deleverage(takeId, RuleReasons.DELEVERAGE = 20)`; any other rule that fires (price, time, drawdown) still calls `vault.exit`; it re-arms its HSS schedule after every poke while the take is open (a deleverage leaves it open) |
| `src/libraries/ExitMath.sol` | `fairIn` (rounded up) and `grossUp`, the inverse of `fairOut` and the slippage floor, used to size the sale |

**Who decides what.** The module only decides *when* (and the vault re-runs its `check()`). Everything else is the vault's:
- **Authorization** (`deleverage`): the owner, the operator, or the take's own registered module when (a) its code hash is in `deleverageTemplateApproved`
  (the plain `RuleModule` hash never is), (b) its `check()` is triggered and (c) the reason is `HealthFactorBelow`. A module of take A cannot deleverage take
  B; a price/time/drawdown trigger cannot; neither can an approved module that is not the take's registered one. Works while paused (it reduces risk, like `exit`).
- **Amount** (`_sizeDeleverage`): the repayment is what the position needs to get back to the committed target, computed on-chain from the pool's own
  `getUserAccountData` (health factor `HF`, weighted liquidation threshold `LT`): repaying a fraction `f` of the debt sells collateral worth `c*f*D` with
  `c = (1 + flash premium) / (1 - maxSlippageBps)`, so `f = (T - HF) / (T - c*LT)` (ratios only: the Aave base currency does not matter), plus a 5% margin,
  clamped to the committed `maxRepay` and the vault's variable debt. So the amount follows the position at the time of the poke (a deeper drop repays more)
  and nobody can pick a number; `maxRepay` is only a ceiling (`src/flash/deleverage.ts` sizes it for a poke that finds HF 1.02).
- **Sale**: `sold = fairIn(grossUp(repay + premium, maxSlippageBps))` from the owner-set **Chainlink** feeds of the debt and collateral assets, `minOut =
  minOut(fairOut(sold), maxSlippageBps)`; `ExitMath` guarantees `minOut >= repay + premium`, and the executor measures the output itself.
- **Aave v2 specifics**: repaying `onBehalfOf` the vault needs no delegation (credit delegation is only for borrowing); the executor withdraws by pulling the
  vault's aTokens, so the vault approves the collateral aToken to the executor for exactly `sold` and resets it to 0; the Aave aToken transfer re-checks the
  health factor after the repayment; leftovers swept back (debt surplus, collateral dust) are credited to the take's `held`; the aToken amount that left is debited.

**If the flash deleverage reverts** (stale or missing price, thin liquidity so the swap misses `minOut`, a cap too small for the target, `TargetUnreachable`
when the slippage bound makes the sale cost more than it frees, `AlreadyAboveTarget`, the flash pool lacking funds, ...): the whole attempt is undone
(it runs in a self-call) and
- **the rule module is the caller** (unattended): the vault emits `DeleverageFailed(takeId, reasonSelector)` and runs the committed **full exit** in the same
  transaction (what `exit` does). If less than 500,000 gas is left for that, the call reverts instead (nobody can starve the flash of gas to force the exit).
  The full exit only moves what the committed routes can move: a Bonzo position **with debt outstanding cannot be withdrawn**, so for such a take the exit leaves
  the collateral supplied and shows `ExitRouteFailed`; `DeleverageFailed` is the signal for the off-chain monitor (the liquidation guardian) to act;
- **the owner or the operator is the caller**: the call reverts with the reason, nothing changed, and they decide (`exit` is one call away).

Tests:

| Command | Covers |
|---|---|
| `npm run contracts:test -- --match-path test/TakeVaultDeleverage.t.sol` | the real vault, `BonzoAdapter`, `FlashExecutor` and factory over `MockLendingPool` / `MockRouter` (the vault holds the Aave position): HF below the level -> `poke()` -> `Deleveraged`, HF back at or above the target, executor empty, approvals reset; the repayment follows the position and the cap; module of take A cannot deleverage take B, non-health and plain modules cannot, a revoked template stops the module; fallback exit for the module (`minOut` missed, cap too small, stale price, target unreachable), clean revert for the operator and owner, the gas guard; route/executor configuration; the executor with a vault caller (position owner, outputs to the vault, no admin power); `DeleverageRuleModule` on a spy vault (deleverage vs exit vs nothing, re-arm); fuzz of `fairIn` / `grossUp`; the sale-math and `repayNeeded` vectors shared with `src/flash/deleverage.test.ts` |
| `npm run contracts:halmos -- --contract DeleverageVaultHalmos` | `deleverage` access for every caller, trigger and approval; the numbers the executor receives (repayment at most the cap and the debt, assets, hop and target as committed, `minOut >= repay + premium` for symbolic prices, exactly the aToken amount sold can be pulled and not one unit more, approval reset to 0, nothing else approved); a manual caller never gets the fallback exit |
| `npm run contracts:halmos -- --contract DeleverageModuleHalmos` | the variant module: a health trigger calls `vault.deleverage` with exactly `(takeId, 20)` and never `exit`, any other trigger calls `exit` for its own take, nothing when not triggered; re-arms iff the take is open, books itself with no value |
| `npm run contracts:halmos -- --contract FlashExecutorVaultHalmos` | the vault caller on the real executor: every check holds and nothing is stranded or sent to the operator; only the operator and the registered vault reach the entry points (address(0) never), a replaced vault loses access, the vault has no admin power |
| `--function ^reach_` on `DeleverageVaultHalmosReach`, `FlashExecutorVaultHalmosReach`; `--function ^checkBroken_` on `DeleverageHalmosBroken{Reason,Cap,MinOut}`, `FlashExecutorVaultHalmosBroken` | vacuity guard (every `reach_` MUST fail) and template strength (a vault that lets any trigger deleverage, ignores the cap, or has a low `minOut`, and an executor that sweeps to the operator, MUST each produce a counterexample) |
| `npm run demo:deleverage` (also `npm run demo:fork -- --vault`) | the real Bonzo pool and SaucerSwap on a local anvil fork: the vault owns a Bonzo position, HBAR drops 20%, a stranger pokes the module, HF 1.08 -> 1.56, take still open (`scripts/demo/vault-deleverage-fork.ts`) |

Not proved symbolically: `minOut(grossUp(x, s), s) >= x` and `fairOut(fairIn(x)) >= x` as stand-alone laws (nested 256-bit divisions time out the solver even for a
fixed slippage and amounts below 2**24); they are fuzzed (512 runs, `DeleverageMathTest`) and fast-checked in TypeScript, and the vault-level consequence
(`minOut >= repay + premium` for symbolic prices) is proved in `check_deleverage_numbersAreCommitted`.

## The per-take deploy gate (S3, PROPOSAL 6.8 "Per-take symbolic checks")

`test/halmos/PerTakeBase.sol` is the reviewed, fixed half of the gate: the vault spy (`DeleverageSpyVault`: records `exit`, `deleverage` and every other call), the
HSS mock, what a usable Chainlink answer is (written without the module's code), node builders and `_pokeAndAssert` (nothing but `vault.exit` /
`vault.deleverage`, for the module's own take, only when `check()` is true, no funds moved). `src/factory/templates.ts` fills the other half, the properties,
from a take's kill conditions with literals only (levels, feed decimals, ages, deadlines): the model never writes a property. Output goes to
`.factory/<jobId>/project/test/generated/` (`PerTakeProps.sol`, `PerTake.halmos.t.sol`, `PerTake.t.sol`); nothing generated is committed.

| Kill condition | Properties (`check_L<i>_...`) |
|---|---|
| `priceCross` | fires on a fresh, complete, positive answer past the level; holds while a usable answer is on the safe side; never fires on a stale answer, a non-positive one, an incomplete round or an `updatedAt` ahead of `block.timestamp`; with a second feed: fires only while it is usable and within the deviation |
| `healthFactorBelow` | fires iff the pool reports debt and a health factor strictly below the level; holds at or above it and with no debt; a pool that reverts or answers short never fires |
| `timeAfter` | fires at and after the deadline, holds before |
| `drawdownBelow` | fires iff the take is open, both values are complete and the loss is at least `bps`; holds below it; never on a closed take or an incomplete valuation |
| the module | `poke()` with nothing fired calls nothing on the vault; `poke()` with condition `i` fired makes exactly one call, `exit` (S7 variant: `deleverage` for the health rule), and moves no funds |

Every other leaf is held at a neutral value (a fresh answer exactly at its level, a pool at its level, no loss, a time before every deadline), so `AnyOf` of the take's
conditions is proved leaf by leaf and 15 conditions cost 15 small proofs, not one large one. Run by `npm run factory` (about 2 minutes for four conditions) against the
`RuleModule` the factory will really create; a generated free-form contract (`src/generated/GeneratedRule.sol`, constructor `(vault, takeId, feeds[], pool)`) faces the
same properties.

Strength: `PerTakeBrokenChecks` re-exports the same properties as `checkBroken_*`; `npm run factory -- strength` runs them against the nine broken modules of the S2 check
plus `BrokenLeaves` (time exclusive, health inclusive / ignores debt, drawdown strict / ignores status). Each must produce a counterexample; the two controls (the real
module and `BrokenLeaves` with every defect off) must pass them all.

## Deploy

`script/DeployFlashExecutor.s.sol`, `script/DeployTakeVault.s.sol` and `script/DeployRuleModuleFactory.s.sol` are written, never executed by the
pipeline. Each needs `LIVE_TX=1`, `DEPLOYER_PRIVATE_KEY` and `--broadcast`.
