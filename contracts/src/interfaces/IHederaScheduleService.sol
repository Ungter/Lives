// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title IHederaScheduleService
/// @notice The Hedera Schedule Service (HSS) system contract at 0x000000000000000000000000000000000000016b, the part rule modules use
///         (HIP-1215, "Generalized Scheduled Contract Calls", consensus node release 0.68; status Final).
///
/// Sources (checked 2026-12-05):
///   - HIP-1215 text, section "HSS System Contract": https://github.com/hiero-ledger/hiero-improvement-proposals/blob/main/HIP/hip-1215.md
///   - Hedera docs, "Hedera Schedule Service": https://docs.hedera.com/evm/hedera-services/system-contracts/schedule-service
///   - Response codes: hapi `response_code.proto` (hiero-consensus-node): SUCCESS = 22, SCHEDULE_EXPIRY_IS_BUSY = 370.
///
/// Selectors (from the HIP): scheduleCall 0x6f5bfde8, scheduleCallWithPayer 0xe6599c18, executeCallOnPayerSignature 0x105772b2,
/// deleteSchedule(address) 0x72d42394, hasScheduleCapacity 0xdfb4a999.
///
/// None of the scheduling calls revert. A failure returns `(code, address(0))` where `code` is the ordinal of the HAPI `ResponseCodeEnum`;
/// success returns `(22, scheduleAddress)`. `hasScheduleCapacity` returns false for invalid arguments too (a second that is not after the
/// current consensus second, or too far ahead). HSS requires `expirySecond` strictly later than the consensus second of the calling call.
///
/// The payer of `scheduleCall` is the calling contract: it needs HBAR for the scheduled execution. The call has to be made from the
/// contract's own frame: a schedule booked from a DELEGATECALL frame (diamond facet, minimal proxy, library-style delegate) carries a
/// delegatable_contract_id key and fails at execution with INVALID_PAYER_SIGNATURE on testnet
/// (hiero-ledger/hiero-consensus-node#27263, open at the time of writing; the sibling bug #22862 was fixed for deleteSchedule only).
interface IHederaScheduleService {
    /// @notice Schedules `callData` to be sent to `to` at `expirySecond` (epoch seconds), paid by the calling contract.
    /// @param value HBAR (tinybars) sent with the scheduled call.
    function scheduleCall(address to, uint256 expirySecond, uint256 gasLimit, uint64 value, bytes memory callData)
        external
        returns (int64 responseCode, address scheduleAddress);

    /// @notice Like `scheduleCall`, with another payer whose signature is needed; executes at `expirySecond`.
    function scheduleCallWithPayer(address to, address payer, uint256 expirySecond, uint256 gasLimit, uint64 value, bytes memory callData)
        external
        returns (int64 responseCode, address scheduleAddress);

    /// @notice Like `scheduleCallWithPayer`, but executes as soon as the payer signs (unless the second has passed).
    function executeCallOnPayerSignature(address to, address payer, uint256 expirySecond, uint256 gasLimit, uint64 value, bytes memory callData)
        external
        returns (int64 responseCode, address scheduleAddress);

    /// @notice Deletes a schedule (22 on success). Only the schedule's admin (the contract that created it) may.
    function deleteSchedule(address scheduleAddress) external returns (int64 responseCode);

    /// @notice True iff `expirySecond` still has room for a call with `gasLimit` (about the cost of a cold SLOAD).
    function hasScheduleCapacity(uint256 expirySecond, uint256 gasLimit) external view returns (bool);
}

/// @notice The HSS answers a rule module reads.
library HssCodes {
    /// @dev HAPI `ResponseCodeEnum.SUCCESS`.
    int64 internal constant SUCCESS = 22;
    /// @dev HAPI `ResponseCodeEnum.INSUFFICIENT_PAYER_BALANCE` (the module's own check before booking, not an HSS answer).
    int64 internal constant INSUFFICIENT_PAYER_BALANCE = 10;
    /// @dev HAPI `ResponseCodeEnum.SCHEDULE_EXPIRY_IS_BUSY`: the requested second is saturated.
    int64 internal constant SCHEDULE_EXPIRY_IS_BUSY = 370;
    /// @dev Not an HSS code: the call to 0x16b did not answer (no system contract on this network, malformed return).
    int64 internal constant NO_ANSWER = -1;
}
