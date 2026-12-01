// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { AbstractCallback } from "../lib/reactive-lib-omni/src/base/AbstractCallback.sol";
import { IPayable } from "../lib/reactive-lib-omni/src/interfaces/IPayable.sol";

interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

interface IWETH9 is IERC20 {
    function deposit() external payable;
    function withdraw(uint256 wad) external;
}

/// @notice Uniswap V3 SwapRouter02 interface (7-field struct, no deadline in struct)
interface ISwapRouter02 {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params)
        external
        payable
        returns (uint256 amountOut);
}

interface IUniswapV3Pool {
    function slot0()
        external
        view
        returns (
            uint160 sqrtPriceX96,
            int24 tick,
            uint16 observationIndex,
            uint16 observationCardinality,
            uint16 observationCardinalityNext,
            uint8 feeProtocol,
            bool unlocked
        );
}

/// @title FlashGuardVaultV2
/// @notice Non-custodial Stop-Loss, Take-Profit, and Trailing Stop-Loss Vault on Base Sepolia
///         executing real swaps on Uniswap V3 SwapRouter02 via Reactive Omni callbacks.
contract FlashGuardVaultV2 is AbstractCallback {
    struct Order {
        address owner;
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint256 minAmountOut;
        int24 triggerAboveTick;   // type(int24).max = disabled
        int24 triggerBelowTick;   // type(int24).min = disabled
        int24 trailingDeltaTicks; // 0 = disabled
        uint256 deadline;         // block.timestamp (Base Sepolia 200ms block compliant)
        bool active;
        bool executed;
        uint256 amountOut;
        int24 executedTick;
        uint256 originBlock;
        uint256 executedBlock;
        uint256 latencySeconds;
    }

    address public immutable OWNER;
    IWETH9 public immutable WETH;
    IERC20 public immutable USDC;
    ISwapRouter02 public immutable SWAP_ROUTER;
    IUniswapV3Pool public immutable POOL;
    uint24 public immutable POOL_FEE;

    uint256 public nextOrderId = 1;
    uint256 private _locked = 1;
    mapping(uint256 => Order) public orders;

    event OrderCreated(
        uint256 indexed orderId,
        address indexed owner,
        bool sellWeth,
        uint256 amountIn,
        int24 triggerAboveTick,
        int24 triggerBelowTick,
        int24 trailingDeltaTicks,
        int24 initialTick,
        uint256 deadline
    );

    event OrderCancelled(uint256 indexed orderId, address indexed owner);

    event OrderExecuted(
        uint256 indexed orderId,
        address indexed owner,
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 amountOut,
        int24 triggerTick,
        uint256 originBlock,
        uint256 executedBlock,
        uint256 originTimestamp,
        uint256 executedTimestamp
    );

    error ReentrantCall();
    error InvalidAmount();
    error InvalidPair();
    error InvalidTriggerConfig();
    error InvalidDeadline();
    error NotOrderOwner();
    error OrderNotActive();
    error OrderExpired();
    error TransferFailedCustom();

    modifier nonReentrant() {
        if (_locked != 1) revert ReentrantCall();
        _locked = 2;
        _;
        _locked = 1;
    }

    constructor(
        IPayable callbackProxy_,
        address callbackSender_,
        address weth_,
        address usdc_,
        address swapRouter_,
        address pool_,
        uint24 poolFee_
    ) payable AbstractCallback(callbackProxy_, callbackSender_) {
        OWNER = msg.sender;
        WETH = IWETH9(weth_);
        USDC = IERC20(usdc_);
        SWAP_ROUTER = ISwapRouter02(swapRouter_);
        POOL = IUniswapV3Pool(pool_);
        POOL_FEE = poolFee_;
    }

    /// @notice Deposit ETH (auto-wrapped to WETH) to create a Stop-Loss / Take-Profit / Trailing Stop order into USDC.
    function createOrderETH(
        int24 triggerAboveTick,
        int24 triggerBelowTick,
        int24 trailingDeltaTicks,
        uint256 minAmountOut,
        uint256 deadline
    ) external payable nonReentrant returns (uint256 orderId) {
        if (msg.value == 0) revert InvalidAmount();
        WETH.deposit{ value: msg.value }();
        orderId = _createOrder(
            msg.sender,
            address(WETH),
            address(USDC),
            true,
            msg.value,
            triggerAboveTick,
            triggerBelowTick,
            trailingDeltaTicks,
            minAmountOut,
            deadline
        );
    }

    /// @notice Deposit WETH or USDC to create a Stop-Loss / Take-Profit / Trailing Stop order.
    function createOrderToken(
        address tokenIn,
        uint256 amountIn,
        int24 triggerAboveTick,
        int24 triggerBelowTick,
        int24 trailingDeltaTicks,
        uint256 minAmountOut,
        uint256 deadline
    ) external nonReentrant returns (uint256 orderId) {
        if (amountIn == 0) revert InvalidAmount();
        bool sellWeth;
        address tokenOut;
        if (tokenIn == address(WETH)) {
            sellWeth = true;
            tokenOut = address(USDC);
        } else if (tokenIn == address(USDC)) {
            sellWeth = false;
            tokenOut = address(WETH);
        } else {
            revert InvalidPair();
        }

        if (!IERC20(tokenIn).transferFrom(msg.sender, address(this), amountIn)) {
            revert TransferFailedCustom();
        }

        orderId = _createOrder(
            msg.sender,
            tokenIn,
            tokenOut,
            sellWeth,
            amountIn,
            triggerAboveTick,
            triggerBelowTick,
            trailingDeltaTicks,
            minAmountOut,
            deadline
        );
    }

    function _createOrder(
        address owner_,
        address tokenIn_,
        address tokenOut_,
        bool sellWeth_,
        uint256 amountIn_,
        int24 triggerAboveTick_,
        int24 triggerBelowTick_,
        int24 trailingDeltaTicks_,
        uint256 minAmountOut_,
        uint256 deadline_
    ) internal returns (uint256 orderId) {
        if (deadline_ <= block.timestamp) revert InvalidDeadline();
        if (
            triggerAboveTick_ == type(int24).max &&
            triggerBelowTick_ == type(int24).min &&
            trailingDeltaTicks_ <= 0
        ) {
            revert InvalidTriggerConfig();
        }
        if (trailingDeltaTicks_ < 0) revert InvalidTriggerConfig();

        (, int24 currentTick,,,,,) = POOL.slot0();

        int24 resolvedAbove = triggerAboveTick_;
        int24 resolvedBelow = triggerBelowTick_;
        if (trailingDeltaTicks_ > 0) {
            if (sellWeth_ && resolvedAbove == type(int24).max) {
                resolvedAbove = currentTick + trailingDeltaTicks_;
            } else if (!sellWeth_ && resolvedBelow == type(int24).min) {
                resolvedBelow = currentTick - trailingDeltaTicks_;
            }
        }

        orderId = nextOrderId++;
        orders[orderId] = Order({
            owner: owner_,
            tokenIn: tokenIn_,
            tokenOut: tokenOut_,
            amountIn: amountIn_,
            minAmountOut: minAmountOut_,
            triggerAboveTick: resolvedAbove,
            triggerBelowTick: resolvedBelow,
            trailingDeltaTicks: trailingDeltaTicks_,
            deadline: deadline_,
            active: true,
            executed: false,
            amountOut: 0,
            executedTick: 0,
            originBlock: 0,
            executedBlock: 0,
            latencySeconds: 0
        });

        emit OrderCreated(
            orderId,
            owner_,
            sellWeth_,
            amountIn_,
            resolvedAbove,
            resolvedBelow,
            trailingDeltaTicks_,
            currentTick,
            deadline_
        );
    }

    /// @notice Cancel an active order and reclaim deposited tokens.
    function cancelOrder(uint256 orderId) external nonReentrant {
        Order storage order = orders[orderId];
        if (order.owner != msg.sender) revert NotOrderOwner();
        if (!order.active) revert OrderNotActive();

        order.active = false;
        uint256 refund = order.amountIn;
        order.amountIn = 0;

        emit OrderCancelled(orderId, msg.sender);

        if (!IERC20(order.tokenIn).transfer(msg.sender, refund)) {
            revert TransferFailedCustom();
        }
    }

    /// @notice Executed via Reactive Network callback when live Uniswap V3 Swap crosses a threshold.
    ///         Atomically swaps tokenIn -> tokenOut on Uniswap V3 SwapRouter02 and sends proceeds to order.owner.
    function executeOrder(
        address callbackSender,
        uint256 orderId,
        int24 triggerTick,
        uint256 originBlock,
        uint256 originTimestamp
    ) external nonReentrant onlyServiceProvider onlyCallbackSender(callbackSender) {
        Order storage order = orders[orderId];
        if (!order.active) revert OrderNotActive();
        if (block.timestamp > order.deadline) revert OrderExpired();

        order.active = false;
        order.executed = true;
        order.executedTick = triggerTick;
        order.originBlock = originBlock;
        order.executedBlock = block.number;
        order.latencySeconds = block.timestamp >= originTimestamp ? block.timestamp - originTimestamp : 0;

        uint256 amountIn = order.amountIn;
        IERC20(order.tokenIn).approve(address(SWAP_ROUTER), amountIn);

        uint256 amountOut = SWAP_ROUTER.exactInputSingle(
            ISwapRouter02.ExactInputSingleParams({
                tokenIn: order.tokenIn,
                tokenOut: order.tokenOut,
                fee: POOL_FEE,
                recipient: order.owner,
                amountIn: amountIn,
                amountOutMinimum: order.minAmountOut,
                sqrtPriceLimitX96: 0
            })
        );

        order.amountOut = amountOut;

        emit OrderExecuted(
            orderId,
            order.owner,
            order.tokenIn,
            order.tokenOut,
            amountIn,
            amountOut,
            triggerTick,
            originBlock,
            block.number,
            originTimestamp,
            block.timestamp
        );
    }

    function coverDebt() external {
        _coverDebt();
    }
}
