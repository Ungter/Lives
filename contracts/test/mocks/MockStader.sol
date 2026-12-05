// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {MockERC20} from "./MockERC20.sol";

/// @notice Stader staking + undelegation stand-in at a fixed HBAR -> HBARX rate. `unStake` burns HBARX (it needs an allowance) and queues
///         the HBAR for `withdraw(index)`, which pays the original caller. Fund it with HBAR (`vm.deal`) to pay withdrawals.
contract MockStader {
    MockERC20 public immutable hbarx;
    /// @notice HBARX per HBAR in 1e8 units: 80_000_000 = 0.8 HBARX per HBAR.
    uint256 public rate = 80_000_000;
    uint256 public nextIndex;
    mapping(uint256 => address) public ownerOf;
    mapping(uint256 => uint256) public owed;

    constructor(MockERC20 hbarx_) {
        hbarx = hbarx_;
    }

    receive() external payable {}

    function stake() external payable {
        hbarx.mint(msg.sender, (msg.value * rate) / 1e8);
    }

    function unStake(uint256 amount) external {
        require(hbarx.transferFrom(msg.sender, address(this), amount), "pull");
        hbarx.burn(address(this), amount);
        ownerOf[nextIndex] = msg.sender;
        owed[nextIndex] = (amount * 1e8) / rate;
        nextIndex += 1;
    }

    function withdraw(uint256 index) external {
        require(ownerOf[index] == msg.sender, "not owner");
        uint256 amount = owed[index];
        owed[index] = 0;
        (bool ok,) = msg.sender.call{value: amount}("");
        require(ok, "send");
    }
}
