// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Script, console2} from "forge-std/Script.sol";
import {TakeVault} from "../src/TakeVault.sol";
import {SaucerSwapV1Adapter} from "../src/adapters/SaucerSwapV1Adapter.sol";
import {SaucerSwapV2Adapter} from "../src/adapters/SaucerSwapV2Adapter.sol";
import {StaderAdapter} from "../src/adapters/StaderAdapter.sol";
import {BonzoAdapter} from "../src/adapters/BonzoAdapter.sol";
import {IUniswapV2Router02} from "../src/interfaces/IUniswapV2Router02.sol";
import {ISwapRouterV2} from "../src/interfaces/ISwapRouterV2.sol";
import {IStaderStaking, IStaderUndelegation} from "../src/interfaces/IStader.sol";
import {ILendingPool} from "../src/interfaces/ILendingPool.sol";
import {ILendingPoolAddressesProvider} from "../src/interfaces/ILendingPoolAddressesProvider.sol";

/// @notice Deploys a TakeVault and its adapters (PROPOSAL 6.7). WRITTEN, NOT EXECUTED: it sends transactions, so it runs only when a human
///         sets LIVE_TX=1 and passes --broadcast (without --broadcast forge only simulates).
///
///   LIVE_TX=1 DEPLOYER_PRIVATE_KEY=0x... forge script script/DeployTakeVault.s.sol \
///     --rpc-url https://testnet.hashio.io/api --broadcast --legacy
///
/// Environment (all optional except the key; defaults are Hedera testnet):
///   VAULT_OWNER            the user's account, default the deployer. When it is not the deployer, the deployer cannot allowlist the
///                          adapters: the owner must call setAdapter, setLimits and setFeed afterwards (the script prints what to do).
///   VAULT_OPERATOR         the agent's EVM address, default none (set it later with setOperator)
///   SAUCERSWAP_V1_ROUTER   default 0.0.19264 (testnet)       WHBAR            default 0.0.15058 (testnet)
///   SAUCERSWAP_V2_ROUTER   default 0.0.1414040 (testnet)
///   BONZO_ADDRESSES_PROVIDER  default Bonzo testnet; set to 0x0 to skip the Bonzo adapter
///   STADER_STAKING, STADER_UNDELEGATION, HBARX   when STADER_STAKING is set, deploys the single-tenant Stader adapter (mainnet only)
/// After deployment: the owner sets limits per token (a token with no limit cannot be spent), Chainlink feeds (setFeed) for every token of a
/// committed exit route, associates tokens, funds the vault (HTS transfer or HBAR) and, for Bonzo borrows, approveBorrowDelegation.
/// Never put a private key in a file: pass DEPLOYER_PRIVATE_KEY in the environment of the one command.
contract DeployTakeVault is Script {
    address internal constant DEFAULT_V1_ROUTER = 0x0000000000000000000000000000000000004b40;
    address internal constant DEFAULT_V2_ROUTER = 0x0000000000000000000000000000000000159398;
    address internal constant DEFAULT_WHBAR = 0x0000000000000000000000000000000000003aD2;
    address internal constant DEFAULT_BONZO_PROVIDER = 0x873575d4AeeBe015AcF3BB17AAa9DD248cc76D68;

    struct Deployed {
        TakeVault vault;
        SaucerSwapV1Adapter v1;
        SaucerSwapV2Adapter v2;
        BonzoAdapter bonzo;
        StaderAdapter stader;
    }

    function run() external returns (Deployed memory d) {
        require(vm.envOr("LIVE_TX", false), "DeployTakeVault: set LIVE_TX=1 to send transactions");
        uint256 key = vm.envUint("DEPLOYER_PRIVATE_KEY");
        address deployer = vm.addr(key);
        address owner = vm.envOr("VAULT_OWNER", deployer);
        address operator = vm.envOr("VAULT_OPERATOR", address(0));

        vm.startBroadcast(key);
        // The deployer is the owner during setup so the adapters can be allowlisted in the same run; ownership moves in two steps.
        d.vault = new TakeVault(deployer, operator);
        d.v1 = new SaucerSwapV1Adapter(IUniswapV2Router02(vm.envOr("SAUCERSWAP_V1_ROUTER", DEFAULT_V1_ROUTER)), vm.envOr("WHBAR", DEFAULT_WHBAR));
        d.v2 = new SaucerSwapV2Adapter(ISwapRouterV2(vm.envOr("SAUCERSWAP_V2_ROUTER", DEFAULT_V2_ROUTER)));
        d.vault.setAdapter(address(d.v1), true);
        d.vault.setAdapter(address(d.v2), true);

        address provider = vm.envOr("BONZO_ADDRESSES_PROVIDER", DEFAULT_BONZO_PROVIDER);
        if (provider != address(0)) {
            d.bonzo = new BonzoAdapter(ILendingPool(ILendingPoolAddressesProvider(provider).getLendingPool()));
            d.vault.setAdapter(address(d.bonzo), true);
        }
        address staking = vm.envOr("STADER_STAKING", address(0));
        if (staking != address(0)) {
            d.stader = new StaderAdapter(IStaderStaking(staking), IStaderUndelegation(vm.envAddress("STADER_UNDELEGATION")), vm.envAddress("HBARX"), address(d.vault));
            d.vault.setAdapter(address(d.stader), true);
        }
        if (owner != deployer) d.vault.transferOwnership(owner);
        vm.stopBroadcast();

        console2.log("TakeVault", address(d.vault));
        console2.log("SaucerSwapV1Adapter", address(d.v1));
        console2.log("SaucerSwapV2Adapter", address(d.v2));
        if (address(d.bonzo) != address(0)) console2.log("BonzoAdapter", address(d.bonzo));
        if (address(d.stader) != address(0)) console2.log("StaderAdapter", address(d.stader));
        if (owner != deployer) console2.log("Ownership offered to", owner, "- it must call acceptOwnership()");
        console2.log("Set TAKE_VAULT_<NETWORK> and TAKE_VAULT_ADAPTERS_<NETWORK> (venue=address pairs) in .env");
    }
}
