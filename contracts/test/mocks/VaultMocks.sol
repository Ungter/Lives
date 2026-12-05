// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "../../src/interfaces/IERC20.sol";
import {IRuleModule} from "../../src/interfaces/IRuleModule.sol";
import {IVaultAdapter} from "../../src/interfaces/IVaultAdapter.sol";
import {TakeVault} from "../../src/TakeVault.sol";
import {MockERC20} from "./MockERC20.sol";
import {MockLendingPool} from "./MockLendingPool.sol";
import {MockOracle} from "./MockOracle.sol";

/// @notice Rule module stand-in. State lives in storage (not immutables) so every instance has the same code hash, as the S2/S3
///         templates must for the vault's `approveRuleTemplate`.
contract MockRule is IRuleModule {
    bytes32 public takeId;
    bool public triggered;
    uint8 public reason;
    TakeVault public vault;

    constructor(bytes32 takeId_, TakeVault vault_) {
        takeId = takeId_;
        vault = vault_;
    }

    function set(bool triggered_, uint8 reason_) external {
        triggered = triggered_;
        reason = reason_;
    }

    function setTake(bytes32 takeId_) external {
        takeId = takeId_;
    }

    function check() external view returns (bool, uint8) {
        return (triggered, reason);
    }

    function poke() external {
        vault.exit(takeId, reason);
    }
}

/// @notice A scriptable adapter for the vault's negative tests. `act` follows the adapter prefix (tokenIn, amountIn, tokenOut, ...).
contract ScriptedAdapter is IVaultAdapter {
    enum Mode {
        Honest, // pull amountIn, mint `out` of tokenOut to the caller
        OutputElsewhere, // pull amountIn, mint the output to `attacker`
        Reenter, // call back into the vault
        Revert,
        PullHalf, // pull only half of amountIn (the rest of the allowance must be reset)
        TinyOutput // pull amountIn, mint 1 unit
    }

    Mode public mode;
    address public attacker;
    uint256 public calls;
    bytes public lastPath;
    uint256 public lastMinOut;
    uint256 public lastAmountIn;
    address public lastTokenIn;
    address public lastTokenOut;
    /// @dev Exit behaviour.
    uint256 public exitOutNum = 1;
    uint256 public exitOutDen = 1;
    bool public exitReverts;
    bool public exitShort; // deliver half of minOut
    bool public exitReenters;
    TakeVault public vault;
    bytes32 public reenterTake;

    function setMode(Mode m, address attacker_) external {
        mode = m;
        attacker = attacker_;
    }

    function setExit(uint256 num, uint256 den, bool reverts, bool short, bool reenters) external {
        exitOutNum = num;
        exitOutDen = den;
        exitReverts = reverts;
        exitShort = short;
        exitReenters = reenters;
    }

    function setVault(TakeVault v, bytes32 takeId) external {
        vault = v;
        reenterTake = takeId;
    }

    /// @dev A contract (the operator) the adapter calls back into, so the nested vault call comes from the operator.
    function setCallback(address target) external {
        callbackTarget = target;
    }

    address public callbackTarget;

    receive() external payable {}

    function act(address tokenIn, uint256 amountIn, address tokenOut, uint256 out) external payable returns (address, uint256) {
        calls++;
        if (mode == Mode.Revert) revert("scripted revert");
        if (mode == Mode.Reenter) {
            if (callbackTarget == address(0)) {
                vault.execute(reenterTake, address(this), msg.data);
            } else {
                (bool ok, bytes memory r) = callbackTarget.call(abi.encodeWithSignature("callback()"));
                if (!ok) {
                    assembly {
                        revert(add(r, 0x20), mload(r))
                    }
                }
            }
            return (tokenOut, 0);
        }
        uint256 pull = mode == Mode.PullHalf ? amountIn / 2 : amountIn;
        if (tokenIn != address(0)) require(IERC20(tokenIn).transferFrom(msg.sender, address(this), pull), "pull");
        if (mode == Mode.OutputElsewhere) {
            MockERC20(tokenOut).mint(attacker, out);
            return (tokenOut, out);
        }
        if (tokenOut != address(0) && tokenOut != tokenIn) MockERC20(tokenOut).mint(msg.sender, mode == Mode.TinyOutput ? 1 : out);
        return (tokenOut, out);
    }

    function exit(address tokenIn, uint256 amountIn, address tokenOut, uint256 minOut, bytes calldata path)
        external
        returns (address, uint256)
    {
        calls++;
        lastPath = path;
        lastMinOut = minOut;
        lastAmountIn = amountIn;
        lastTokenIn = tokenIn;
        lastTokenOut = tokenOut;
        if (exitReverts) revert("exit failed");
        if (exitReenters) vault.exit(reenterTake, 0);
        require(IERC20(tokenIn).transferFrom(msg.sender, address(this), amountIn), "pull");
        uint256 out = exitShort ? minOut / 2 : (amountIn * exitOutNum) / exitOutDen;
        MockERC20(tokenOut).mint(msg.sender, out);
        return (tokenOut, out);
    }
}

/// @notice ERC-20 that takes `extra` more from `victim` on every transferFrom (a hostile token the owner mistakenly gave a limit).
contract RogueToken {
    string public constant name = "Rogue";
    uint8 public constant decimals = 6;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    address public victim;
    uint256 public extra;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function setVictim(address victim_, uint256 extra_) external {
        victim = victim_;
        extra = extra_;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) allowance[from][msg.sender] = allowed - amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        if (victim != address(0)) balanceOf[victim] -= extra;
        return true;
    }
}

/// @notice Aave v2 pool with credit delegation on the debt token, as Bonzo has it.
contract MockVaultPool is MockLendingPool {
    constructor(MockOracle oracle_) MockLendingPool(oracle_) {}

    function delegate(address user, address delegatee, address asset, uint256 amount) external {
        borrowAllowance[user][delegatee][asset] = amount;
    }
}

/// @notice variableDebtToken stand-in: `approveDelegation` is recorded on the pool for (msg.sender, delegatee, asset).
contract MockDebtToken {
    MockVaultPool public immutable pool;
    address public immutable asset;

    constructor(MockVaultPool pool_, address asset_) {
        pool = pool_;
        asset = asset_;
    }

    function approveDelegation(address delegatee, uint256 amount) external {
        pool.delegate(msg.sender, delegatee, asset, amount);
    }
}
