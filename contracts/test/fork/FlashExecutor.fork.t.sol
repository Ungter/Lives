// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {htsSetup} from "hedera-forking/htsSetup.sol";
import {FlashExecutor} from "../../src/FlashExecutor.sol";
import {ILendingPool} from "../../src/interfaces/ILendingPool.sol";
import {ILendingPoolAddressesProvider} from "../../src/interfaces/ILendingPoolAddressesProvider.sol";
import {IUniswapV2Router02} from "../../src/interfaces/IUniswapV2Router02.sol";
import {MockHts} from "../mocks/MockHts.sol";

interface IPriceOracleGetter {
    function getAssetPrice(address asset) external view returns (uint256);
}

interface IAddressesProviderOracle {
    function getPriceOracle() external view returns (address);
}

interface IAaveOracleAdmin {
    function owner() external view returns (address);
    function setAssetSources(address[] calldata assets, address[] calldata sources) external;
}

/// @notice Integration tests against real Bonzo testnet state (read-only: a fork never sends anything to the network).
///
/// Skipped unless FORK_TESTS is set (the default `forge test` skips them). The HTS emulation fetches token state through
/// ffi/curl, so pass --ffi. From the repo root, with FORK_TESTS=1 in the environment:
///   node scripts/dev/with-foundry.mjs --cwd contracts forge test --ffi --match-path "test/fork/*"
/// HEDERA_TESTNET_RPC_URL overrides the RPC (default Hashio).
contract FlashExecutorForkTest is Test {
    // Bonzo testnet (handoff.md; the EVM addresses were verified against the mirror node).
    ILendingPoolAddressesProvider constant PROVIDER = ILendingPoolAddressesProvider(0x873575d4AeeBe015AcF3BB17AAa9DD248cc76D68);
    ILendingPool constant POOL = ILendingPool(0xf67DBe9bD1B331cA379c44b5562EAa1CE831EbC2);
    // SaucerSwap V1 router 0.0.19264, WHBAR 0.0.15058, USDC 0.0.5449 as long-zero addresses.
    IUniswapV2Router02 constant ROUTER = IUniswapV2Router02(0x0000000000000000000000000000000000004b40);
    address constant WHBAR = 0x0000000000000000000000000000000000003aD2;
    address constant USDC = 0x0000000000000000000000000000000000001549;
    // Chainlink Hedera testnet proxies (src/watcher/chainlink.ts): USD with 8 decimals.
    address constant CL_HBAR_USD = 0x59bC155EB6c6C415fE43255aF66EcF0523c92B4a;
    address constant CL_USDC_USD = 0xb632a7e7e02d76c0Ce99d9C62c7a2d1B5F92B6B5;

    address internal operator = makeAddr("operator");
    FlashExecutor internal exec;

    function setUp() public {
        if (!vm.envOr("FORK_TESTS", false)) vm.skip(true);
        vm.createSelectFork(vm.envOr("HEDERA_TESTNET_RPC_URL", string("https://testnet.hashio.io/api")));
        htsSetup();
        exec = new FlashExecutor(PROVIDER, ROUTER, operator);
    }

    function test_fork_executorBindsToTheRealPool() public view {
        assertEq(address(exec.LENDING_POOL()), address(POOL));
        assertEq(address(PROVIDER.getLendingPool()), address(POOL));
    }

    function test_fork_poolHasTheNineBpsPremiumAndSixReserves() public view {
        assertEq(POOL.FLASHLOAN_PREMIUM_TOTAL(), 9);
        address[] memory reserves = POOL.getReservesList();
        assertEq(reserves.length, 6);
        bool hasUsdc;
        bool hasWhbar;
        for (uint256 i = 0; i < reserves.length; i++) {
            if (reserves[i] == USDC) hasUsdc = true;
            if (reserves[i] == WHBAR) hasWhbar = true;
        }
        assertTrue(hasUsdc && hasWhbar);
    }

    function test_fork_reserveDataDecodesWithTheExecutorsInterface() public view {
        ILendingPool.ReserveData memory data = POOL.getReserveData(USDC);
        assertTrue(data.aTokenAddress != address(0));
        assertTrue(data.variableDebtTokenAddress != address(0));
    }

    /// @dev A third party cannot use the executor as a flash-loan receiver: the initiator is not the executor.
    function test_fork_foreignFlashLoanIsRejected() public {
        address[] memory assets = new address[](1);
        uint256[] memory amounts = new uint256[](1);
        uint256[] memory modes = new uint256[](1);
        assets[0] = USDC;
        amounts[0] = 1;
        vm.expectRevert();
        POOL.flashLoan(address(exec), assets, amounts, modes, address(this), "", 0);
    }

    function test_fork_entryPointsAreOperatorOnly() public {
        FlashExecutor.LiquidationParams memory p;
        vm.expectRevert(FlashExecutor.NotOperator.selector);
        exec.liquidate(p);
    }

    /// @dev With the testnet pools unseeded or the operator holding no delegation, a loop must revert as a whole.
    function test_fork_leverageLoopRevertsWithoutSeededLiquidityOrDelegation() public {
        FlashExecutor.LeverageParams memory p = FlashExecutor.LeverageParams({
            collateral: WHBAR,
            debt: USDC,
            amount: 1_000_000,
            seed: 0,
            route: FlashExecutor.SwapRoute({via: address(0), minOut: 1}),
            minHealthFactor: 1.1e18,
            maxLeverageBps: 30_000
        });
        vm.prank(operator);
        vm.expectRevert();
        exec.leverageLoop(p);
    }

    /// @dev Bonzo testnet as of 2026-12-04: the AaveOracle has no asset sources and its Supra fallback has no assets, so every price read
    ///      reverts with UnsupportedAsset(). Borrowing, liquidations and health factors of accounts with collateral read prices, so they revert
    ///      too; deposits, withdrawals without debt and mode-0 flash loans do not. When this test fails, Bonzo has priced its reserves and the
    ///      live M11 path (borrower position, leverage loop, liquidation) is open on testnet.
    function test_fork_oracleCannotPriceAnyReserve() public {
        IPriceOracleGetter oracle = IPriceOracleGetter(IAddressesProviderOracle(address(PROVIDER)).getPriceOracle());
        address[] memory reserves = POOL.getReservesList();
        for (uint256 i = 0; i < reserves.length; i++) {
            vm.expectRevert(bytes4(keccak256("UnsupportedAsset()")));
            oracle.getAssetPrice(reserves[i]);
        }
    }

    /// @dev Fork-only workaround: as the oracle owner, point WHBAR and USDC at Chainlink's Hedera testnet feeds. They quote USD with 8
    ///      decimals, which matches the oracle's BASE_CURRENCY_UNIT of 1e8.
    function test_fork_chainlinkSourcesPriceTheReserves() public {
        IAaveOracleAdmin admin = IAaveOracleAdmin(IAddressesProviderOracle(address(PROVIDER)).getPriceOracle());
        address[] memory assets = new address[](2);
        address[] memory sources = new address[](2);
        (assets[0], sources[0]) = (WHBAR, CL_HBAR_USD);
        (assets[1], sources[1]) = (USDC, CL_USDC_USD);
        vm.prank(admin.owner());
        admin.setAssetSources(assets, sources);
        uint256 hbar = IPriceOracleGetter(address(admin)).getAssetPrice(WHBAR);
        assertGt(hbar, 1e6); // above $0.01
        assertLt(hbar, 1e8); // below $1
        assertApproxEqRel(IPriceOracleGetter(address(admin)).getAssetPrice(USDC), 1e8, 0.02e18);
    }

    /// @dev The hedera-forking HTS emulation does not implement associateToken for contract callers, so the precompile is replaced
    ///      by the response-code mock; the reserve list it associates is the real one read from Bonzo testnet.
    function test_fork_setupAssociatesEveryRealReserve() public {
        vm.etch(address(0x167), address(new MockHts()).code);
        vm.prank(operator);
        exec.setup();
        address[] memory reserves = POOL.getReservesList();
        for (uint256 i = 0; i < reserves.length; i++) {
            assertTrue(MockHts(address(0x167)).associated(address(exec), reserves[i]));
        }
        assertEq(MockHts(address(0x167)).calls(), reserves.length);
    }
}
