// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {RuleModule} from "./RuleModule.sol";
import {Node} from "./RuleTypes.sol";

/// @title RuleModuleFactory
/// @notice Deploys rule modules as full contracts (CREATE2), not as EIP-1167 minimal proxies. S2 used clones; S4 cannot: a module books its
///         own HSS schedules (RuleSchedule) and a schedule booked from a DELEGATECALL frame, which is where a proxy runs the implementation's
///         code, fails at execution with INVALID_PAYER_SIGNATURE on testnet (hiero-ledger/hiero-consensus-node#27263). Every module is built
///         from the same creation code with the same constructor argument (this factory), so all of them share one runtime code and one
///         code hash: the owner approves `moduleCodehash()` on the vault once (`approveRuleTemplate`) and every composition then registers
///         without a new approval. Deployment is permissionless and deterministic (CREATE2, salt = the composition's `paramsHash`,
///         which covers the vault, the take, the nodes and the module's check interval `pokeInterval`), initialization happens in the same
///         transaction, and re-creating an existing composition returns the existing module. The interval is storage written by
///         `initialize`, so it changes the address but never the code hash.
///
/// Cost: a full deployment per take instead of 45 bytes (a ~10 KB contract: tens of thousands of gas per code byte on any EVM, billed as a
///         child contract creation on Hedera) is the price of a working self-schedule. The code size stays below the 24 KB contract limit
///         (checked by `forge build --sizes`).
///
/// Hedera: CREATE2 is standard EVM and available; the first deployment on testnet is a **[verify]** item (nothing here has been deployed).
contract RuleModuleFactory {
    /// @notice A reference `RuleModule` built in the constructor, never initialized. It exists so the approved code hash can be read from
    ///         the chain (`moduleCodehash`); every module made here has exactly its code (the FACTORY immutable is this contract for both).
    address public immutable implementation;

    event ModuleCreated(bytes32 indexed takeId, address indexed vault, address indexed module, bytes32 paramsHash, uint32 pokeInterval);

    error CreateFailed();

    constructor() {
        implementation = address(new RuleModule(address(this)));
    }

    /// @notice The code hash to approve on a vault: `extcodehash` of the reference module, identical for every module made here.
    function moduleCodehash() public view returns (bytes32) {
        return implementation.codehash;
    }

    /// @notice Alias of `moduleCodehash` (the name S2 used, kept for callers written against it).
    function cloneCodehash() external view returns (bytes32) {
        return moduleCodehash();
    }

    /// @notice keccak256(abi.encode(vault, takeId, nodes, pokeInterval)): the module's `paramsHash` and its CREATE2 salt, so the check
    ///         interval is part of the module's identity (same rule, another interval: another module).
    function paramsHashOf(address vault, bytes32 takeId, Node[] calldata nodes, uint32 pokeInterval) public pure returns (bytes32) {
        return keccak256(abi.encode(vault, takeId, nodes, pokeInterval));
    }

    /// @notice The address `create` will use (or has used) for this composition.
    function predict(address vault, bytes32 takeId, Node[] calldata nodes, uint32 pokeInterval) public view returns (address) {
        return _predict(paramsHashOf(vault, takeId, nodes, pokeInterval));
    }

    /// @notice Deploys and initializes the module for `takeId` on `vault`, checking itself every `pokeInterval` seconds, or returns the one
    ///         already deployed for the same composition. Reverts (`RuleModule.BadPokeInterval`) outside MIN_POKE_INTERVAL..MAX_POKE_INTERVAL.
    function create(address vault, bytes32 takeId, Node[] calldata nodes, uint32 pokeInterval) external returns (address module) {
        bytes32 salt = paramsHashOf(vault, takeId, nodes, pokeInterval);
        module = _predict(salt);
        if (module.code.length != 0) return module;
        address deployed = address(new RuleModule{salt: salt}(address(this)));
        if (deployed != module) revert CreateFailed();
        RuleModule(payable(module)).initialize(vault, takeId, nodes, pokeInterval);
        emit ModuleCreated(takeId, vault, module, salt, pokeInterval);
    }

    function _predict(bytes32 salt) internal view returns (address) {
        bytes32 initCodeHash = keccak256(abi.encodePacked(type(RuleModule).creationCode, abi.encode(address(this))));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, initCodeHash)))));
    }
}
