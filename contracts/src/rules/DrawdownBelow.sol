// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @dev The two TakeVault views the primitive reads (ABI of `takeInfo` with the status enum as uint8).
interface IVaultNav {
    function navValue() external view returns (uint256 value, bool complete);
    function takeInfo(bytes32 takeId)
        external
        view
        returns (uint8 status, address rule, uint64 openedAt, uint256 entryValue, bool entryComplete, uint8 doneMask, uint256 routes);
}

/// @notice DrawdownBelow primitive (PROPOSAL 6.8): the vault's oracle-priced value (`navValue()`, USD 1e18, owner-set Chainlink feeds with
///         the same staleness checks as the exit) has fallen by at least `bps` basis points from the value recorded at `openTake`
///         (`takeInfo(takeId).entryValue`). Not triggered when the take is not open, when either value is incomplete (a held token had no
///         valid price, so the number is only a lower bound and a drawdown would be fabricated), or when the entry value is zero.
///
///         Scope: the vault is the user's, so `navValue()` is the whole vault, not one take. Deposits made after the take opened hide a
///         drawdown and owner withdrawals look like one (which only ever exits, the safe direction). Open takes of the same vault share
///         the figure. One vault per user with one take at a time gives exactly the take's P&L.
library DrawdownBelow {
    uint256 internal constant BPS = 10_000;
    /// @dev Values above this are not trusted (keeps `loss * BPS` far from overflow).
    uint256 internal constant MAX_VALUE = 2 ** 192;
    uint256 internal constant OPEN = 1;

    /// @dev Pure decision, separate from the reads so it can be proven for every input.
    function decide(uint256 entry, bool entryComplete, uint256 current, bool currentComplete, uint256 bps) internal pure returns (bool) {
        if (!entryComplete || !currentComplete || entry == 0 || entry > MAX_VALUE || current >= entry) return false;
        if (bps == 0 || bps > BPS) return false;
        return (entry - current) * BPS >= bps * entry;
    }

    function triggered(address vault, bytes32 takeId, uint256 bps) internal view returns (bool) {
        (bool ok, bytes memory info) = vault.staticcall(abi.encodeCall(IVaultNav.takeInfo, (takeId)));
        if (!ok || info.length < 224) return false;
        (uint256 status,,, uint256 entry, uint256 entryComplete,,) = abi.decode(info, (uint256, uint256, uint256, uint256, uint256, uint256, uint256));
        if (status != OPEN || entryComplete > 1) return false;
        bytes memory nav;
        (ok, nav) = vault.staticcall(abi.encodeCall(IVaultNav.navValue, ()));
        if (!ok || nav.length < 64) return false;
        (uint256 current, uint256 complete) = abi.decode(nav, (uint256, uint256));
        if (complete > 1) return false;
        return decide(entry, entryComplete == 1, current, complete == 1, bps);
    }
}
