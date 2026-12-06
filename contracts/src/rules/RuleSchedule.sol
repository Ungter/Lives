// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {HssCodes, IHederaScheduleService} from "../interfaces/IHederaScheduleService.sol";
import {IRuleModule} from "../interfaces/IRuleModule.sol";

/// @title RuleSchedule
/// @notice Self-scheduling for a rule module (PROPOSAL 6.9, S4): the module books its own `poke()` through the Hedera Schedule Service
///         (HIP-1215 `scheduleCall` at 0x16b), so a take's kill conditions keep being evaluated with no off-chain actor.
///
/// What is scheduled. Exactly one pending schedule per module, always `to = address(this)`, `callData = poke()`, `value = 0`. The wake-up is
/// the next periodic check (`pokeInterval()` seconds ahead, chosen per take at initialization within `MIN_POKE_INTERVAL`..`MAX_POKE_INTERVAL`)
/// or, when a `TimeAfter` deadline falls before that, the deadline itself (one exact exit). `poke()` re-arms only while the take is open on the vault and the rule did not trigger; a triggered poke exits and stops; a poke
/// whose price round is stale is "not triggered", so it re-arms. A second that HSS reports full is shifted forward (`MAX_PROBES` bounded
/// probes, HIP-1215's exponential back-off with prevrandao jitter): the module never books earlier than it wanted, so a deadline is only ever
/// met late by a few seconds, never early.
///
/// Frame. The call into 0x16b is made from this contract's own frame, never from a DELEGATECALL frame: a schedule booked from a delegatecall
/// frame (proxy, diamond facet) gets a delegatable_contract_id key and fails at execution with INVALID_PAYER_SIGNATURE on testnet
/// (hiero-ledger/hiero-consensus-node#27263). That is why `RuleModuleFactory` deploys every module as a full contract (CREATE2) and not as an
/// EIP-1167 minimal proxy: a proxy would run this code in the proxy's address under delegatecall and `scheduleCall` would be issued from
/// exactly that frame.
///
/// Who funds it. The payer of a `scheduleCall` is the calling contract, so the module itself needs HBAR (tinybars) for the scheduled
/// execution (gas of `poke()` and whatever `vault.exit` costs, at most `POKE_GAS_LIMIT`) and refuses to book below `MIN_RESERVE`. Testnet
/// (2026-12-06): HSS holds the whole `POKE_GAS_LIMIT` x gas price from the payer up front (4M gas x 181 tinybar = 7.24 HBAR) or the
/// scheduled call fails with INSUFFICIENT_PAYER_BALANCE; one scheduled poke then cost 2.58 HBAR. The owner or the operator tops it up by a plain HBAR transfer
/// (`receive`); once the take is no longer open anyone may call `reclaim()`, which deletes the pending schedule and sends the whole balance
/// to the vault. The module's only outflows are HSS fees (charged by the network, not by this code) and `reclaim()` to the vault.
///
/// HSS throttling (PROPOSAL open question 4). HSS keeps a per-second gas and entity budget; `hasScheduleCapacity` is how a contract learns
/// that a second is full. One schedule per module means N open takes cost N schedules per check interval; the shift-forward search spreads
/// them, and the off-chain keeper (src/rules/schedule.ts) re-arms any module whose schedule did not fire. If takes ever outnumber the budget,
/// the alternative is one keeper module that holds the list of rule modules and pokes a bounded batch per wake-up (one schedule for all
/// takes); it trades isolation (one poke can then fail all) for throughput and is NOT built.
abstract contract RuleSchedule {
    address internal constant HSS_ADDRESS = address(0x16b);

    /// @notice Bounds of the per-module check interval `pokeInterval` (seconds): 5 minutes to 30 days. Mirrored by CHECK_INTERVAL_MIN_SEC /
    ///         CHECK_INTERVAL_MAX_SEC in src/shared/schemas.ts. Below a few minutes is pointless (oracle heartbeats; the off-chain watcher is
    ///         the fast path, this is the self-enforcing backstop) and every check costs the module HBAR.
    uint256 public constant MIN_POKE_INTERVAL = 300;
    uint256 public constant MAX_POKE_INTERVAL = 2_592_000;
    /// @notice Gas limit of the scheduled `poke()` (it may run `vault.exit` through up to eight routes).
    uint256 public constant POKE_GAS_LIMIT = 4_000_000;
    /// @notice Bound on `hasScheduleCapacity` probes when the wanted second is full (after the first, direct probe).
    uint256 public constant MAX_PROBES = 8;
    /// @notice The module does not book a schedule when its balance (tinybars) is below this: 8 HBAR. Measured on testnet (2026-12-06):
    ///         the payer must hold `POKE_GAS_LIMIT` x gas price up front (4M gas x 181 tinybar = 7.24 HBAR) or the scheduled call fails with
    ///         INSUFFICIENT_PAYER_BALANCE; the scheduled poke itself cost 2.58 HBAR. 8 HBAR covers the up-front hold at that gas price.
    uint256 public constant MIN_RESERVE = 800_000_000;

    /// @notice The pending (last booked) schedule's address, 0 before the first.
    address public schedule;
    /// @notice The second the pending schedule was booked for; a new schedule is booked only once this second has been reached.
    uint64 public nextPokeAt;
    /// @notice How many schedules this module has booked.
    uint32 public scheduleCount;

    error TakeStillOpen();
    error ReclaimFailed();
    error NotInitialized();

    /// @notice A `poke()` was booked. `exactDeadline` is true when the second is a `TimeAfter` deadline (the exact exit), false for a
    ///         periodic check.
    event PokeScheduled(bytes32 indexed takeId, address indexed schedule, uint256 expirySecond, bool exactDeadline);
    /// @notice The wanted second was full, so the booking moved forward to `bookedSecond` after `probes` capacity probes.
    event PokeRescheduled(bytes32 indexed takeId, uint256 wantedSecond, uint256 bookedSecond, uint256 probes);
    /// @notice No schedule was booked (`code`: an HSS response code, HssCodes.NO_ANSWER when 0x16b did not answer).
    event ScheduleFailed(bytes32 indexed takeId, int64 code, uint256 wantedSecond);
    event ScheduleDeleted(bytes32 indexed takeId, address indexed schedule, int64 code);
    event Funded(address indexed from, uint256 amount);
    event Reclaimed(address indexed vault, uint256 amount);

    /// @dev The take this module serves (0 before initialization).
    function _scheduleTakeId() internal view virtual returns (bytes32);

    /// @dev The vault that holds the take (0 before initialization).
    function _scheduleVault() internal view virtual returns (address);

    /// @dev Whether the take is open on the vault. Anything unreadable counts as not open.
    function _isTakeOpen() internal view virtual returns (bool);

    /// @dev The earliest `TimeAfter` deadline still in the future, 0 when there is none.
    function _nextDeadline() internal view virtual returns (uint256);

    /// @dev Seconds between periodic checks (the module's `pokeInterval`, fixed at initialization).
    function _pokeInterval() internal view virtual returns (uint256);

    /// @notice HBAR sent here (tinybars) pays for the scheduled executions.
    receive() external payable {
        emit Funded(msg.sender, msg.value);
    }

    /// @notice Permissionless. Books the first (or a missed) wake-up when the take is open and no booked second is still ahead.
    ///         Returns whether a schedule was booked. Costs the caller only the call's own gas.
    function arm() external returns (bool) {
        return _arm();
    }

    /// @notice Permissionless once the take is no longer open: deletes the pending schedule (best effort) and returns the balance to the
    ///         vault. The only place the module sends HBAR.
    function reclaim() external returns (uint256 amount) {
        address vault_ = _scheduleVault();
        if (vault_ == address(0)) revert NotInitialized();
        if (_isTakeOpen()) revert TakeStillOpen();
        address pending = schedule;
        if (pending != address(0) && nextPokeAt > block.timestamp) {
            int64 code = HssCodes.NO_ANSWER;
            (bool ok, bytes memory ret) = HSS_ADDRESS.call(abi.encodeCall(IHederaScheduleService.deleteSchedule, (pending)));
            if (ok && ret.length >= 32) {
                uint256 word = abi.decode(ret, (uint256));
                if (word <= uint64(type(int64).max)) code = int64(int256(word));
            }
            emit ScheduleDeleted(_scheduleTakeId(), pending, code);
        }
        amount = address(this).balance;
        if (amount != 0) {
            (bool sent,) = vault_.call{value: amount}("");
            if (!sent) revert ReclaimFailed();
            emit Reclaimed(vault_, amount);
        }
    }

    /// @dev The wake-up this module wants next: `(second, isExactDeadline)`: the next periodic check `pokeInterval` seconds ahead, or an
    ///      earlier `TimeAfter` deadline.
    function _wakeSecond() internal view returns (uint256 second, bool exact) {
        second = block.timestamp + _pokeInterval();
        uint256 deadline = _nextDeadline();
        if (deadline != 0 && deadline <= second) return (deadline, true);
        return (second, false);
    }

    function _arm() internal returns (bool) {
        if (nextPokeAt > block.timestamp) return false; // a booked second is still ahead: never stack schedules
        if (!_isTakeOpen()) return false;
        bytes32 id = _scheduleTakeId();
        (uint256 wanted, bool exact) = _wakeSecond();
        if (address(this).balance < MIN_RESERVE) {
            emit ScheduleFailed(id, HssCodes.INSUFFICIENT_PAYER_BALANCE, wanted);
            return false;
        }
        (bool found, uint256 second, uint256 probes) = _findSecond(wanted);
        if (!found) {
            emit ScheduleFailed(id, HssCodes.SCHEDULE_EXPIRY_IS_BUSY, wanted);
            return false;
        }
        // The call into 0x16b is made here, in this contract's own frame (see the contract notes on delegatecall).
        (bool ok, bytes memory ret) = HSS_ADDRESS.call(
            abi.encodeCall(
                IHederaScheduleService.scheduleCall, (address(this), second, POKE_GAS_LIMIT, 0, abi.encodeCall(IRuleModule.poke, ()))
            )
        );
        int64 code = HssCodes.NO_ANSWER;
        address booked;
        if (ok && ret.length >= 64) {
            (uint256 codeWord, uint256 addressWord) = abi.decode(ret, (uint256, uint256));
            if (codeWord <= uint64(type(int64).max)) code = int64(int256(codeWord));
            if (addressWord <= type(uint160).max) booked = address(uint160(addressWord));
        }
        if (code != HssCodes.SUCCESS || booked == address(0)) {
            emit ScheduleFailed(id, code, wanted);
            return false;
        }
        schedule = booked;
        nextPokeAt = uint64(second);
        scheduleCount += 1;
        emit PokeScheduled(id, booked, second, exact && second == wanted);
        if (second != wanted) emit PokeRescheduled(id, wanted, second, probes);
        return true;
    }

    /// @dev HIP-1215's retry pattern: probe `wanted`, then `wanted + 2^i + jitter_i` for `i < MAX_PROBES`, jitter from prevrandao so modules
    ///      that want the same second scatter. Only ever moves forward. `probes` counts the probes after the first.
    function _findSecond(uint256 wanted) internal view returns (bool found, uint256 second, uint256 probes) {
        if (_hasCapacity(wanted)) return (true, wanted, 0);
        bytes32 seed = bytes32(block.prevrandao);
        for (uint256 i = 0; i < MAX_PROBES; i++) {
            uint256 base = uint256(1) << i;
            uint256 jitter = uint256(uint16(uint256(keccak256(abi.encodePacked(seed, i))))) % base;
            uint256 candidate = wanted + base + jitter;
            if (_hasCapacity(candidate)) return (true, candidate, i + 1);
        }
        return (false, 0, MAX_PROBES);
    }

    function _hasCapacity(uint256 second) internal view returns (bool) {
        (bool ok, bytes memory ret) = HSS_ADDRESS.staticcall(abi.encodeCall(IHederaScheduleService.hasScheduleCapacity, (second, POKE_GAS_LIMIT)));
        return ok && ret.length >= 32 && abi.decode(ret, (uint256)) == 1;
    }
}
