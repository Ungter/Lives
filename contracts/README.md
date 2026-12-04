# contracts/ — FlashExecutor (PROPOSAL 6.18, 6.20)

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

## Deploy

`script/DeployFlashExecutor.s.sol` is written, never executed by the pipeline. It needs `LIVE_TX=1`, `DEPLOYER_PRIVATE_KEY` and `--broadcast`.
