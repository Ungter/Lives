// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {FlashExecutor} from "../../src/FlashExecutor.sol";
import {ILendingPoolAddressesProvider} from "../../src/interfaces/ILendingPoolAddressesProvider.sol";
import {IUniswapV2Router02} from "../../src/interfaces/IUniswapV2Router02.sol";
import {HalmosBase} from "./FlashExecutor.halmos.t.sol";

/// @notice S7: FlashExecutor with a TakeVault registered through `setVault`. Run from contracts/: `halmos --contract FlashExecutorVaultHalmos`.
///
/// For every input: (1) only the operator and the registered vault reach the four strategy entry points (and never address(0) while no
/// vault is registered); (2) when the vault calls, each strategy keeps every check the operator path has (health factor, minOut, repayment of
/// loan + premium, leverage cap, minProfit) and ends with no token left in the executor; (3) the outputs return to the vault, never to the
/// operator; (4) the vault has no administrative power (setVault, setOperator, sweep, setup, associate). The position owner on the pool is
/// the caller (`msg.sender`), which is the vault: the executor passes `onBehalfOf = _positionOwner = msg.sender` to every pool call, and the
/// Foundry suite checks it against an accounting pool (`FlashExecutorVaultCallerTest`).
abstract contract VaultCallerBase is HalmosBase {
    address internal constant VAULT = address(0x7A4E);

    function _worldWithVault() internal {
        _world();
        vm.prank(OPERATOR);
        exec.setVault(VAULT);
    }

    function _assertNothingWithOperator() internal view {
        assert(tA.balanceOf(OPERATOR) == 0 && tB.balanceOf(OPERATOR) == 0 && aA.balanceOf(OPERATOR) == 0 && aB.balanceOf(OPERATOR) == 0);
    }

    function _propVaultDeleverage() internal {
        _worldWithVault();
        FlashExecutor.DeleverageParams memory p = FlashExecutor.DeleverageParams({
            collateral: address(tB),
            debt: address(tA),
            amount: _u64("amount"),
            collateralAmount: svm.createUint256("collateralAmount"),
            route: _route(),
            minHealthFactor: svm.createUint256("minHf")
        });
        aB.mint(VAULT, _u64("aBalance"));
        vm.prank(VAULT);
        aB.approve(address(exec), type(uint256).max);

        vm.prank(VAULT);
        try exec.deleverage(p) {
            _onSuccess();
            assert(p.minHealthFactor >= 1e18);
            assert(pool.debt() == 0 || pool.hf() >= p.minHealthFactor);
            _assertSwapChecked(p.route.minOut);
            _assertRepaid(p.amount);
            _assertNothingStranded();
            _assertNothingWithOperator(); // whatever is left goes back to the vault
        } catch {}
    }

    function _propVaultLeverage() internal {
        _worldWithVault();
        FlashExecutor.LeverageParams memory p = FlashExecutor.LeverageParams({
            collateral: address(tB),
            debt: address(tA),
            amount: _u64("amount"),
            seed: _u64("seed"),
            route: _route(),
            minHealthFactor: svm.createUint256("minHf"),
            maxLeverageBps: svm.createUint256("maxLeverageBps")
        });
        vm.assume(p.maxLeverageBps < 2 ** 32);
        tB.mint(VAULT, p.seed);
        vm.prank(VAULT);
        tB.approve(address(exec), type(uint256).max);

        vm.prank(VAULT);
        try exec.leverageLoop(p) {
            _onSuccess();
            assert(p.minHealthFactor >= 1e18 && pool.hf() >= p.minHealthFactor);
            assert(pool.debt() < pool.coll() && pool.coll() * 10_000 <= p.maxLeverageBps * (pool.coll() - pool.debt()));
            _assertSwapChecked(p.route.minOut);
            _assertRepaid(p.amount);
            _assertNothingStranded();
            _assertNothingWithOperator();
        } catch {}
    }
}

