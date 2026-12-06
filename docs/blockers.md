# Manual blockers

Everything below needs a human (funding, accounts, credentials, eligibility, signatures, deploy approval). The code for each item is built and tested with mocks, a local anvil fork or dry-run; `LIVE_TX` stays `0` until the relevant step is done. Feature IDs: M11 (flash), S1-S7 (should), N1-N12 (nice), see [PROPOSAL.md](../PROPOSAL.md) section 12 and the [README](../README.md) status table.

## Cleared on testnet (2026-12-06)

Owner and operator of every contract below: the testnet operator `0.0.11706336` (`0x1178f263b564927705cCdB1eAB9966f7CA9B8a99`). All are verified on Sourcify (HashScan shows them).

| Contract | Address | Env |
| --- | --- | --- |
| TakeVault | `0x54c09549ED92Cc15919164Cd5C3d518Fe0DB8ff5` | `TAKE_VAULT_TESTNET` |
| SaucerSwapV1Adapter / V2Adapter / BonzoAdapter | `0x0EF499b79839862800F808Ac59B44B1b4c0D7B51` / `0xC2De48F4F4C7d606e480C44a8f1aBAc7805775aD` / `0xC78607Eb3c460Fa7152a5F4f609333621f53b8a0` | `TAKE_VAULT_ADAPTERS_TESTNET=saucerswap_v1=…,saucerswap_v2=…,bonzo=…` |
| RuleModuleFactory with per-take check intervals (module codehash `0x8159…b0f9`, approved) | `0x46c6bdbA6e1D035393ac0915B7e1deE159A45F7F` | `RULE_FACTORY_TESTNET` |
| DeleverageRuleModuleFactory with per-take check intervals (codehash `0x4408…38e7`, approved twice) | `0x6F37336CA5856477414c76c4f2914cfABcD5A6ff` | `DELEVERAGE_RULE_FACTORY_TESTNET` |
| Superseded (fixed 900 s interval; their approvals stay so the modules already registered keep working) | RuleModuleFactory `0xb213729d…2c9B` (codehash `0x1499…7a5d`), DeleverageRuleModuleFactory `0xde0A9074…4F5a` (codehash `0x321b…e824`) | |
| FlashExecutor (`setup()` done, `setVault` + `setFlashExecutor` bound) | `0x5D3C047EE934D2092d52F82BF6370706cF48d56f` | `FLASH_EXECUTOR_TESTNET` |

