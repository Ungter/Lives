// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice TimeAfter primitive (PROPOSAL 6.8): `block.timestamp >= unix` (the off-chain watcher uses the same inclusive comparison).
library TimeAfter {
    function triggered(uint256 unix) internal view returns (bool) {
        return block.timestamp >= unix;
    }
}
