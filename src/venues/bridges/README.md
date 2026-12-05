# Additional bridges: LayerZero V2, Chainlink CCIP, Axelar (N10)

SODAX stays the default bridge (`src/venues/sodax`, USDC in/out for takes). These three adapters exist for **explicit** bridge requests: moving a
bridgeable token out of Hedera to an address we own on another chain (`*_bridge_tool`, `npm run bridges`), and (LayerZero, Axelar) building the
transaction for a bridge-in. Everything is dry-run: the adapters only encode calldata; the executor is the only sender and `LIVE_TX=1` gates it.

All facts below were read on **2026-12-05**, read-only, and are re-checkable with `npm run bridges -- verify --network=mainnet|testnet` and
`LIVE_READ=1 npx vitest run src/venues/bridges`.

## Findings: who is live on Hedera

| Protocol | Hedera mainnet (295) | Hedera testnet (296) | Source |
| --- | --- | --- | --- |
| LayerZero V2 | live, EID **30316** | live, EID **40285** | LayerZero metadata API `metadata.layerzero-api.com/v1/metadata/deployments` (`hedera-mainnet`, `hedera-testnet`); docs.layerzero.network/v2/deployments/chains/hedera |
| Chainlink CCIP | live (Router 1.2.0 interface, CCIP 2.0 lanes), selector `3229138320728879060` | live, selector `222782988166878823` | docs.chain.link/ccip/directory/mainnet/chain/hedera-mainnet; docs.hedera.com/evm/integrations/cross-chain/chainlink-ccip; CCIP API `api.ccip.chain.link/v2/chains/<selector>` |
| Axelar | live (Amplifier chain, ITS 2.1.0, `hedera`) | live | axelar-contract-deployments `axelar-chains-config/info/{mainnet,testnet}.json`; axelar.network/blog/axelar-hedera-integration; Axelarscan `getITSAssets` |

Contract addresses (each was found deployed and not deleted on the matching mirror node by `verify`):

| Contract | Mainnet | Testnet |
| --- | --- | --- |
| LayerZero EndpointV2 | `0x3a73033c0b1407574c76bdbac67f126f6b4a9aa9` (0.0.7195834) | `0xbd672d1562dd32c23b563c989d8140122483631d` (0.0.4339808) |
| LayerZero SendUln302 / ReceiveUln302 / Executor | `0x2367…8312` / `0xc1b6…9821` / `0xa20d…058e` | `0x1707…40f4` / `0xc0c3…6cd0` / `0xe514…110e` |
| CCIP Router | `0x87b400B4d4F5Fe2Fdb6FBEa66C38003ced565b76` (0.0.8272979) | `0x802C5F84eAD128Ff36fD6a3f8a418e339f467Ce4` (0.0.5505171) |
| CCIP fee tokens | native HBAR, WHBAR `0xb1F6…37Ed`, LINK `0x7Ce6bb2Cc2D3Fd45a974Da6a0F29236cb9513a98` | native, WHBAR (same), LINK `0x90a386d59b9A6a4795a011e8f032Fc21ED6FEFb6` |
| Axelar Gateway | `0xe432150cce91c13a887f7D836923d5597adD8E31` (0.0.9295276) | same address (0.0.4867593) |
| Axelar Gas Service | `0x2d5d7d31F671F86C782533cc367F14109a082712` | `0xbE406F0189A0B4cf3A05C286473D23791Dd44Cc6` |
| Axelar ITS | `0xB5FB4BE02232B1bBA4dC8f81dc24C26980dE9e3C` (0.0.9764124) | same address (0.0.6757567) |

### Tokens that can actually move (the registry in `tokens.ts`)