- Vault owner setup: feeds for native HBAR, WHBAR and aWHBAR (Chainlink HBAR/USD, max age 6 h) and USDC (USDC/USD, 25 h; its testnet heartbeat is about a day); limits HBAR/WHBAR/aWHBAR 500 per tx, 1,000 per day, USDC 50/100; associated with WHBAR, USDC, SAUCE; funded with 200 HBAR. aWHBAR is not an HTS token (association reverts, not needed).
- pashov audit of the vault surface (TakeVault, FlashExecutor, adapters, libraries): 0 high, 8 medium (mostly operator trust: route slippage up to 99.99%, operator-called `deleverage`, unrevocable registered modules). Report hash `sha256:09da7220…cd4ed1e` published as `POLICY_SET` (kind `vault`) on the agent topic `0.0.11722570`, seq 2-3.
- First live take (`0x482ae854…`, SAUCE via saucerswap_v1 through the vault): `openTake` and `vault.execute` settled; rule module `0x7Db6Cf4DfF07Ceea5a1ccde892615C22aF68872B` (HBAR/USD < 0.04 or time ≥ expiry) registered, 5 HBAR reserve sent, `arm()` booked its first HSS schedule.
- HSS (S4): schedule `0.0.11762964` ran at its booked second but the inner call failed with `INSUFFICIENT_PAYER_BALANCE` (4.96 HBAR against 4M gas at 181 tinybars); the keeper's fallback poke re-armed it; after a top-up to 11 HBAR, schedule `0.0.11763183` ran at its booked second (`wait_for_expiry`), `poke()` succeeded from the module's own frame and booked the next one. Charged 2.58 HBAR. CREATE2 module addresses match the prediction on Hedera.
- First live factory ship (take `0xf433fcd9…`): module `0xe22670AE71069091b5BFB703688e3ffbf5C9e70A` deployed, registered, Sourcify `exact_match`. That take is a debugging leftover: `rejected` in the database (its swap failed the mirror-lag simulation), open on the vault with the SAUCE of a manual retry of the same swap; its module has no reserve.
- Found and fixed on the way: mirror-node lag after a live send (executor simulation, rule and schedule read-backs), drawdown kept off-chain when a route token has no vault feed, FlashExecutor `setup()` split from its script, HashScan verification moved to Sourcify's v2 API.
- Per-take check intervals (S4, 2026-12-06 afternoon): the interval is a module parameter (300 s to 30 days, from the take or the profile's `checkIntervalSec`), `MIN_RESERVE` is 8 HBAR, and the installer and the factory fund each new module (gas-limit hold + about 2.6 HBAR per check over the horizon, capped by `RULE_RESERVE_MAX_HBAR`) and arm it. New factories deployed, verified and approved above; changing a live take's interval needs a new module.
- Still open on testnet: SAUCE has no Chainlink feed, so the vault cannot compute a SAUCE route's `minOut`: that route fails at exit (`ExitRouteFailed`) and the take stays open; the owner can `withdraw`. Long takes funded with HBAR can only buy SAUCE, and a short (USDC) needs risk dial 3 and Bonzo borrowing (blocked below).

## 1. Funding

| Action | Unlocks | Gates |
| --- | --- | --- |
| Fund the mainnet operator with a small float only (`0.0.10976106` has 0 HBAR; the testnet operator and borrower are funded) | any mainnet live send | all mainnet |
| Keep the testnet operator funded (about 695 HBAR left on 2026-12-06): the installer and the factory now send each new rule module its reserve from it (8 HBAR minimum: the 4M gas limit held up front plus about 2.6 HBAR per check over the take's horizon, capped by `RULE_RESERVE_MAX_HBAR`, default 25). Modules installed before that (`0x7Db6…872B`, `0xe226…E70A`) need a manual top-up to keep checking themselves | HSS self-booked `poke()` | S4, S7 |
| Mainnet HBAR for LayerZero/CCIP/Axelar messaging fees (about 6-170 HBAR per send) plus the token balance to bridge; testnet CCIP-BnM for CCIP | `npm run bridges` sends | N10 |
| About $25-40 on mainnet: HBAR for gas and Hedera USDC `0.0.456858`; the Polymarket pUSD float lives in the Deposit Wallet | Polymarket orders, float refill | N12 |
| x402: HBAR, or testnet USDC `0.0.429274` with association, on the operator | paid news purchases | N4 |
| Funded payer for the threshold account creation (initial HBAR for holders' fees) | `npm run multisig -- create` live | N8 |
| Second funded non-owner account (the testnet borrower can stand in) | ERC-8004 `giveFeedback` from a non-owner | N5 |

## 2. Accounts, credentials and keys

| Action | Env var / command | Gates |
| --- | --- | --- |
| Add the five testnet contract lines from the top of this file to `.env` (`TAKE_VAULT_TESTNET`, `TAKE_VAULT_ADAPTERS_TESTNET`, `RULE_FACTORY_TESTNET` and `DELEVERAGE_RULE_FACTORY_TESTNET` with the NEW factories, `FLASH_EXECUTOR_TESTNET`): the agent cannot edit `.env`, so until then the API only routes through the vault when started with those variables set | vault routing, rule modules, deleverage, flash | S1, S2, S4, S7, M11 |
| X: done (app keys, bot tokens via `npm run xbot:auth`, `X_POSTING_ENABLED=1`, redirect URI). Live posting still needs `LIVE_TX=1` for the bot process | X bot replies | N1 |
| Optional: `BRAVE_SEARCH_API_KEY` or `TAVILY_API_KEY` for the agents' `web_search` tool (without them it uses Anthropic's server-side search on `ANTHROPIC_API_KEY`) | research tools | harness |
| Pick an x402 facilitator (`X402_FACILITATOR_URL`), a real news endpoint (`X402_NEWS_ENDPOINTS`); for selling a public `AGENT_PUBLIC_URL` and a payee associated with the sell token | paid news, paid evidence feed | N4 |
| Public HTTPS `AGENT_PUBLIC_URL`; `LIVE_TX=1 npm run identity -- register`, then `sync`, `publish` | ERC-8004 registration card and reputation records; Hedera DID issuance for the UAID is documented only | N5 |
| `SKEPTIC_IDENTITY` (or the ERC-8004 id from N5); funded operator and `LIVE_TX=1` for a live `SKEPTIC_HCS_TOPIC_ID` | Skeptic attribution and its own topic | N6 |
| `POLYMARKET_DEPOSIT_WALLET`, `POLYMARKET_SESSION_KEY` (never committed), `POLY_SODAX_ROUTE`, `POLY_POLYGON_ADDRESS` | Polymarket trading and float | N12 |
| Key holders supply their public keys (`multisig create --keys ...`) | threshold vault owner | N8 |
| A wallet-bound SODAX gateway (injected `SodaxGateway`; the default has no wallet); on mainnet, small float only | SODAX intent submission, native limit orders, Polymarket funding route | N3, N12, M3 |
| Destination-chain wallets via `BridgeOptions.remoteSigner`; `BRIDGE_DEST_ADDRESSES` if destinations differ from the operator address | bridge-in and bridge sends | N10 |
| Wire real auth into `resolveUser` (endpoints trust the `userOf` dev-user seam) | per-user pending-decision approvals | S6 |

## 3. Third-party fixes and confirmations

| Item | Gates |
| --- | --- |
| Bonzo testnet: oracle has no asset sources (`UnsupportedAsset()`), incentives controller rejects deposits (`CALLER_NOT_AUTHORIZED`); needs Bonzo or the owner to repoint the oracle at Chainlink's Hedera feeds | live testnet flash/liquidation (M11), vault-owned Bonzo position and deleverage (S7), Bonzo vault adapter (S1) |
| SODAX: confirm intents can be created from a contract (until then SODAX legs stay on the operator account); confirm third-party recipient for Polymarket (open question 11); which hash `getStatus` keys on for limit orders; real solver minimum (the $5 floor is a planning value) | S1, N2, N3, N12 |
| Facilitator supports Hedera fee-payer and HBAR (`0.0.0`) | N4 |
| First live send per bridge protocol to confirm Axelar fee scaling, HTS allowances and CCIP `extraArgs` V2 | N10 |
| Polymarket deposit-wallet signature type POLY_1271; `RedeemPort` and `WithdrawPort` implementations (the Session Key cannot withdraw or redeem) | N12 |
| Chainlink feeds for every token on a committed exit route: testnet has HBAR/USD and USDC/USD (both set on the vault), none for SAUCE | S1, S2, S7 |

## 4. Eligibility and legal

| Action | Gates |
| --- | --- |
| The user's SODAX account must be stock-eligible (open question 9); legal review of `BLOCKED_STOCK_JURISDICTIONS`; the owner wallet signs the `attestationText` per user (`POST /profile/stocks-eligibility`, optionally `STOCKS_OWNER_ADDRESS` to verify) | N2 |
| An eligible, non-geoblocked account for Polymarket (this machine is geoblocked, open question 12) | N12 |
| Check the $5 stock floor against real solver rejections | N2 |

## 5. Human signatures

| Action | Gates |
| --- | --- |
| HashPack: a human with a funded owner account signs a real `ScheduleSign` (the scripted stand-in is `npm run approvals -- sign <id>`, borrower key, only sends with `LIVE_TX=1` and no `--dry`); each threshold key holder signs in their own wallet | N7, N8 |
| Link a wallet on /profile ("Trade from X"): a HashPack (or Kabila, Blade) account on the app's network signs the bind challenge with `hedera_signMessage` over WalletConnect (`WALLETCONNECT_PROJECT_ID` is set). HashPack keeps testnet accounts separately: create or import one first, it shows "No applicable accounts" otherwise. Never signed with a real account yet; threshold-key accounts cannot bind until N8 is in use | N1 |
| Real `ownerSig` verification (HashPack/wallet flow; today presence-only) on memory-diff confirm, profile hard-rule changes | S5, M9 |
| Owner wallet signs pUSD withdrawals and redemptions (`confirmOwnerWithdrawal`) | N12 |
| Current vault owner sends `transferOwnership(<threshold long-zero address>)` from its wallet before the scheduled `acceptOwnership` | N8 |

## 6. Deploy approvals (order matters)

Testnet: done (see the top). Mainnet, in this order:

1. `contracts/script/DeployTakeVault.s.sol` (funded key, `LIVE_TX=1`, `--broadcast --legacy --slow`); set `VAULT_OPERATOR` (or call `setOperator` after); set `TAKE_VAULT_<NETWORK>`. Audit report hash on HCS. (S1)
2. Owner setup on the vault: per-token limits (`setLimits`, via N8 when threshold-owned), feeds (`setFeed`), `setAdapter` per venue, HTS association of the vault, funding, `approveBorrowDelegation`; set `TAKE_VAULT_ADAPTERS_<NETWORK>`. (S1)
3. `DeployRuleModuleFactory.s.sol`; set `RULE_FACTORY_<NETWORK>`; the vault owner runs `approveRuleTemplate(moduleCodehash())` (check with `npm run rules -- hashes --factory <addr> --verify`). For free-form factory output the new code hash needs its own approval. (S2, S3, S4)
4. Flash (Bonzo; testnet only while Bonzo mainnet is paused): `DeployFlashExecutor.s.sol`, then `setup()` with `cast send` (the script cannot run it, see its header) and `setVault(vault)` from the operator, before the owner's `setFlashExecutor(executor)`; `DeployDeleverageRuleModuleFactory.s.sol`; set `DELEVERAGE_RULE_FACTORY_<NETWORK>`; owner calls `approveRuleTemplate` and `approveDeleverageTemplate` for its `moduleCodehash()`, `setFeed` for the debt asset, the collateral asset and the collateral aToken; set `FLASH_EXECUTOR_TESTNET`. (S7, M11)
5. Live ship of a factory module: operator ECDSA key and `LIVE_TX=1` (ship is dry unless the job is not a dry run). (S3)
6. Only then set `LIVE_TX=1` for a single supervised run of `npm run dev`.
