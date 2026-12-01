# FlashGuard Omni — Architecture & Security Notes

## 1. Uniswap V3 Tick Direction Semantics (Base Sepolia 0.05% Pool)

On Base Sepolia (`84532`), the live Uniswap V3 0.05% pool (`0x94bfc0574FF48E92cE43d495376C477B1d0EEeC0`) orders its tokens as:
- `token0`: **USDC** (`0x036CbD53842c5426634e7929541eC2318f3dCF7e`, 6 decimals)
- `token1`: **WETH** (`0x4200000000000000000000000000000000000006`, 18 decimals)

Because Uniswap V3 defines `price = token1 / token0 = WETH / USDC`:
- **WETH rallies (more USDC per WETH)** → `WETH / USDC` decreases → **`tick` moves DOWN**.
- **WETH drops (fewer USDC per WETH)** → `WETH / USDC` increases → **`tick` moves UP**.

`FlashGuardReactiveV2` handles both directions explicitly:
- `triggerAboveTick` (`tick >= triggerAboveTick`): protects WETH holders against a WETH price drop (Stop-Loss) or triggers USDC buyers on a dip.
- `triggerBelowTick` (`tick <= triggerBelowTick`): triggers WETH sellers on a rally (Take-Profit) or protects USDC holders against WETH spiking.

## 2. Dynamic On-Chain Trailing Stop-Loss State Machine

When `trailingDeltaTicks > 0`:
1. At `OrderCreated`, `FlashGuardVaultV2` reads live `POOL.slot0()` and emits `initialTick`.
2. `FlashGuardReactiveV2` stores `bestTick = initialTick` and sets the initial trailing stop at `initialTick + trailingDeltaTicks` (for WETH sellers) or `initialTick - trailingDeltaTicks` (for USDC sellers).
3. On every subsequent Uniswap V3 `Swap`:
   - If `sellWeth && tick < bestTick`: WETH rallied → `bestTick = tick`, `triggerAboveTick = tick + trailingDeltaTicks`, emits `TrailingStopRatcheted`.
   - If `!sellWeth && tick > bestTick`: WETH dipped → `bestTick = tick`, `triggerBelowTick = tick - trailingDeltaTicks`, emits `TrailingStopRatcheted`.
4. If the market then reverses past the tightened stop tick, `FlashGuardReactiveV2` immediately dispatches `SYSTEM.requestCallbackV_1_0` to settle the order via `SwapRouter02`.

## 3. Security Checklist

| Vector | Mitigation | Verified By |
|---|---|---|
| Spoofed callback execution | `onlyServiceProvider` + `onlyCallbackSender` | `test/flashguard.test.mjs` (`NotAuthorized`) |
| Spoofed `react()` call | `onlySystem` (`0x8888...8888`) | `test/flashguard.test.mjs` (`NotAuthorized`) |
| Reentrancy during swap | CEI state update + `nonReentrant` lock | `FlashGuardVaultV2.sol` |
| Unauthorized order cancellation | `order.owner != msg.sender` revert | `test/flashguard.test.mjs` (`NotOrderOwner`) |
| Base Sepolia 200ms block drift | Strict `block.timestamp` deadlines | `test/flashguard.test.mjs` (`InvalidDeadline`) |
| Double callback execution | `o.active = false` + swap-and-pop before callback dispatch & on-chain `order.active` check | `FlashGuardReactiveV2.sol` + `FlashGuardVaultV2.sol` |
