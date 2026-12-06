# Manual blockers

Open items that need a human (funding, keys, third parties, legal review, signatures) or a missing piece of code before a feature can run live. Everything else is built and tested; `LIVE_TX` stays `0` outside supervised commands. Feature IDs: M11 (flash), S1-S7, N1-N11 ([PROPOSAL.md](../PROPOSAL.md) section 12, [engineering doc](engineering.md) status table). Last checked against the code and git log on 2026-12-06.

## Deployed (reference)

**Mainnet (2026-12-06):** TakeVault, its adapters and the RuleModuleFactory are deployed (env `TAKE_VAULT_MAINNET`, `TAKE_VAULT_ADAPTERS_MAINNET`, `RULE_FACTORY_MAINNET`); the vault holds 100 HBAR. Agent HCS topic `0.0.10979613`. Identity is the HCS-14 UAID (ERC-8004 does not exist on Hedera mainnet). SODAX intents sign with the operator wallet (live HBAR→USDC and USDC→AAPL delivered).

**Testnet:** owner and operator of every contract is `0.0.11706336` (`0x1178f263b564927705cCdB1eAB9966f7CA9B8a99`); all verified on Sourcify.

| Contract | Address | Env |
| --- | --- | --- |
| TakeVault | `0x54c09549ED92Cc15919164Cd5C3d518Fe0DB8ff5` | `TAKE_VAULT_TESTNET` |
| SaucerSwapV1Adapter / V2Adapter / BonzoAdapter | `0x0EF499b79839862800F808Ac59B44B1b4c0D7B51` / `0xC2De48F4F4C7d606e480C44a8f1aBAc7805775aD` / `0xC78607Eb3c460Fa7152a5F4f609333621f53b8a0` | `TAKE_VAULT_ADAPTERS_TESTNET=saucerswap_v1=…,saucerswap_v2=…,bonzo=…` |
| RuleModuleFactory, per-take intervals (codehash `0x8159…b0f9`, approved) | `0x46c6bdbA6e1D035393ac0915B7e1deE159A45F7F` | `RULE_FACTORY_TESTNET` |
| DeleverageRuleModuleFactory, per-take intervals (codehash `0x4408…38e7`, approved) | `0x6F37336CA5856477414c76c4f2914cfABcD5A6ff` | `DELEVERAGE_RULE_FACTORY_TESTNET` |
| Superseded 900 s factories (approvals kept for registered modules) | RuleModuleFactory `0xb213729d…2c9B`, DeleverageRuleModuleFactory `0xde0A9074…4F5a` | |
| FlashExecutor (`setup()`, `setVault`, `setFlashExecutor` done) | `0x5D3C047EE934D2092d52F82BF6370706cF48d56f` | `FLASH_EXECUTOR_TESTNET` |

## 1. Funding

| Action | Gates |
| --- | --- |
| Keep the testnet operator funded (about 695 HBAR on 2026-12-06): each new rule module gets its reserve from it (8 HBAR minimum, about 2.6 HBAR per check, capped by `RULE_RESERVE_MAX_HBAR`). The modules installed before that (`0x7Db6…872B`, `0xe226…E70A`) need a manual top-up | S4, S7 |
| A token balance to bridge on mainnet (the operator holds HBAR only; fees about 6-170 HBAR per send), native gas on the source chain for bridge-in (`BRIDGE_REMOTE_SIGNER=operator`); CCIP-BnM for CCIP on testnet | N10 sends |
| A funded payer for the threshold account creation | N8 |

## 2. Accounts, keys and deployment

| Action | Gates |
| --- | --- |
| Host the API publicly (`API_ACCESS_TOKEN` set so only the owner can write) and set `AGENT_PUBLIC_URL`; then `LIVE_TX=1 npm run identity -- register` on testnet, `sync`, `publish` | N5 registration card and reputation, N4 evidence selling |
| Key holders' public keys (`npm run multisig -- create --keys ...`) | N8 |
| Per-user auth in `resolveUser` (the API still resolves every request to the dev user; `API_ACCESS_TOKEN` is one owner key) | S6, M1 multi-user |

## 3. Third parties

| Item | Gates |
| --- | --- |
| Bonzo testnet: the oracle has no asset sources (`UnsupportedAsset()`) and the incentives controller rejects deposits (`CALLER_NOT_AUTHORIZED`); Bonzo or its owner must repoint the oracle at Chainlink's Hedera feeds. Bonzo mainnet is paused | M11 live flash/liquidation, S7, the Bonzo vault adapter |
| SODAX: intents from a contract (until then SODAX legs stay on the operator account, outside the vault); which hash `getStatus` keys on for limit orders | S1 for SODAX legs, N3 |
| First live send per bridge protocol (Axelar fee scaling, HTS allowances, CCIP `extraArgs` V2) | N10 |
| Chainlink feeds for every token on a committed exit route: testnet has HBAR/USD and USDC/USD only, so a SAUCE route fails at exit (`ExitRouteFailed`, the owner can `withdraw`) | S1, S2, S7 |

## 4. Legal

| Action | Gates |
| --- | --- |
| Legal review of `BLOCKED_STOCK_JURISDICTIONS` (`src/stocks/constants.ts`) | N2 |

## 5. Human signatures

| Action | Gates |
| --- | --- |
| A human signs a real HashPack `ScheduleSign` with a funded owner account (scripted stand-in: `npm run approvals -- sign <id>`); each threshold key holder signs in their own wallet | N7, N8 |
| `ownerSig` on memory-diff confirms and profile hard-rule changes is only presence-checked; verifying it against the linked wallet (as the wallet link and the stock attestation do) is not built | S5, M9 |
| The current vault owner sends `transferOwnership(<threshold long-zero address>)` before the scheduled `acceptOwnership` | N8 |

## 6. Mainnet go-live

1. Confirm the owner setup on the mainnet vault (`setLimits`, `setFeed` per route token, `setAdapter`, HTS associations, `approveRuleTemplate(moduleCodehash())`; verify with `npm run rules -- hashes --factory <addr> --verify`).
2. One supervised `LIVE_TX=1` take through the mainnet vault.
