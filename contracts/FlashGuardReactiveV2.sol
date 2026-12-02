// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { AbstractReactive } from "../lib/reactive-lib-omni/src/base/AbstractReactive.sol";
import { ISystemContract } from "../lib/reactive-lib-omni/src/interfaces/ISystemContract.sol";

/// @title FlashGuardReactiveV2
/// @notice Subscribes directly to a real Uniswap V3 Pool's Swap events on Base Sepolia (200ms blocks)
///         plus FlashGuardVaultV2 order lifecycle events. Evaluates Bracket (SL/TP) & Dynamic Trailing
///         Stop-Loss orders on-chain and dispatches Reactive Omni callbacks for atomic Uniswap V3 swaps.
contract FlashGuardReactiveV2 is AbstractReactive {
    uint256 public constant BASE_SEPOLIA_CHAIN_ID = 84532;
    uint64 public constant CALLBACK_GAS_LIMIT = 800_000;

    // Uniswap V3 Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)
    uint256 private constant UNISWAP_V3_SWAP_TOPIC0 =
        uint256(keccak256("Swap(address,address,int256,int256,uint160,uint128,int24)"));

    uint256 private constant ORDER_CREATED_TOPIC0 =
        uint256(keccak256("OrderCreated(uint256,address,bool,uint256,int24,int24,int24,int24,uint256)"));

    uint256 private constant ORDER_CANCELLED_TOPIC0 =
        uint256(keccak256("OrderCancelled(uint256,address)"));

    struct TrackedOrder {
        bool sellWeth;
        int24 triggerAboveTick;
        int24 triggerBelowTick;
        int24 trailingDeltaTicks;
        int24 bestTick;
        uint256 deadline;
        bool active;
    }

    address public immutable OWNER;
    address public immutable UNISWAP_V3_POOL;
    address public vault;
    bool public subscribed;

    mapping(uint256 => TrackedOrder) public trackedOrders;
    uint256[] public activeOrderIds;

    int24 public lastObservedTick;
    uint160 public lastObservedSqrtPriceX96;
    uint256 public swapsObserved;
    uint256 public ratchetsPerformed;
    uint256 public callbacksRequested;

    event VaultConfigured(address indexed vault, address indexed pool);
    event TrailingStopRatcheted(uint256 indexed orderId, int24 newBestTick, int24 newTriggerTick);
    event TriggerDispatched(
        uint256 indexed orderId,
        int24 triggerTick,
        uint256 originBlock,
        uint256 reactiveTimestamp
    );

    error OnlyOwner();
    error AlreadyConfigured();
    error InvalidVault();

    constructor(address uniswapV3Pool_) payable {
        OWNER = msg.sender;
        UNISWAP_V3_POOL = uniswapV3Pool_;
    }

    function configureAndSubscribe(address vault_) external {
        if (msg.sender != OWNER) revert OnlyOwner();
        if (subscribed) revert AlreadyConfigured();
        if (vault_ == address(0)) revert InvalidVault();

        vault = vault_;
        subscribed = true;
        emit VaultConfigured(vault_, UNISWAP_V3_POOL);

        // 1. Live Uniswap V3 Pool Swap events on Base Sepolia
        SYSTEM.subscribe(
            BASE_SEPOLIA_CHAIN_ID,
            UNISWAP_V3_POOL,
            UNISWAP_V3_SWAP_TOPIC0,
            REACTIVE_IGNORE,
            REACTIVE_IGNORE,
            REACTIVE_IGNORE
        );
        // 2. OrderCreated events from FlashGuardVaultV2
        SYSTEM.subscribe(
            BASE_SEPOLIA_CHAIN_ID,
            vault_,
            ORDER_CREATED_TOPIC0,
            REACTIVE_IGNORE,
            REACTIVE_IGNORE,
            REACTIVE_IGNORE
        );
        // 3. OrderCancelled events from FlashGuardVaultV2
        SYSTEM.subscribe(
            BASE_SEPOLIA_CHAIN_ID,
            vault_,
            ORDER_CANCELLED_TOPIC0,
            REACTIVE_IGNORE,
            REACTIVE_IGNORE,
            REACTIVE_IGNORE
        );
    }

    function react(LogRecord calldata log_) external override onlySystem {
        if (log_.contractAddress == vault) {
            if (log_.topic0 == ORDER_CREATED_TOPIC0) {
                uint256 orderId = log_.topic1;
                (
                    bool sellWeth,
                    ,
                    int24 triggerAboveTick,
                    int24 triggerBelowTick,
                    int24 trailingDeltaTicks,
                    int24 initialTick,
                    uint256 deadline
                ) = abi.decode(log_.data, (bool, uint256, int24, int24, int24, int24, uint256));

                trackedOrders[orderId] = TrackedOrder({
                    sellWeth: sellWeth,
                    triggerAboveTick: triggerAboveTick,
                    triggerBelowTick: triggerBelowTick,
                    trailingDeltaTicks: trailingDeltaTicks,
                    bestTick: initialTick,
                    deadline: deadline,
                    active: true
                });
                activeOrderIds.push(orderId);
            } else if (log_.topic0 == ORDER_CANCELLED_TOPIC0) {
                uint256 orderId = log_.topic1;
                trackedOrders[orderId].active = false;
            }
            return;
        }

        if (log_.contractAddress == UNISWAP_V3_POOL && log_.topic0 == UNISWAP_V3_SWAP_TOPIC0) {
            (, , uint160 sqrtPriceX96, , int24 tick) =
                abi.decode(log_.data, (int256, int256, uint160, uint128, int24));

            lastObservedTick = tick;
            lastObservedSqrtPriceX96 = sqrtPriceX96;
            swapsObserved += 1;

            uint256 i = 0;
            while (i < activeOrderIds.length) {
                uint256 orderId = activeOrderIds[i];
                TrackedOrder storage o = trackedOrders[orderId];

                if (!o.active || block.timestamp > o.deadline) {
                    o.active = false;
                    activeOrderIds[i] = activeOrderIds[activeOrderIds.length - 1];
                    activeOrderIds.pop();
                    continue;
                }

                // Dynamic on-chain Trailing Stop-Loss ratcheting
                if (o.trailingDeltaTicks > 0) {
                    if (o.sellWeth && tick < o.bestTick) {
                        // WETH price rose (tick dropped): tighten upper-tick stop-loss
                        o.bestTick = tick;
                        o.triggerAboveTick = tick + o.trailingDeltaTicks;
                        ratchetsPerformed += 1;
                        emit TrailingStopRatcheted(orderId, tick, o.triggerAboveTick);
                    } else if (!o.sellWeth && tick > o.bestTick) {
                        // WETH price fell (tick rose): tighten lower-tick buy-back stop
                        o.bestTick = tick;
                        o.triggerBelowTick = tick - o.trailingDeltaTicks;
                        ratchetsPerformed += 1;
                        emit TrailingStopRatcheted(orderId, tick, o.triggerBelowTick);
                    }
                }

                bool hitAbove = (o.triggerAboveTick != type(int24).max && tick >= o.triggerAboveTick);
                bool hitBelow = (o.triggerBelowTick != type(int24).min && tick <= o.triggerBelowTick);

                if (hitAbove || hitBelow) {
                    o.active = false;
                    activeOrderIds[i] = activeOrderIds[activeOrderIds.length - 1];
                    activeOrderIds.pop();

                    bytes memory payload = abi.encodeWithSignature(
                        "executeOrder(address,uint256,int24,uint256,uint256)",
                        address(0),
                        orderId,
                        tick,
                        log_.blockNumber,
                        block.timestamp
                    );

                    SYSTEM.requestCallbackV_1_0(
                        ISystemContract.CallbackConfiguration_V_1_0({
                            chainId: BASE_SEPOLIA_CHAIN_ID,
                            recipient: vault,
                            gasLimit: CALLBACK_GAS_LIMIT,
                            payload: payload
                        })
                    );

                    callbacksRequested += 1;
                    emit TriggerDispatched(orderId, tick, log_.blockNumber, block.timestamp);
                    continue;
                }

                i++;
            }
        }
    }

    function activeOrderCount() external view returns (uint256) {
        return activeOrderIds.length;
    }

    function coverDebt() external {
        _coverDebt();
    }
}
