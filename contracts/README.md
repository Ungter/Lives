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

## Deploy

`script/DeployFlashExecutor.s.sol` and `script/DeployTakeVault.s.sol` are written, never executed by the pipeline. Each needs `LIVE_TX=1`,
`DEPLOYER_PRIVATE_KEY` and `--broadcast`.
