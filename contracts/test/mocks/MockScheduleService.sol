// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IHederaScheduleService} from "../../src/interfaces/IHederaScheduleService.sol";

/// @notice Stand-in for the Hedera Schedule Service at 0x16b (HIP-1215), etched at that address by Foundry and Halmos tests
///         (`MockScheduleService.install(vm)`-style: `vm.etch(HSS, address(new MockScheduleService()).code)`). It books schedules
///         into an array, answers `hasScheduleCapacity` from a switchable "full seconds" table, never reverts (like the real thing) and lets a
///         test fire a booked call as the network would at its second. It cannot reproduce the delegatecall-frame bug of
///         hiero-consensus-node#27263: that is a property of the live network, which the factory avoids by never using proxies.
///
///         Storage starts empty, so the etched code needs no constructor.
contract MockScheduleService {
    address internal constant BASE = address(uint160(0x5c4ed00000));
    int64 internal constant SUCCESS = 22;
    int64 internal constant EXPIRY_IS_BUSY = 370;
    int64 internal constant EXPIRY_MUST_BE_HIGHER = 307;

    struct Booking {
        address caller; // the payer: msg.sender of scheduleCall
        address to;
        uint256 expirySecond;
        uint256 gasLimit;
        uint64 value;
        bytes callData;
        bool deleted;
        bool executed;
    }

    Booking[] internal _bookings;
    mapping(uint256 second => bool) public full;
    bool public allFull;
    /// @dev When non-zero, `scheduleCall` answers `(forcedCode, 0)` (a failure the test wants to inject).
    int64 public forcedCode;
    uint256 public capacityQueries;

    function setFull(uint256 second, bool value) external {
        full[second] = value;
    }

    function setAllFull(bool value) external {
        allFull = value;
    }

    function setForcedCode(int64 code) external {
        forcedCode = code;
    }

    function count() external view returns (uint256) {
        return _bookings.length;
    }

    function bookingAt(uint256 index)
        external
        view
        returns (address caller, address to, uint256 expirySecond, uint256 gasLimit, uint64 value, bytes memory callData, bool deleted, bool executed)
    {
        Booking storage b = _bookings[index];
        return (b.caller, b.to, b.expirySecond, b.gasLimit, b.value, b.callData, b.deleted, b.executed);
    }

    function addressOf(uint256 index) public pure returns (address) {
        return address(uint160(uint160(BASE) + index));
    }

    function hasScheduleCapacity(uint256 expirySecond, uint256) external view returns (bool) {
        return !allFull && !full[expirySecond] && expirySecond > block.timestamp;
    }

    function scheduleCall(address to, uint256 expirySecond, uint256 gasLimit, uint64 value, bytes memory callData)
        external
        returns (int64, address)
    {
        if (forcedCode != 0) return (forcedCode, address(0));
        if (to == address(0)) return (16, address(0)); // INVALID_CONTRACT_ID
        if (expirySecond <= block.timestamp) return (EXPIRY_MUST_BE_HIGHER, address(0));
        if (allFull || full[expirySecond]) return (EXPIRY_IS_BUSY, address(0));
        _bookings.push(Booking(msg.sender, to, expirySecond, gasLimit, value, callData, false, false));
        return (SUCCESS, addressOf(_bookings.length - 1));
    }

    function deleteSchedule(address scheduleAddress) external returns (int64) {
        uint256 index = uint160(scheduleAddress) - uint160(BASE);
        if (uint160(scheduleAddress) < uint160(BASE) || index >= _bookings.length) return 201; // INVALID_SCHEDULE_ID
        Booking storage b = _bookings[index];
        if (b.deleted) return 212; // SCHEDULE_ALREADY_DELETED
        if (b.executed) return 213; // SCHEDULE_ALREADY_EXECUTED
        if (b.caller != msg.sender) return 202; // SCHEDULE_IS_IMMUTABLE (not the admin)
        b.deleted = true;
        return SUCCESS;
    }

    /// @notice Executes booking `index` as the network would once its second is reached: a plain call with the booked gas limit and value.
    ///         Returns whether the inner call succeeded. Reverts in the mock (not in HSS) when the second has not arrived.
    function fire(uint256 index) external returns (bool ok) {
        Booking storage b = _bookings[index];
        require(block.timestamp >= b.expirySecond, "MockHSS: second not reached");
        require(!b.deleted && !b.executed, "MockHSS: not pending");
        b.executed = true;
        (ok,) = b.to.call{gas: b.gasLimit, value: b.value}(b.callData);
    }
}
