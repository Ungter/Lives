# Handoff

> **Rule:** append to this doc by date and time (New York time), newest entry at the bottom. Under each entry, record what has been done, what decisions have been made, and what the next steps are.

---

## 2026-12-03 22:31 EST

### Done
- Repo initialized and pushed to [github.com/Ungter/Lives](https://github.com/Ungter/Lives) (`main`, first commit `6597771`).
- `PROPOSAL.md` and `Living-Takes-Proposal.pdf` at Draft v0.2 (build scripts in `pdf/`, gitignored).
- `env.example` for the must-have prototype; `.env` filled in by the user (gitignored).
- `npm run setup:hcs` created the agent HCS topic on testnet: `0.0.11722570`, message #1 is the `IDENTITY` record.
- `npm run doctor` readiness check added (`scripts/setup/doctor.ts`, commit `a1c8ca2`): 29 ok, 0 failing, 1 warning.
- Local tooling: Postgres `lives-pg` container (`pgvector/pgvector:pg17`, `vector` 0.8.7, persistent volume, auto-restart); Halmos 0.3.3 (uv); Foundry forge 1.10.1, with `%USERPROFILE%\.foundry\bin` added to the user `PATH` (new terminals only).

**Confirmed working:**
- Testnet operator `0.0.11706336` (999 HBAR) and borrower `0.0.11706354` (1,000 HBAR): ECDSA, keys match.
- Mainnet operator `0.0.10976106`: key matches, 0 HBAR (unfunded on purpose).
- All three accounts have unlimited auto-association, so no manual token associations are needed.
- Testnet SaucerSwap V1 router `0.0.19264`, V2 SwapRouter `0.0.1414040`, QuoterV2 `0.0.1390002`.
- Testnet tokens: WHBAR `0.0.15058` (8 dp), SAUCE `0.0.1183558` (6 dp), USDC `0.0.5449` (6 dp; the USDC Bonzo uses).
- Bonzo testnet LendingPool `0.0.4999355`, AddressesProvider `0.0.4999346`, DataProvider `0.0.4999382`: pool not paused, 6 reserves.
- Mainnet USDC `0.0.456858` (6 dp).
- Anthropic key valid; `claude-sonnet-5-5` and `claude-haiku-5-5` available.
- OpenRouter key valid; `google/gemini-embedding-2` returns 1,536 dimensions.
- SODAX and Pyth keys set (not validated yet).

### Decisions
- Project: Living Takes, targeting the Hedera "Smartest DeFi Agent" track; scope is the must-haves M1–M11 in `PROPOSAL.md` §12.
- Flash executor (leverage loop, deleverage, collateral swap, liquidation + monitor) is a must-have (M11), on Bonzo testnet.
- Halmos verifies the vault, rule primitives, generated rule modules and flash executor; fast-check covers off-chain logic. Bend2 is not used.
- No on-chain Pyth on Hedera (unsupported since Aug 26, 2026): Chainlink + Supra on-chain, Pyth off-chain via Hermes.
- Polymarket via SODAX is a nice-to-have (N12); Predera is not integrated.
- Models: agent `claude-sonnet-5-5` at medium effort; mention/summary agent `claude-haiku-5-5` at high effort.
- Embeddings: Gemini Embedding 2 via OpenRouter at 1,536 dimensions.
- Mainnet is funded last, with roughly $25–40, only when the SODAX legs are built.

### Next steps
1. Seed Bonzo testnet reserves (wrap HBAR → WHBAR → deposit; also USDC).
2. Open the borrower's max-LTV position so the liquidation monitor has a target.
3. Scaffold the agent services and install the must-have packages (Hedera Agent Kit v4, AI SDK, Bonzo plugin, SODAX SDK, viem, Hermes client, pg/pgvector/pg-boss, Next.js, React Flow).
4. Start the flash executor contracts and Halmos tests (M11).
5. Validate the SODAX and Pyth keys on first use; resolve the Stader HBARX testnet **[verify]**.
6. Fund the mainnet account when the SODAX legs are ready.