| Protocol | Token (Hedera) | How it was found | Lanes (destination keys) |
| --- | --- | --- | --- |
| LayerZero OFT | **USDT0**, HTS 0.0.10282787, 6 dp, OFT `0xe3119e23fC2371d1E6b01775ba312035425A53d6` (`approvalRequired() == true`, shared decimals 6) | docs.hedera.com/evm/integrations/cross-chain/usdt0; mirror node (symbol `USDT0`, 6 dp); `token()` on the OFT returns the HTS facade | `peers(eid)` is non-zero for Ethereum 30101, Arbitrum 30110, Optimism 30111, Polygon 30109 (also Ink, HyperEVM; Base, Avalanche, BSC, Solana are zero) |
| CCIP | **FRNT** (Frontier Stable Token) `0x5E817F2AbCCB9095585D26c2a3ce234a440574Fc`, 6 dp | CCIP directory + `api.ccip.chain.link/v2/tokens?chainSelector=3229138320728879060` | Ethereum, Arbitrum, Base, OP, Polygon, Avalanche (+ Solana, not supported here) |
| CCIP | **xGold** `0x3FA41d2b29c69F8DA6E2D0bFc4f83C62D6582750`, 18 dp | same | Ethereum |
| CCIP (testnet) | **CCIP-BnM** `0xF8238FD7Dd2bEbEDaa65c3974175d98e6110bEb1`, 18 dp | `api.ccip.chain.link/v2/tokens?chainSelector=222782988166878823` | Sepolia, OP Sepolia, Polygon Amoy |
| Axelar ITS | **SAUCE**, HBARX, BONZO, DOVU, PACK (all in our catalog; Hedera-native, lock/unlock token managers) | Axelarscan `POST /api/getITSAssets`; `tokenManagerAddress(tokenId)` and `registeredTokenAddress(tokenId)` on the ITS contract | SAUCE: Base, Avalanche, BSC, Optimism (+ Solana, no); HBARX/BONZO/DOVU/PACK: Base |
| Axelar ITS | **axlUSDC** (`USDC.axl`, 0.0.10285486, mint/burn, native chain Ethereum; not Circle's USDC) | same | Ethereum |

Not bridgeable with these three: Circle USDC 0.0.456858 (the take funding asset; that is why SODAX stays the default), HBAR, WHBAR. Testnet has no
LayerZero OFT token and no Axelar ITS catalog token (only the test token AXE), so on testnet only the CCIP lane (CCIP-BnM) quotes end to end.

## Units and fees (measured)

- Contracts on Hedera see `msg.value` in **tinybars** (8 dp); JSON-RPC wires use weibars (18 dp). `TxRequest.value` is tinybars everywhere in this repo
  and `src/lib/rpc.ts` converts when it sends. `OFT.quoteSend` and `Router.getFee` answer in tinybars (a USDT0 send to Ethereum quoted
  16,537,836,520 = 165.4 HBAR; CCIP FRNT to Base 611,365,131 = 6.1 HBAR, identical in native and WHBAR).
- LayerZero OApp requires `msg.value == nativeFee` exactly; CCIP native fee is likewise exact; Axelar ITS takes `gasValue == msg.value`. The adapters attach
  the quoted fee unchanged; quote and send must be close in time (`QUOTE_TTL_MS`).
- Axelar's fee API (`POST api.axelarscan.io/gmp/estimateITSFee {sourceChain, destinationChain, event: "InterchainTransfer"}`) answers a bare integer in an
  18-dp wei-style unit (58.4e18 for Hedera -> Ethereum); Axelar's chain config has `gasScalingFactor: 10`, so the tinybar value is `ceil(wei / 10^10)`.
  **[verify]** the scaling on the first live send (an under-paid message shows `insufficient_fee` on Axelarscan and can be topped up).
- Delivery estimates are heuristics (`estimatedSeconds`: LayerZero 5 min, CCIP 10 min / 20 min to Ethereum, Axelar 5 min out); the CCIP lane-latency API returns
  `INSUFFICIENT_DATA` for Hedera lanes today. `npm run bridges -- status <protocol> <hash>` shows the real state.

## Status tracking (public, key-less APIs)

| Protocol | Endpoint | States |
| --- | --- | --- |
| LayerZero | `GET scan.layerzero-api.com/v1/messages/tx/<hash>` (testnet: `scan-testnet.layerzero-api.com`) | `DELIVERED` -> delivered; `FAILED`, `BLOCKED`, `PAYLOAD_STORED`, ... -> failed; else pending; 404 = not indexed yet |
| CCIP | `GET api.ccip.chain.link/v2/messages/<messageId>` or `/messages?sourceTransactionHash=<hash>` | `SUCCESS` / `FAILED` / `PENDING` |
| Axelar | `POST api.axelarscan.io/gmp/searchGMP {txHash \| messageId}` (testnet host `testnet.api.axelarscan.io`) | `executed` / `simplified_status: received` -> delivered; `error` -> failed; `insufficient_fee` stays pending with a hint |

## What is built

- `adapter.ts` generic `VenueAdapter` + `BridgeAdapter` (quote with fee and time, `buildTx` for Hedera -> remote, `buildApproval`, `buildRemoteTx` and `intent` for
  remote -> Hedera, `track`). Actions: `bridge` (out), `bridgeIn` (LayerZero and Axelar only; CCIP has no source-chain router/pool directory here), `quote`.
- Registered as venues `layerzero`, `ccip`, `axelar` (capability matrix: both networks; `VENUE_MIN_DIAL` 1), router tools `layerzero_bridge_tool`,
  `ccip_bridge_tool`, `axelar_bridge_tool` (execute) and `bridge_status_tool` (plan, execute, monitor), `toolNameForStep` entries for the skills/executor.
- Planner: `planBasket(..., { bridgeIn: { via: "layerzero" | "ccip" | "axelar", sender, ... } })` is an explicit request. It only works when the take is funded in the
  bridged token (otherwise `PlanningError`: these bridges do not carry USDC); the step is an `asyncIntent` whose `intent.submit` needs a remote signer.
- Policy (`policy.ts`): `createBridgeDecoders` decode `OFT.send`, `Router.ccipSend` and `ITS.interchainTransfer`; the engine (`PolicyEngineDeps.bridges`) denies at
  postCore unless the destination chain is in the registry and has a lane for the token, the recipient on the destination chain is **our own address**
  (`BRIDGE_DEST_ADDRESSES`, default the operator's EVM address on every EVM chain), no payload (CCIP data, Axelar metadata, LayerZero compose) is attached, the
  token is bridgeable, the amount is within `BRIDGE_MAX_PER_TX_USD`; the Hedera-side refund address is checked against `allowedRecipients`. Bridge-only tokens (USDT0,
  FRNT, xGold, CCIP-BnM, axlUSDC) are added to the policy/tool catalog only (`withBridgeAssets`), never to the planner or thesis catalog.

## BLOCKERS (manual)

- Mainnet funding: HBAR for the messaging fees (6 to 170 HBAR per send, quoted live) and a balance of the token to bridge; a testnet CCIP-BnM balance (CCIP faucet).
- Destination-chain wallets: bridge-in is a transaction signed by the user's wallet on the source chain (`BridgeOptions.remoteSigner`; without one `intent.submit`
  fails with `BridgeSignerRequiredError` carrying the exact transaction). `BRIDGE_DEST_ADDRESSES` must list the destination addresses the owner controls if they
  differ from the operator's EVM address.
- First live send per protocol, to validate: the Axelar fee scaling, HTS allowances to the OFT / router / token manager (approvals are plan preconditions, as for
  SaucerSwap, and there is no automatic approve step yet), CCIP `extraArgs` V2 on a live lane (fee quotes work on all six lanes).
