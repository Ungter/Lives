// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {RuleModule} from "./RuleModule.sol";
import {Node} from "./RuleTypes.sol";

/// @title RuleModuleFactory
/// @notice Deploys rule modules as EIP-1167 minimal-proxy clones of one `RuleModule` implementation (see RuleModule for why). The owner
///         approves `cloneCodehash()` on the vault once (`approveRuleTemplate`); every composition then registers without a new approval.
///         Deployment is permissionless and deterministic (CREATE2, salt = the composition's `paramsHash`), initialization happens in the same
///         transaction, and re-creating an existing composition returns the existing module.
///
/// Hedera: CREATE2 and DELEGATECALL are standard EVM and available, but contract-created contracts are billed as child contract
///         creations; the first deployment on testnet is a **[verify]** item (nothing here has been deployed).
contract RuleModuleFactory {
    /// @notice The `RuleModule` every clone delegates to. Its FACTORY immutable is this contract.
    address public immutable implementation;

    event ModuleCreated(bytes32 indexed takeId, address indexed vault, address indexed module, bytes32 paramsHash);

    error CreateFailed();

    constructor() {
        implementation = address(new RuleModule(address(this)));
    }

    /// @notice keccak256 of the 45-byte clone runtime code: the code hash to approve on a vault. Identical for every module made here.
    function cloneCodehash() external view returns (bytes32) {
        return keccak256(_runtimeCode(implementation));
    }

    function paramsHashOf(address vault, bytes32 takeId, Node[] calldata nodes) public pure returns (bytes32) {
        return keccak256(abi.encode(vault, takeId, nodes));
    }

    /// @notice The address `create` will use (or has used) for this composition.
    function predict(address vault, bytes32 takeId, Node[] calldata nodes) public view returns (address) {
        return _predict(paramsHashOf(vault, takeId, nodes));
    }

    /// @notice Deploys and initializes the module for `takeId` on `vault`, or returns the one already deployed for the same composition.
    function create(address vault, bytes32 takeId, Node[] calldata nodes) external returns (address module) {
        bytes32 salt = paramsHashOf(vault, takeId, nodes);
        module = _predict(salt);
        if (module.code.length != 0) return module;
        bytes memory code = _creationCode(implementation);
        address deployed;
        assembly {
            deployed := create2(0, add(code, 0x20), mload(code), salt)
        }
        if (deployed == address(0) || deployed != module) revert CreateFailed();
        RuleModule(module).initialize(vault, takeId, nodes);
        emit ModuleCreated(takeId, vault, module, salt);
    }

    function _predict(bytes32 salt) internal view returns (address) {
        bytes32 hash = keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, keccak256(_creationCode(implementation))));
        return address(uint160(uint256(hash)));
    }

    /// @dev EIP-1167 init code: copies the 45-byte runtime below to memory and returns it.
    function _creationCode(address impl) internal pure returns (bytes memory) {
        return abi.encodePacked(hex"3d602d80600a3d3981f3", _runtimeCode(impl));
    }

    /// @dev EIP-1167 runtime: forwards every call with DELEGATECALL to `impl`.
    function _runtimeCode(address impl) internal pure returns (bytes memory) {
        return abi.encodePacked(hex"363d3d373d3d3d363d73", impl, hex"5af43d82803e903d91602b57fd5bf3");
    }
}
