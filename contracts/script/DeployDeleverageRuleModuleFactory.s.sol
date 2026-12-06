// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Script, console2} from "forge-std/Script.sol";
import {DeleverageRuleModuleFactory} from "../src/rules/DeleverageRuleModuleFactory.sol";

/// @notice Deploys the DeleverageRuleModuleFactory (S7) and prints the code hash the vault owner approves twice. It sends transactions, so it
///         runs only with LIVE_TX=1 and --broadcast (without --broadcast forge only simulates).
///
///   LIVE_TX=1 DEPLOYER_PRIVATE_KEY=0x... forge script script/DeployDeleverageRuleModuleFactory.s.sol \
///     --rpc-url https://testnet.hashio.io/api --broadcast --legacy
///
/// After deployment: (1) `npm run rules -- hashes --factory <address> --verify` checks the chain against the forge artifacts, (2) the vault
/// OWNER calls `approveRuleTemplate(moduleCodehash, true)` and `approveDeleverageTemplate(moduleCodehash, true)`, (3) set
/// DELEVERAGE_RULE_FACTORY_<NETWORK>. Each take's module needs an HBAR reserve (RuleSchedule.MIN_RESERVE) sent to its address.
contract DeployDeleverageRuleModuleFactory is Script {
    function run() external returns (DeleverageRuleModuleFactory factory) {
        require(vm.envOr("LIVE_TX", false), "DeployDeleverageRuleModuleFactory: set LIVE_TX=1 to send transactions");
        uint256 key = vm.envUint("DEPLOYER_PRIVATE_KEY");
        vm.startBroadcast(key);
        factory = new DeleverageRuleModuleFactory();
        vm.stopBroadcast();
        console2.log("DeleverageRuleModuleFactory", address(factory));
        console2.log("implementation", factory.implementation());
        console2.log("moduleCodehash (approve on the vault with approveRuleTemplate and approveDeleverageTemplate):");
        console2.logBytes32(factory.moduleCodehash());
    }
}
