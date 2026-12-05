// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Script, console2} from "forge-std/Script.sol";
import {RuleModuleFactory} from "../src/rules/RuleModuleFactory.sol";

/// @notice Deploys the RuleModuleFactory (PROPOSAL 6.8) and prints the code hash the vault owner has to approve. WRITTEN, NOT EXECUTED: it
///         sends transactions, so it runs only when a human sets LIVE_TX=1 and passes --broadcast (without --broadcast forge only simulates).
///
///   LIVE_TX=1 DEPLOYER_PRIVATE_KEY=0x... forge script script/DeployRuleModuleFactory.s.sol \
///     --rpc-url https://testnet.hashio.io/api --broadcast --legacy
///
/// After deployment: (1) `npm run rules -- hashes --factory <address> --verify` reads the chain and checks the factory and its reference
/// module against the forge artifacts, (2) the vault OWNER calls `approveRuleTemplate(moduleCodehash, true)` once, (3) set RULE_FACTORY_<NETWORK>.
/// Whether Hedera creates the reference module (made in the factory's constructor) at the standard nonce-1 address is a [verify] item:
/// always use the `implementation()` the script prints, not a prediction. Modules are full contracts (S4: HSS schedules are booked from the
/// module's own frame, so no EIP-1167 proxies); each take's module needs an HBAR reserve (RuleSchedule.MIN_RESERVE) sent to its address.
contract DeployRuleModuleFactory is Script {
    function run() external returns (RuleModuleFactory factory) {
        require(vm.envOr("LIVE_TX", false), "DeployRuleModuleFactory: set LIVE_TX=1 to send transactions");
        uint256 key = vm.envUint("DEPLOYER_PRIVATE_KEY");
        vm.startBroadcast(key);
        factory = new RuleModuleFactory();
        vm.stopBroadcast();
        console2.log("RuleModuleFactory", address(factory));
        console2.log("implementation", factory.implementation());
        console2.log("moduleCodehash (approve on the vault):");
        console2.logBytes32(factory.moduleCodehash());
    }
}
