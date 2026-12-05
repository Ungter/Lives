// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "../../src/interfaces/IERC20.sol";
import {MockERC20} from "./MockERC20.sol";

/// @notice Uniswap v2 router stand-in: per-pair rates (raw units) with a configurable price impact. Mints the output token.
contract MockRouter {
    struct Rate {
        uint256 num;
        uint256 den;
    }

    mapping(address => mapping(address => Rate)) public rate;
    /// @notice Price impact applied to every hop, in bps.
    uint256 public impactBps;
    /// @notice When false the router ignores `amountOutMin` (to prove the executor enforces minOut itself).
    bool public enforceMin = true;
    uint256 public lastOut;

    function setRate(address tokenIn, address tokenOut, uint256 num, uint256 den) external {
        rate[tokenIn][tokenOut] = Rate(num, den);
    }

    function setImpactBps(uint256 bps) external {
        impactBps = bps;
    }

    function setEnforceMin(bool value) external {
        enforceMin = value;
    }

    function getAmountsOut(uint256 amountIn, address[] calldata path) public view returns (uint256[] memory amounts) {
        amounts = new uint256[](path.length);
        amounts[0] = amountIn;
        for (uint256 i = 1; i < path.length; i++) {
            Rate memory r = rate[path[i - 1]][path[i]];
            require(r.den != 0, "no rate");
            amounts[i] = (amounts[i - 1] * r.num * (10_000 - impactBps)) / (r.den * 10_000);
        }
    }

    /// @dev Native HBAR variants (TakeVault adapter tests): `msg.value` is tinybars and the path starts or ends with WHBAR. The router needs
    ///      a native balance to pay out (`vm.deal`).
    receive() external payable {}

    function swapExactETHForTokens(uint256 amountOutMin, address[] calldata path, address to, uint256)
        external
        payable
        returns (uint256[] memory amounts)
    {
        amounts = getAmountsOut(msg.value, path);
        uint256 out = amounts[amounts.length - 1];
        if (enforceMin) require(out >= amountOutMin, "INSUFFICIENT_OUTPUT_AMOUNT");
        MockERC20(path[path.length - 1]).mint(to, out);
        lastOut = out;
    }

    function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, address[] calldata path, address to, uint256)
        external
        returns (uint256[] memory amounts)
    {
        amounts = getAmountsOut(amountIn, path);
        uint256 out = amounts[amounts.length - 1];
        if (enforceMin) require(out >= amountOutMin, "INSUFFICIENT_OUTPUT_AMOUNT");
        require(IERC20(path[0]).transferFrom(msg.sender, address(this), amountIn), "pull");
        (bool ok,) = to.call{value: out}("");
        require(ok, "send native");
        lastOut = out;
    }

    function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] calldata path, address to, uint256)
        external
        returns (uint256[] memory amounts)
    {
        amounts = getAmountsOut(amountIn, path);
        uint256 out = amounts[amounts.length - 1];
        if (enforceMin) require(out >= amountOutMin, "INSUFFICIENT_OUTPUT_AMOUNT");
        require(IERC20(path[0]).transferFrom(msg.sender, address(this), amountIn), "pull");
        MockERC20(path[path.length - 1]).mint(to, out);
        lastOut = out;
    }
}
