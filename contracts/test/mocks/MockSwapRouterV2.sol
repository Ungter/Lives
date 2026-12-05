// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "../../src/interfaces/IERC20.sol";
import {ISwapRouterV2} from "../../src/interfaces/ISwapRouterV2.sol";
import {MockERC20} from "./MockERC20.sol";

/// @notice SaucerSwap V2 SwapRouter stand-in: one rate per (first token, last token) pair, mints the output.
contract MockSwapRouterV2 {
    struct Rate {
        uint256 num;
        uint256 den;
    }

    mapping(address => mapping(address => Rate)) public rate;
    bytes public lastPath;

    function setRate(address tokenIn, address tokenOut, uint256 num, uint256 den) external {
        rate[tokenIn][tokenOut] = Rate(num, den);
    }

    function exactInput(ISwapRouterV2.ExactInputParams calldata p) external payable returns (uint256 out) {
        address first = address(bytes20(p.path[0:20]));
        address last = address(bytes20(p.path[p.path.length - 20:]));
        Rate memory r = rate[first][last];
        require(r.den != 0, "no rate");
        out = (p.amountIn * r.num) / r.den;
        require(out >= p.amountOutMinimum, "Too little received");
        require(IERC20(first).transferFrom(msg.sender, address(this), p.amountIn), "pull");
        MockERC20(last).mint(p.recipient, out);
        lastPath = p.path;
    }
}
