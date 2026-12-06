# Manual blockers

Everything below needs a human (funding, accounts, credentials, eligibility, signatures, deploy approval). The code for each item is built and tested with mocks, a local anvil fork or dry-run; `LIVE_TX` stays `0` until the relevant step is done. Feature IDs: M11 (flash), S1-S7 (should), N1-N12 (nice), see [PROPOSAL.md](../PROPOSAL.md) section 12 and the [README](../README.md) status table.

## In progress (2026-12-06, mainnet)

Being worked on now (see handoff.md): SODAX submission with the mainnet operator's wallet (gateway + one live test intent), mainnet TakeVault/adapters/rule factory deployment and owner setup, a mainnet dry-run take and HCS agent topic, bridge fee quotes, an x402 facilitator for Hedera, and answers to the SODAX open questions. Rows below change once these land.

## Testnet deployment (reference)

Owner and operator of every contract below: the testnet operator `0.0.11706336` (`0x1178f263b564927705cCdB1eAB9966f7CA9B8a99`). All are verified on Sourcify (HashScan shows them).

| Contract | Address | Env |
| --- | --- | --- |
| TakeVault | `0x54c09549ED92Cc15919164Cd5C3d518Fe0DB8ff5` | `TAKE_VAULT_TESTNET` |
| SaucerSwapV1Adapter / V2Adapter / BonzoAdapter | `0x0EF499b79839862800F808Ac59B44B1b4c0D7B51` / `0xC2De48F4F4C7d606e480C44a8f1aBAc7805775aD` / `0xC78607Eb3c460Fa7152a5F4f609333621f53b8a0` | `TAKE_VAULT_ADAPTERS_TESTNET=saucerswap_v1=…,saucerswap_v2=…,bonzo=…` |
| RuleModuleFactory with per-take check intervals (module codehash `0x8159…b0f9`, approved) | `0x46c6bdbA6e1D035393ac0915B7e1deE159A45F7F` | `RULE_FACTORY_TESTNET` |
| DeleverageRuleModuleFactory with per-take check intervals (codehash `0x4408…38e7`, approved twice) | `0x6F37336CA5856477414c76c4f2914cfABcD5A6ff` | `DELEVERAGE_RULE_FACTORY_TESTNET` |
| Superseded (fixed 900 s interval; their approvals stay so the modules already registered keep working) | RuleModuleFactory `0xb213729d…2c9B` (codehash `0x1499…7a5d`), DeleverageRuleModuleFactory `0xde0A9074…4F5a` (codehash `0x321b…e824`) | |
| FlashExecutor (`setup()` done, `setVault` + `setFlashExecutor` bound) | `0x5D3C047EE934D2092d52F82BF6370706cF48d56f` | `FLASH_EXECUTOR_TESTNET` |

## 1. Funding

| Action | Unlocks | Gates |
| --- | --- | --- |
| Keep the testnet operator funded (about 695 HBAR left on 2026-12-06): the installer and the factory now send each new rule module its reserve from it (8 HBAR minimum: the 4M gas limit held up front plus about 2.6 HBAR per check over the take's horizon, capped by `RULE_RESERVE_MAX_HBAR`, default 25). Modules installed before that (`0x7Db6…872B`, `0xe226…E70A`) need a manual top-up to keep checking themselves | HSS self-booked `poke()` | S4, S7 |
| The token balance to bridge on mainnet (the operator `0.0.10976106` holds about 640 HBAR for messaging fees of about 6-170 HBAR per send, no tokens yet); testnet CCIP-BnM for CCIP | `npm run bridges` sends | N10 |
| Hedera USDC `0.0.456858` on the mainnet operator for the Polymarket float (swap part of its HBAR); the pUSD float lives in the Deposit Wallet | Polymarket orders, float refill | N12 |
| x402: HBAR, or testnet USDC `0.0.429274` with association, on the operator | paid news purchases | N4 |
| Funded payer for the threshold account creation (initial HBAR for holders' fees) | `npm run multisig -- create` live | N8 |
| Second funded non-owner account (the testnet borrower can stand in) | ERC-8004 `giveFeedback` from a non-owner | N5 |

## 2. Accounts, credentials and keys

| Action | Env var / command | Gates |
| --- | --- | --- |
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
| Chainlink feeds for every token on a committed exit route: testnet has HBAR/USD and USDC/USD (both set on the vault), none for SAUCE, so a SAUCE route fails at exit (`ExitRouteFailed`, the owner can `withdraw`); HBAR-funded long takes on testnet can only buy SAUCE | S1, S2, S7 |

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
| Real `ownerSig` verification on memory-diff confirm and profile hard-rule changes: the API still only checks that an `ownerSig` is present; verifying it against the owner's linked wallet key (as the wallet link already does) is not built | S5, M9 |
| Owner wallet signs pUSD withdrawals and redemptions (`confirmOwnerWithdrawal`) | N12 |
| Current vault owner sends `transferOwnership(<threshold long-zero address>)` from its wallet before the scheduled `acceptOwnership` | N8 |

## 6. Deploy approvals (order matters)

Mainnet, in this order:

1. `contracts/script/DeployTakeVault.s.sol` (funded key, `LIVE_TX=1`, `--broadcast --legacy --slow`); set `VAULT_OPERATOR` (or call `setOperator` after); set `TAKE_VAULT_<NETWORK>`. Audit report hash on HCS. (S1)
2. Owner setup on the vault: per-token limits (`setLimits`, via N8 when threshold-owned), feeds (`setFeed`), `setAdapter` per venue, HTS association of the vault, funding, `approveBorrowDelegation`; set `TAKE_VAULT_ADAPTERS_<NETWORK>`. (S1)
3. `DeployRuleModuleFactory.s.sol`; set `RULE_FACTORY_<NETWORK>`; the vault owner runs `approveRuleTemplate(moduleCodehash())` (check with `npm run rules -- hashes --factory <addr> --verify`). For free-form factory output the new code hash needs its own approval. (S2, S3, S4)
4. Flash (Bonzo; testnet only while Bonzo mainnet is paused): `DeployFlashExecutor.s.sol`, then `setup()` with `cast send` (the script cannot run it, see its header) and `setVault(vault)` from the operator, before the owner's `setFlashExecutor(executor)`; `DeployDeleverageRuleModuleFactory.s.sol`; set `DELEVERAGE_RULE_FACTORY_<NETWORK>`; owner calls `approveRuleTemplate` and `approveDeleverageTemplate` for its `moduleCodehash()`, `setFeed` for the debt asset, the collateral asset and the collateral aToken; set `FLASH_EXECUTOR_TESTNET`. (S7, M11)
5. Live ship of a factory module: operator ECDSA key and `LIVE_TX=1` (ship is dry unless the job is not a dry run). (S3)
6. Only then set `LIVE_TX=1` for a single supervised run of `npm run dev`.