contract FlashExecutorVaultHalmos is VaultCallerBase {
    function check_vault_deleverage_checks() public {
        _propVaultDeleverage();
    }

    function check_vault_leverageLoop_checks() public {
        _propVaultLeverage();
    }

    /// Nobody but the operator and the registered vault reaches an entry point.
    function check_entryPoints_onlyOperatorOrVault(address caller) public {
        _worldWithVault();
        vm.assume(caller != OPERATOR && caller != VAULT);
        _allEntryPointsRevert(caller);
    }

    /// With no vault registered, address(0) is not a vault: the zero address is locked out like everyone else.
    function check_entryPoints_zeroAddressIsNotAVault(address caller) public {
        _world();
        vm.assume(caller != OPERATOR);
        _allEntryPointsRevert(caller);
        _allEntryPointsRevert(address(0));
    }

    /// Replacing the vault revokes the old one.
    function check_replacedVault_losesAccess(address newVault) public {
        _worldWithVault();
        vm.assume(newVault != VAULT && newVault != OPERATOR);
        vm.prank(OPERATOR);
        exec.setVault(newVault);
        _allEntryPointsRevert(VAULT);
    }

    /// The vault can run strategies, not administer the executor.
    function check_vault_hasNoAdministrativePower(address other) public {
        _worldWithVault();
        vm.prank(VAULT);
        try exec.setVault(other) {
            assert(false);
        } catch {}
        vm.prank(VAULT);
        try exec.setOperator(VAULT) {
            assert(false);
        } catch {}
        vm.prank(VAULT);
        try exec.sweep(address(tA)) {
            assert(false);
        } catch {}
        vm.prank(VAULT);
        try exec.associate(address(tA)) {
            assert(false);
        } catch {}
        vm.prank(VAULT);
        try exec.setup() {
            assert(false);
        } catch {}
        assert(exec.operator() == OPERATOR && exec.vault() == VAULT);
    }

    function _allEntryPointsRevert(address caller) internal {
        FlashExecutor.LeverageParams memory lp;
        FlashExecutor.DeleverageParams memory dp;
        FlashExecutor.CollateralSwapParams memory cp;
        FlashExecutor.LiquidationParams memory xp;
        vm.prank(caller);
        try exec.leverageLoop(lp) {
            assert(false);
        } catch {}
        vm.prank(caller);
        try exec.deleverage(dp) {
            assert(false);
        } catch {}
        vm.prank(caller);
        try exec.collateralSwap(cp) {
            assert(false);
        } catch {}
        vm.prank(caller);
        try exec.liquidate(xp) {
            assert(false);
        } catch {}
    }
}

/// @notice Reachability of the vault success paths (expected to FAIL under `halmos --function ^reach_`).
contract FlashExecutorVaultHalmosReach is VaultCallerBase {
    function _onSuccess() internal pure override {
        assert(false);
    }

    function reach_vault_deleverage() public {
        _propVaultDeleverage();
    }

    function reach_vault_leverageLoop() public {
        _propVaultLeverage();
    }
}

/// @dev Sweeps every output to the operator instead of the caller: a vault call would strand its own funds with the operator.
contract BrokenSweepsToOperator is FlashExecutor {
    constructor(ILendingPoolAddressesProvider p, IUniswapV2Router02 r, address op) FlashExecutor(p, r, op) {}

    function _sweep(address token, address) internal override {
        super._sweep(token, operator);
    }
}

contract FlashExecutorVaultHalmosBroken is VaultCallerBase {
    function _make(ILendingPoolAddressesProvider provider, IUniswapV2Router02 r, address op) internal override returns (FlashExecutor) {
        return new BrokenSweepsToOperator(provider, r, op);
    }

    function checkBroken_vault_deleverage_outputsToVault() public {
        _propVaultDeleverage();
    }

    function checkBroken_vault_leverageLoop_outputsToVault() public {
        _propVaultLeverage();
    }
}
