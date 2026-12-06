// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IAggregatorV3} from "../interfaces/IAggregatorV3.sol";
import {IRuleModule} from "../interfaces/IRuleModule.sol";
import {DrawdownBelow, IVaultNav} from "./DrawdownBelow.sol";
import {HealthFactorBelow} from "./HealthFactorBelow.sol";
import {PriceCross} from "./PriceCross.sol";
import {RuleSchedule} from "./RuleSchedule.sol";
import {TimeAfter} from "./TimeAfter.sol";
import {Kind, Node, Op, RuleReasons} from "./RuleTypes.sol";

/// @dev The only vault function a rule module ever calls with a state-changing call.
interface IVaultExit {
    function exit(bytes32 takeId, uint8 reason) external;
}

/// @title RuleModule
/// @notice One take's kill conditions, composed from the verified primitives (PriceCross, HealthFactorBelow, TimeAfter, DrawdownBelow,
///         AnyOf, AllOf) and registered on its TakeVault (`registerRule`). PROPOSAL 6.8, 6.20.
///
/// Code-hash approval. The owner approves ONE code hash and every composition has to match it, so parameters are NOT immutables (those are
/// part of the runtime code and would change the hash). They are storage, written once by `initialize`. `RuleModuleFactory` deploys every
/// module as a FULL contract (CREATE2, not an EIP-1167 proxy, see RuleSchedule: HSS schedules must be booked from the module's own frame),
/// all from the same creation code and the same constructor argument, so `extcodehash` is identical for every module of one factory and
/// different for any other contract. The only immutable is the factory address, which makes the approved hash imply "produced by that
/// factory": `initialize` is callable by the factory alone, once, with validated parameters.
///
/// Power. The module holds no allowance and no vault funds; its HBAR is a small reserve for its own scheduled pokes (RuleSchedule), which
/// can leave only through the network's schedule fees and `reclaim()` back to the vault. Its only state-changing calls on the vault are
/// `vault.exit(takeId, reason)` for its own take, made by `poke()` when `check()` reports triggered; the rest are `staticcall` reads of a
/// feed, a pool or the vault, and the HSS booking calls. The vault independently requires the caller to be that take's registered module
/// and re-runs `check()`. The worst a hostile or mis-parameterized module can do is exit its own take early, which the operator may do
/// anyway.
contract RuleModule is IRuleModule, RuleSchedule {
    uint256 public constant MAX_NODES = 16;

    error NotFactory();
    error AlreadyInitialized();
    error BadModule();
    error BadNode(uint256 index);
    error BadPokeInterval(uint256 interval);

    /// @notice The factory that may initialize clones of this implementation (immutable: part of the approved code hash).
    address public immutable FACTORY;

    address public vault;
    bytes32 public takeId;
    /// @notice keccak256(abi.encode(vault, takeId, nodes, pokeInterval)): identifies the composition; the factory uses it as the CREATE2
    ///         salt.
    bytes32 public paramsHash;
    bool public initialized;
    /// @notice Seconds between the module's periodic self-checks (RuleSchedule), chosen per take: MIN_POKE_INTERVAL..MAX_POKE_INTERVAL.
    ///         Storage, not an immutable, so every module keeps the same code hash.
    uint32 public pokeInterval;
    Node[] internal _nodes;

    event Initialized(bytes32 indexed takeId, address indexed vault, bytes32 paramsHash, uint256 nodes, uint32 pokeInterval);
    event Poked(bytes32 indexed takeId, bool triggered, uint8 reason, address indexed caller);

    constructor(address factory_) {
        FACTORY = factory_;
    }

    // ---------------------------------------------------------------------------------------------
    // Initialization
    // ---------------------------------------------------------------------------------------------

    /// @notice One-time setup by the factory. Validates the tree: at most 16 nodes, node 0 is the root, every other node has exactly one
    ///         parent with a lower index, unused fields are zero, feeds are contracts with the stated decimals. `pokeInterval_` (seconds
    ///         between periodic self-checks) lies within MIN_POKE_INTERVAL..MAX_POKE_INTERVAL and is part of the params hash.
    function initialize(address vault_, bytes32 takeId_, Node[] calldata nodes_, uint32 pokeInterval_) external {
        if (msg.sender != FACTORY) revert NotFactory();
        if (initialized) revert AlreadyInitialized();
        uint256 n = nodes_.length;
        if (vault_.code.length == 0 || takeId_ == bytes32(0) || n == 0 || n > MAX_NODES) revert BadModule();
        if (pokeInterval_ < MIN_POKE_INTERVAL || pokeInterval_ > MAX_POKE_INTERVAL) revert BadPokeInterval(pokeInterval_);

        uint256 parented;
        for (uint256 i = 0; i < n; i++) {
            Node calldata node = nodes_[i];
            _validate(node, i, n);
            if (node.kind == Kind.AnyOf || node.kind == Kind.AllOf) {
                uint256 mask = node.childMask;
                if (parented & mask != 0) revert BadNode(i); // a child with two parents
                parented |= mask;
            }
            _nodes.push(node);
        }
        // Every node except the root is somebody's child, so there is no dead branch and no cycle (children have higher indices).
        if (parented != (uint256(1) << n) - 2) revert BadModule();

        initialized = true;
        vault = vault_;
        takeId = takeId_;
        pokeInterval = pokeInterval_;
        bytes32 hash = keccak256(abi.encode(vault_, takeId_, nodes_, pokeInterval_));
        paramsHash = hash;
        emit Initialized(takeId_, vault_, hash, n, pokeInterval_);
    }

    function _validate(Node calldata node, uint256 index, uint256 count) internal view {
        Kind kind = node.kind;
        if (kind == Kind.AnyOf || kind == Kind.AllOf) {
            uint256 mask = node.childMask;
            // children are nodes index+1 .. count-1 only
            uint256 allowed = ((uint256(1) << count) - 1) & ~((uint256(1) << (index + 1)) - 1);
            if (mask == 0 || mask & ~allowed != 0) revert BadNode(index);
            if (node.source != address(0) || node.secondary != address(0) || node.level != 0 || node.maxStaleness != 0) revert BadNode(index);
            if (node.maxDeviationBps != 0 || node.feedDecimals != 0 || node.secondaryDecimals != 0 || node.op != Op.Lt) revert BadNode(index);
            return;
        }
        if (node.childMask != 0) revert BadNode(index);
        if (kind == Kind.PriceCross) {
            if (node.level == 0 || node.level > PriceCross.MAX_ANSWER || node.maxStaleness == 0) revert BadNode(index);
            if (!_feedHasDecimals(node.source, node.feedDecimals)) revert BadNode(index);
            if (node.secondary == address(0)) {
                if (node.secondaryDecimals != 0 || node.maxDeviationBps != 0) revert BadNode(index);
            } else {
                if (node.maxDeviationBps == 0 || node.maxDeviationBps > PriceCross.BPS) revert BadNode(index);
                if (!_feedHasDecimals(node.secondary, node.secondaryDecimals)) revert BadNode(index);
            }
            return;
        }
        // The remaining primitives use neither feeds nor price fields.
        if (node.secondary != address(0) || node.maxStaleness != 0 || node.maxDeviationBps != 0 || node.feedDecimals != 0 || node.secondaryDecimals != 0 || node.op != Op.Lt) {
            revert BadNode(index);
        }
        if (kind == Kind.HealthFactorBelow) {
            if (node.source.code.length == 0 || node.level == 0 || node.level > type(uint128).max) revert BadNode(index);
        } else if (kind == Kind.TimeAfter) {
            if (node.source != address(0) || node.level == 0 || node.level > type(uint64).max) revert BadNode(index);
        } else {
            // DrawdownBelow
            if (node.source != address(0) || node.level == 0 || node.level > PriceCross.BPS) revert BadNode(index);
        }
    }

    function _feedHasDecimals(address feed, uint8 expected) internal view returns (bool) {
        if (feed.code.length == 0 || expected > 18) return false;
        (bool ok, bytes memory ret) = feed.staticcall(abi.encodeCall(IAggregatorV3.decimals, ()));
        if (!ok || ret.length < 32) return false;
        return abi.decode(ret, (uint256)) == expected;
    }

    // ---------------------------------------------------------------------------------------------
    // Check and poke
    // ---------------------------------------------------------------------------------------------

    function nodeCount() external view returns (uint256) {
        return _nodes.length;
    }

    function nodeAt(uint256 index) external view returns (Node memory) {
        return _nodes[index];
    }

    /// @notice Whether the rule fires right now, and why (`RuleReasons`, 0 when it does not). Pure reads; never reverts for bad feed data.
    function check() public view virtual returns (bool triggered, uint8 reason) {
        if (!initialized) return (false, 0);
        return _eval(0, _nodes.length);
    }

    /// @notice Permissionless. Exits the module's own take through the vault when `check()` is triggered; otherwise does nothing but let a
    ///         schedule re-arm itself (`_afterPoke`). Moves no funds and calls nothing but `vault.exit`.
    function poke() external virtual {
        (bool triggered, uint8 reason) = check();
        if (triggered) IVaultExit(vault).exit(takeId, reason);
        emit Poked(takeId, triggered, reason, msg.sender);
        _afterPoke(triggered, reason);
    }

    /// @dev Called at the end of every `poke()`, after the exit when there was one. S4: a poke that did not trigger re-arms the module's
    ///      HSS schedule (`_arm` itself requires the take to be open and no booked second ahead). A triggered poke exits and does not
    ///      re-arm. Booking never reverts, so it can never block an exit.
    function _afterPoke(bool triggered, uint8) internal virtual {
        if (!triggered) _arm();
    }

    // ---------------------------------------------------------------------------------------------
    // RuleSchedule hooks
    // ---------------------------------------------------------------------------------------------

    function _scheduleTakeId() internal view override returns (bytes32) {
        return takeId;
    }

    function _scheduleVault() internal view override returns (address) {
        return vault;
    }

    /// @dev `takeInfo(takeId).status == Open (1)`; an unreadable vault or a short answer is "not open".
    function _isTakeOpen() internal view virtual override returns (bool) {
        if (!initialized) return false;
        (bool ok, bytes memory info) = vault.staticcall(abi.encodeCall(IVaultNav.takeInfo, (takeId)));
        if (!ok || info.length < 224) return false;
        return abi.decode(info, (uint256)) == 1;
    }

    /// @dev `virtual` only so the Halmos strength check can build a module that ignores its interval.
    function _pokeInterval() internal view virtual override returns (uint256) {
        return pokeInterval;
    }

    function _nextDeadline() internal view override returns (uint256 best) {
        uint256 n = _nodes.length;
        for (uint256 i = 0; i < n; i++) {
            Node storage node = _nodes[i];
            if (node.kind == Kind.TimeAfter && node.level > block.timestamp && (best == 0 || node.level < best)) best = node.level;
        }
    }

    function _eval(uint256 index, uint256 count) internal view returns (bool, uint8) {
        Node storage node = _nodes[index];
        Kind kind = node.kind;
        if (kind == Kind.PriceCross) return _priceCross(node) ? (true, RuleReasons.PRICE) : (false, 0);
        if (kind == Kind.HealthFactorBelow) {
            return HealthFactorBelow.triggered(node.source, vault, node.level) ? (true, RuleReasons.HEALTH) : (false, 0);
        }
        if (kind == Kind.TimeAfter) return TimeAfter.triggered(node.level) ? (true, RuleReasons.TIME) : (false, 0);
        if (kind == Kind.DrawdownBelow) return DrawdownBelow.triggered(vault, takeId, node.level) ? (true, RuleReasons.DRAWDOWN) : (false, 0);

        uint256 mask = node.childMask;
        if (kind == Kind.AnyOf) {
            for (uint256 j = index + 1; j < count; j++) {
                if ((mask >> j) & 1 == 0) continue;
                (bool t, uint8 r) = _eval(j, count);
                if (t) return (true, r);
            }
            return (false, 0);
        }
        // AllOf: every child fires; the reason is the first child's. A combinator without children never fires.
        bool any;
        uint8 first;
        for (uint256 j = index + 1; j < count; j++) {
            if ((mask >> j) & 1 == 0) continue;
            (bool t, uint8 r) = _eval(j, count);
            if (!t) return (false, 0);
            if (!any) {
                any = true;
                first = r;
            }
        }
        return any ? (true, first) : (false, 0);
    }

    /// @dev `virtual` only so the Halmos suite can build deliberately broken modules and prove its properties catch them.
    function _priceCross(Node storage node) internal view virtual returns (bool) {
        return PriceCross.triggered(
            node.source, node.op, node.level, node.maxStaleness, node.feedDecimals, node.secondary, node.secondaryDecimals, node.maxDeviationBps
        );
    }
}
