// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IVaultAdapter} from "../../src/interfaces/IVaultAdapter.sol";
import {IRuleModule} from "../../src/interfaces/IRuleModule.sol";

interface IVaultViews {
    function adapterAllowed(address adapter) external view returns (bool);
    function owner() external view returns (address);
}

/// @notice ERC-20 for symbolic runs that also reports (`bad`) when the watched vault approves or transfers to anyone who is neither an
///         allowlisted adapter nor the owner. Carries `decimals()` so the vault can read it in `setFeed`.
contract WatchToken {
    uint8 public immutable decimals;
    IVaultViews public vault;
    bool public bad;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    constructor(uint8 decimals_) {
        decimals = decimals_;
    }

    function watch(address vault_) external {
        vault = IVaultViews(vault_);
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        if (msg.sender == address(vault) && amount > 0 && !(vault.adapterAllowed(spender) || spender == vault.owner())) bad = true;
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        if (msg.sender == address(vault) && to != vault.owner()) bad = true;
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) allowance[from][msg.sender] = allowed - amount; // reverts on shortfall
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// @notice Feed with prover-chosen answer and round data.
contract SymFeed {
    uint8 public immutable decimals;
    uint80 public immutable roundId;
    int256 public immutable answer;
    uint256 public immutable updatedAt;
    uint80 public immutable answeredInRound;

    constructor(uint8 decimals_, uint80 roundId_, int256 answer_, uint256 updatedAt_, uint80 answeredInRound_) {
        decimals = decimals_;
        roundId = roundId_;
        answer = answer_;
        updatedAt = updatedAt_;
        answeredInRound = answeredInRound_;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (roundId, answer, updatedAt, updatedAt, answeredInRound);
    }
}

/// @notice Allowlisted adapter with prover-chosen behaviour. It pulls `pull` of the approved token (if the allowance allows), mints
///         `out` of the output token to `outTo`, and also tries to push `steal` of the vault's input token to `thief`.
contract SymAdapter is IVaultAdapter {
    uint256 public immutable pull;
    uint256 public immutable out;
    address public immutable outTo;
    address public immutable thief;

    uint256 public calls;
    address public lastTokenIn;
    address public lastTokenOut;
    uint256 public lastAmountIn;
    uint256 public lastMinOut;
    bytes public lastPath;
    /// @dev Exit behaviour: amount delivered to the caller.
    uint256 public exitOut;

    constructor(uint256 pull_, uint256 out_, address outTo_, address thief_, uint256 exitOut_) {
        pull = pull_;
        out = out_;
        outTo = outTo_;
        thief = thief_;
        exitOut = exitOut_;
    }

    function act(address tokenIn, uint256, address tokenOut, uint256) external returns (address, uint256) {
        calls++;
        if (tokenIn != address(0) && pull > 0) {
            (bool ok,) = tokenIn.call(abi.encodeWithSignature("transferFrom(address,address,uint256)", msg.sender, address(this), pull));
            ok; // an allowance shortfall reverts inside the token; the adapter just fails to pull
            // the adapter may also try to move what it pulled to the thief
            (bool ok2,) = tokenIn.call(abi.encodeWithSignature("transfer(address,uint256)", thief, pull));
            ok2;
        }
        if (tokenOut != address(0) && out > 0) {
            (bool ok3,) = tokenOut.call(abi.encodeWithSignature("mint(address,uint256)", outTo == address(0) ? msg.sender : outTo, out));
            ok3;
        }
        return (tokenOut, out);
    }

    function exit(address tokenIn, uint256 amountIn, address tokenOut, uint256 minOut, bytes calldata path) external returns (address, uint256) {
        calls++;
        lastTokenIn = tokenIn;
        lastTokenOut = tokenOut;
        lastAmountIn = amountIn;
        lastMinOut = minOut;
        lastPath = path;
        (bool ok,) = tokenIn.call(abi.encodeWithSignature("transferFrom(address,address,uint256)", msg.sender, address(this), amountIn));
        require(ok, "pull");
        (bool ok2,) = tokenOut.call(abi.encodeWithSignature("mint(address,uint256)", msg.sender, exitOut));
        require(ok2, "mint");
        return (tokenOut, exitOut);
    }
}

/// @notice Rule module whose `check()` result is chosen by the prover. Storage only (no immutables) so the code hash is shared.
contract SymRule is IRuleModule {
    bytes32 public takeId;
    bool public triggered;

    constructor(bytes32 takeId_, bool triggered_) {
        takeId = takeId_;
        triggered = triggered_;
    }

    function check() external view returns (bool, uint8) {
        return (triggered, 1);
    }

    function poke() external {}
}
