// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {DeleverageRuleModule} from "./DeleverageRuleModule.sol";
import {RuleModule} from "./RuleModule.sol";
import {Node} from "./RuleTypes.sol";

/// @title DeleverageRuleModuleFactory
/// @notice `RuleModuleFactory` for the S7 variant: full contracts (CREATE2, one code hash for every module of this factory), initialized in
///         the same transaction, deterministic per composition. Its `moduleCodehash()` is what the owner approves on the vault, twice:
///         `approveRuleTemplate` (registration) and `approveDeleverageTemplate` (permission to call `vault.deleverage`).
contract DeleverageRuleModuleFactory {
    /// @notice A reference module built in the constructor, never initialized (its code hash is the approved one).
    address public immutable implementation;

    event ModuleCreated(bytes32 indexed takeId, address indexed vault, address indexed module, bytes32 paramsHash, uint32 pokeInterval);

    error CreateFailed();

    constructor() {
        implementation = address(new DeleverageRuleModule(address(this)));
    }

    function moduleCodehash() public view returns (bytes32) {
        return implementation.codehash;
    }

    /// @notice keccak256(abi.encode(vault, takeId, nodes, pokeInterval)): the module's `paramsHash` and CREATE2 salt (the check interval
    ///         is part of the module's identity; it is storage, so the code hash stays the same for every composition).
    function paramsHashOf(address vault, bytes32 takeId, Node[] calldata nodes, uint32 pokeInterval) public pure returns (bytes32) {
        return keccak256(abi.encode(vault, takeId, nodes, pokeInterval));
    }

    function predict(address vault, bytes32 takeId, Node[] calldata nodes, uint32 pokeInterval) public view returns (address) {
        return _predict(paramsHashOf(vault, takeId, nodes, pokeInterval));
    }

    /// @notice Deploys and initializes the module (reverts `RuleModule.BadPokeInterval` outside MIN_POKE_INTERVAL..MAX_POKE_INTERVAL), or
    ///         returns the one already deployed for the same composition.
    function create(address vault, bytes32 takeId, Node[] calldata nodes, uint32 pokeInterval) external returns (address module) {
        bytes32 salt = paramsHashOf(vault, takeId, nodes, pokeInterval);
        module = _predict(salt);
        if (module.code.length != 0) return module;
        address deployed = address(new DeleverageRuleModule{salt: salt}(address(this)));
        if (deployed != module) revert CreateFailed();
        RuleModule(payable(module)).initialize(vault, takeId, nodes, pokeInterval);
        emit ModuleCreated(takeId, vault, module, salt, pokeInterval);
    }

    function _predict(bytes32 salt) internal view returns (address) {
        bytes32 initCodeHash = keccak256(abi.encodePacked(type(DeleverageRuleModule).creationCode, abi.encode(address(this))));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, initCodeHash)))));
    }
}
