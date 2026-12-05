# Manual blockers

Everything below needs a human (funding, accounts, credentials, eligibility, signatures, deploy approval). The code for each item is built and tested with mocks, a local anvil fork or dry-run; `LIVE_TX` stays `0` until the relevant step is done. Feature IDs: M11 (flash), S1-S7 (should), N1-N12 (nice), see [PROPOSAL.md](../PROPOSAL.md) section 12 and the [README](../README.md) status table.

## 1. Funding

| Action | Unlocks | Gates |
| --- | --- | --- |
| Fund the testnet operator (HBAR) and keep `LIVE_TX=1` for one run at a time; fund the mainnet operator with a small float only | any live send: executor, HCS, vault calls, flash runs | all |
| Send HBAR to each rule module's address (reserve for self-scheduling, `MIN_RESERVE` 2 HBAR; `reclaim()` returns it) | HSS self-booked `poke()` | S4, S7 |
| Mainnet HBAR for LayerZero/CCIP/Axelar messaging fees (about 6-170 HBAR per send) plus the token balance to bridge; testnet CCIP-BnM for CCIP | `npm run bridges` sends | N10 |
| About $25-40 on mainnet: HBAR for gas and Hedera USDC `0.0.456858`; the Polymarket pUSD float lives in the Deposit Wallet | Polymarket orders, float refill | N12 |
| x402: HBAR, or testnet USDC `0.0.429274` with association, on the operator | paid news purchases | N4 |
| Funded payer for the threshold account creation (initial HBAR for holders' fees) | `npm run multisig -- create` live | N8 |
| Second funded non-owner account (the testnet borrower can stand in) | ERC-8004 `giveFeedback` from a non-owner | N5 |

## 2. Accounts, credentials and keys

| Action | Env var / command | Gates |
| --- | --- | --- |
| `OPENROUTER_API_KEY` (embeddings) | applying consolidated memory writes (S5), hybrid retrieval | S5, M9 |
| `ANTHROPIC_API_KEY` and a token budget (needs bash and awk, Git for Windows, for the auditor skill) | free-form factory generation, `FACTORY_AUDIT=1`; model calls generally | S3 |
| X developer account (pay-per-use credits): `X_BEARER_TOKEN`, `X_BOT_USER_ID`, `X_CLIENT_ID`, `X_CLIENT_SECRET`; complete OAuth 2.0 (`tweet.read tweet.write users.read offline.access`) for `X_USER_ACCESS_TOKEN`, `X_USER_REFRESH_TOKEN`; register the redirect URI as `X_REDIRECT_URI`; then `X_POSTING_ENABLED=1` and `LIVE_TX=1` | X bot polling and replies | N1 |
| Pick an x402 facilitator (`X402_FACILITATOR_URL`), a real news endpoint (`X402_NEWS_ENDPOINTS`); for selling a public `AGENT_PUBLIC_URL` and a payee associated with the sell token | paid news, paid evidence feed | N4 |
| Public HTTPS `AGENT_PUBLIC_URL`; `LIVE_TX=1 npm run identity -- register`, then `sync`, `publish` | ERC-8004 registration card and reputation records; Hedera DID issuance for the UAID is documented only | N5 |
| `SKEPTIC_IDENTITY` (or the ERC-8004 id from N5); funded operator and `LIVE_TX=1` for a live `SKEPTIC_HCS_TOPIC_ID` | Skeptic attribution and its own topic | N6 |
| `HCS_AGENT_TOPIC_ID` (`npm run setup:hcs`), operator credentials, `LIVE_TX=1` | live `MEMORY_DIFF`, `SKILL_SAVED`, `SCHEDULE_ARMED` and other agent-topic publishing | S4, S5, N9, N5 |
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
| Hedera Schedule Service testnet run: a schedule booked from the module's own frame executes; gas is charged for use not limit; real booking and deployment fees; whether `MIN_RESERVE` is right; CREATE2 behaviour on Hedera | S2, S4 |
| HashScan verifier accepts the Sourcify request the factory builds (never sent) | S3 |
| Facilitator supports Hedera fee-payer and HBAR (`0.0.0`) | N4 |
| First live send per bridge protocol to confirm Axelar fee scaling, HTS allowances and CCIP `extraArgs` V2 | N10 |
| Polymarket deposit-wallet signature type POLY_1271; `RedeemPort` and `WithdrawPort` implementations (the Session Key cannot withdraw or redeem) | N12 |
| Chainlink feeds for every token on a committed exit route (testnet only has HBAR/USD and USDC/USD); owner `setFeed` per token | S1, S2, S7 |
| Adapter HTS behaviour (association, transfers) on a real network (tested on the fork only) | S1 |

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
| HashPack `signMessages` signature format check for handle binding; threshold-key accounts cannot bind a wallet until N8 is in use | N1 |
| Real `ownerSig` verification (HashPack/wallet flow; today presence-only) on memory-diff confirm, profile hard-rule changes | S5, M9 |
| Owner wallet signs pUSD withdrawals and redemptions (`confirmOwnerWithdrawal`) | N12 |
| Current vault owner sends `transferOwnership(<threshold long-zero address>)` from its wallet before the scheduled `acceptOwnership` | N8 |

## 6. Deploy approvals (order matters)

1. `contracts/script/DeployTakeVault.s.sol` (funded key, `LIVE_TX=1`, `--broadcast`); set `TAKE_VAULT_<NETWORK>`. Run the pashov audit first and put the report hash on HCS. (S1)
2. Owner setup on the vault: per-token limits (`setLimits`, via N8 when threshold-owned), feeds (`setFeed`), `setAdapter` per venue, HTS association of the vault, funding, `approveBorrowDelegation`; set `TAKE_VAULT_ADAPTERS_<NETWORK>`. (S1)
3. `DeployRuleModuleFactory.s.sol`; set `RULE_FACTORY_<NETWORK>`; the vault owner runs `approveRuleTemplate(moduleCodehash())` (check with `npm run rules -- hashes --factory <addr> --verify`). For free-form factory output the new code hash needs its own approval. (S2, S3, S4)
4. Deploy `FlashExecutor` and call `setVault(vault)` from the operator; deploy the deleverage factory; set `DELEVERAGE_RULE_FACTORY_<NETWORK>`; owner calls `setFlashExecutor(executor)`, `approveRuleTemplate` and `approveDeleverageTemplate` for its `moduleCodehash()`, `setFeed` for the debt asset, the collateral asset and the collateral aToken; set `FLASH_EXECUTOR_TESTNET`. (S7, M11)
5. Live ship of a factory module: operator ECDSA key and `LIVE_TX=1` (ship is dry unless the job is not a dry run). (S3)
6. Only then set `LIVE_TX=1` for a single supervised run of `npm run dev`.
