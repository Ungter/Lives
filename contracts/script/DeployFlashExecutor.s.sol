// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Script, console2} from "forge-std/Script.sol";
import {FlashExecutor} from "../src/FlashExecutor.sol";
import {ILendingPoolAddressesProvider} from "../src/interfaces/ILendingPoolAddressesProvider.sol";
import {IUniswapV2Router02} from "../src/interfaces/IUniswapV2Router02.sol";

/// @notice Deploys FlashExecutor on Hedera testnet. It sends
///         transactions, so it runs only when a human sets LIVE_TX=1 and passes --broadcast (without --broadcast forge only simulates).
///
///   LIVE_TX=1 DEPLOYER_PRIVATE_KEY=0x... forge script script/DeployFlashExecutor.s.sol \
///     --rpc-url https://testnet.hashio.io/api --broadcast --legacy
///
/// Environment (all optional; defaults are Bonzo testnet and SaucerSwap V1 testnet):
///   BONZO_ADDRESSES_PROVIDER  AddressesProvider, default 0x873575d4AeeBe015AcF3BB17AAa9DD248cc76D68 (0.0.4999346)
///   SAUCERSWAP_V1_ROUTER      router, default 0.0.19264 = 0x...4b40
///   FLASH_OPERATOR            operator EOA that owns positions, default the deployer
///   DEPLOYER_PRIVATE_KEY      required; never printed
///
/// The deployer must be funded with HBAR for contract creation and must be the operator (or run setOperator afterwards).
/// `setup()` associates the executor with every reserve token through the HTS precompile, so the operator calls it in a second step:
/// forge runs a script's body locally first, and the HTS precompile (0x167) has no EVM code there, so `setup()` cannot run inside the
/// script. After the deploy:
///   cast send <FlashExecutor> "setup()" --private-key $DEPLOYER_PRIVATE_KEY --rpc-url https://testnet.hashio.io/api --legacy --gas-limit 6000000
contract DeployFlashExecutor is Script {
    address internal constant DEFAULT_PROVIDER = 0x873575d4AeeBe015AcF3BB17AAa9DD248cc76D68;
    address internal constant DEFAULT_ROUTER = 0x0000000000000000000000000000000000004b40;

    function run() external returns (FlashExecutor executor) {
        require(vm.envOr("LIVE_TX", false), "DeployFlashExecutor: set LIVE_TX=1 to send transactions");
        uint256 key = vm.envUint("DEPLOYER_PRIVATE_KEY");
        address deployer = vm.addr(key);
        address provider = vm.envOr("BONZO_ADDRESSES_PROVIDER", DEFAULT_PROVIDER);
        address router = vm.envOr("SAUCERSWAP_V1_ROUTER", DEFAULT_ROUTER);
        address operator = vm.envOr("FLASH_OPERATOR", deployer);
        require(operator == deployer, "DeployFlashExecutor: the deployer must be the operator so it can call setup()");

        vm.startBroadcast(key);
        executor = new FlashExecutor(ILendingPoolAddressesProvider(provider), IUniswapV2Router02(router), operator);
        vm.stopBroadcast();

        console2.log("FlashExecutor", address(executor));
        console2.log("LendingPool", address(executor.LENDING_POOL()));
        console2.log("Next: the operator calls setup() on the executor (cast send <FlashExecutor> \"setup()\"), outside forge script");
    }
}
