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

    event ModuleCreated(bytes32 indexed takeId, address indexed vault, address indexed module, bytes32 paramsHash);

    error CreateFailed();

    constructor() {
        implementation = address(new DeleverageRuleModule(address(this)));
    }

    function moduleCodehash() public view returns (bytes32) {
        return implementation.codehash;
    }

    function paramsHashOf(address vault, bytes32 takeId, Node[] calldata nodes) public pure returns (bytes32) {
        return keccak256(abi.encode(vault, takeId, nodes));
    }

    function predict(address vault, bytes32 takeId, Node[] calldata nodes) public view returns (address) {
        return _predict(paramsHashOf(vault, takeId, nodes));
    }

    function create(address vault, bytes32 takeId, Node[] calldata nodes) external returns (address module) {
        bytes32 salt = paramsHashOf(vault, takeId, nodes);
        module = _predict(salt);
        if (module.code.length != 0) return module;
        address deployed = address(new DeleverageRuleModule{salt: salt}(address(this)));
        if (deployed != module) revert CreateFailed();
        RuleModule(payable(module)).initialize(vault, takeId, nodes);
        emit ModuleCreated(takeId, vault, module, salt);
    }

    function _predict(bytes32 salt) internal view returns (address) {
        bytes32 initCodeHash = keccak256(abi.encodePacked(type(DeleverageRuleModule).creationCode, abi.encode(address(this))));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, initCodeHash)))));
    }
}
