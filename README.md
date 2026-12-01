# FlashGuard Omni

> **Track 1: Every Second Counts** — Zero-mock, keeperless Stop-Loss, Take-Profit & Dynamic On-Chain Trailing Stop-Loss on **real Uniswap V3** (`Base Sepolia 200ms blocks ↔ Reactive Lasna`)

[![Live Interactive dApp](https://img.shields.io/badge/Live_dApp-GitHub_Pages-22c55e?style=flat-square)](https://kestrelforge849.github.io/flashguard-omni/)
[![Verified Contract](https://img.shields.io/badge/Blockscout-Verified_v0.8.39-38bdf8?style=flat-square)](https://base-sepolia.blockscout.com/address/0x6f77e581af8224e614eed01630da3995f4198cb2)
[![Demo Video](https://img.shields.io/badge/Demo_Video-60s_MP4-a855f7?style=flat-square)](https://raw.githubusercontent.com/kestrelforge849/flashguard-omni/main/demo_video.mp4)
[![License: MIT](https://img.shields.io/badge/License-MIT-slate?style=flat-square)](./LICENSE)

---

## Why Every Second Counts on Base Sepolia

Since the Denim upgrade, **Base Sepolia produces blocks every ~200 ms**. During volatile moves on Uniswap V3, traditional off-chain keeper bots suffer from RPC polling lag, centralized infrastructure downtime, and missed ticks.

| Dimension | Off-Chain Keeper Bot | Mock-Feed Hackathon Entry | **FlashGuard Omni** |
|---|---|---|---|
| Price Source | Centralized RPC polling | Manual `updatePrice()` mock | **Live Uniswap V3 Pool `Swap` events** (`int24 tick`) |
| Execution | Off-chain EOA submits tx | Refund deposited ETH | **Real atomic `SwapRouter02.exactInputSingle` (WETH ↔ USDC)** |
| Trailing Stop | Off-chain cron server | Not supported | **100% on-chain ratcheting on Reactive Lasna** |
| Base 200ms Safety | Block-number timers break | Often block-based | **Strict `block.timestamp` deadlines** |
| Measured Best Loop | 5–30s polling + relay | Simulated / unmeasured | **1,262 ms (6 Base Sepolia blocks)** |

---

## Architecture (3-Hop Reactive Omni Loop)

```mermaid
sequenceDiagram
    participant Pool as Uniswap V3 WETH/USDC 0.05% (Base Sepolia · 200ms)
    participant RSC as FlashGuardReactiveV2 (Reactive Lasna · ~1s)
    participant Proxy as Callback Proxy (Base Sepolia)
    participant Vault as FlashGuardVaultV2 (Base Sepolia)
    participant Router as Uniswap V3 SwapRouter02

    Pool->>RSC: Swap(..., sqrtPriceX96, liquidity, int24 tick)
    Note over RSC: react(LogRecord)<br/>1. Ratchet trailing stop if favorable<br/>2. Evaluate stop/take thresholds<br/>3. Swap-and-pop triggered orders
    RSC->>Proxy: SYSTEM.requestCallbackV_1_0(executeOrder)
    Proxy->>Vault: executeOrder(callbackSender, orderId, tick, originBlock, originTs)
    Note over Vault: onlyServiceProvider + onlyCallbackSender<br/>nonReentrant + block.timestamp <= deadline
    Vault->>Router: exactInputSingle(WETH ↔ USDC, minAmountOut)
    Router-->>Vault: Real USDC / WETH proceeds → User Wallet
```

Deep-dive technical notes, tick direction math, and security audit checklist are documented in [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md).

---

## Measured Live End-to-End Performance (5 Real Uniswap V3 Runs)

All 5 runs below executed on **Base Sepolia (Chain ID `84532`) ↔ Reactive Lasna (Chain ID `5318007`)** against the live Uniswap V3 WETH/USDC 0.05% pool (`0x94bfc0574FF48E92cE43d495376C477B1d0EEeC0`), with machine-readable proofs stored in [`deployments/live-proof.json`](./deployments/live-proof.json).

- **Best (Min) Latency:** **`1,262 ms`** (**6 Base Sepolia blocks**)
- **Median (P50) Latency:** **`1,941 ms`** (**8 Base Sepolia blocks**)
- **Average Latency:** **`2,544 ms`** across all 5 runs (first cold-warm run 5,561 ms; steady-state runs 1,262–2,016 ms)
- **On-Chain Trailing Stop Ratchet:** Verified (`ratchetsPerformed = 1`, favorable swap [`0xc3a706de...`](https://sepolia.basescan.org/tx/0xc3a706de64557273ca33dd3ba828c0499854fd8f66746558b38468df768a8ba9))

| Run | Scenario | Origin UniV3 Swap | Callback Settlement | Block Δ | Wall-Clock | Real Uniswap V3 Fill |
|---|---|---|---|---:|---:|---|
| 1 | Stop-Loss (`WETH → USDC`) | [`0x518991e1...`](https://sepolia.basescan.org/tx/0x518991e12a5df0eda674a5b0c7a11798ef1fc6a9a2d7a66e16af4cad75da20e8) | [`0x1f9f66b7...`](https://sepolia.basescan.org/tx/0x1f9f66b7d04f9d81892b2b8309d98ee4af9c403fcea3ba9f7330e11182e45261) | 26 | 5,561 ms | `0.0002 WETH` → `8.206755 USDC` |
| 2 | Take-Profit (`USDC → WETH`) | [`0x0a4cd60b...`](https://sepolia.basescan.org/tx/0x0a4cd60b938bcb8a0d3a28c4774e01b7fc0f3aed16832d1594d9b4e89b01384d) | [`0xd0a1e54c...`](https://sepolia.basescan.org/tx/0xd0a1e54cac837cb275f3423dcf35060957b15fb83bcb779ae20765f794ca371e) | 8 | 2,016 ms | `9.143945 USDC` → `0.0001577 WETH` |
| 3 | **Trailing Stop (Ratchet + SL)** | [`0xfe30c28a...`](https://sepolia.basescan.org/tx/0xfe30c28af86b57dedf18aab0a740ec00a3bc90ff93d7ad0a1748d76765776698) | [`0x995fd2fb...`](https://sepolia.basescan.org/tx/0x995fd2fb10eedb82979545cde198022df39792426e6eeabc633877877ebfb2a3) | **6** | **1,262 ms** | `0.0002 WETH` → `7.190062 USDC` |
| 4a | Batch Multi-Order `#1/2` | [`0xf3f5b768...`](https://sepolia.basescan.org/tx/0xf3f5b7684d6ea24281f760cd4c03a7e9d9e3478773b1496bde972e5b8d4c64ce) | [`0xa76a811c...`](https://sepolia.basescan.org/tx/0xa76a811c454b450d609a2b27023d18d39a29a81c38ed56193403ebb4bd219c13) | 8 | 1,941 ms | `0.00015 WETH` → `3.392687 USDC` |
| 4b | Batch Multi-Order `#2/2` | [`0xf3f5b768...`](https://sepolia.basescan.org/tx/0xf3f5b7684d6ea24281f760cd4c03a7e9d9e3478773b1496bde972e5b8d4c64ce) | [`0x6a2b3182...`](https://sepolia.basescan.org/tx/0x6a2b31825768b33cd9bd45eed75cd7f6bbfe5cbb5de6c6444944ccb5f56888a9) | 9 | 1,941 ms | `0.00015 WETH` → `3.101453 USDC` |

---

## Live Deployed Contracts

| Contract | Network | Address | Verification |
|---|---|---|---|
| **Uniswap V3 WETH/USDC 0.05% Pool** | Base Sepolia (`84532`) | [`0x94bfc0574FF48E92cE43d495376C477B1d0EEeC0`](https://sepolia.basescan.org/address/0x94bfc0574FF48E92cE43d495376C477B1d0EEeC0) | Official Uniswap |
| **Uniswap V3 `SwapRouter02`** | Base Sepolia (`84532`) | [`0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4`](https://sepolia.basescan.org/address/0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4) | Official Uniswap |
| **`FlashGuardVaultV2`** (`AbstractCallback`) | Base Sepolia (`84532`) | [`0x6f77e581af8224e614eed01630da3995f4198cb2`](https://base-sepolia.blockscout.com/address/0x6f77e581af8224e614eed01630da3995f4198cb2) | **Verified (Blockscout)** |
| **`FlashGuardReactiveV2`** (`AbstractReactive`) | Reactive Lasna (`5318007`) | [`0x3502cfe95f8737ad899361b6324f79ffbe78447a`](https://lasna.reactscan.net/address/0x3502cfe95f8737ad899361b6324f79ffbe78447a) | Subscribed (`0x675d52...`) |

---

## Repository Layout

```text
flashguard-omni/
├── contracts/
│   ├── FlashGuardVaultV2.sol       # Destination vault (AbstractCallback + SwapRouter02)
│   └── FlashGuardReactiveV2.sol    # Reactive engine (AbstractReactive + trailing stop)
├── lib/reactive-lib-omni/src/      # Vendored Reactive Omni base contracts & interfaces
├── scripts/
│   ├── compile.mjs                 # Cross-platform solc (--via-ir) compiler
│   ├── chains.mjs                  # Reactive Lasna chain definition
│   ├── deploy_v2.mjs               # Dual-chain Base Sepolia + Lasna deployer
│   ├── benchmark_v2.mjs            # 4-scenario / 5-run live Uniswap V3 benchmark
│   └── verify_blockscout.mjs       # Automated Blockscout standard-JSON verifier
├── test/
│   └── flashguard.test.mjs         # 12 live-chain & access-control regression tests
├── deployments/
│   └── live-proof.json             # Machine-readable deployment & 5-run proof
├── docs/
│   └── ARCHITECTURE.md             # Tick math, state machine, security & known limits
├── index.html                      # Live interactive Web3 dApp (GitHub Pages)
├── demo_video.mp4                  # 60-second animated walkthrough
├── package.json
└── LICENSE
```

---

## Reproducing Locally & Running Tests

```bash
npm install
npm run compile
npm test
```

`npm test` runs all **12 automated tests** (`node --test test/flashguard.test.mjs`) verifying ABI/bytecode integrity, Uniswap V3 `Swap` topic0 hashes, live immutables on Base Sepolia, unauthorized callback/cancel/react reverts, timestamp deadline enforcement, and all 5 settled benchmark orders on-chain.

To deploy a fresh instance and run a new 5-run live benchmark:
```bash
cp .env.example .env  # Add funded Base Sepolia & Lasna PRIVATE_KEY
npm run deploy
npm run benchmark
```

---

## Security Design & Known Limits

- **Two-Layer Callback Auth:** `FlashGuardVaultV2.executeOrder` enforces both `onlyServiceProvider` (`msg.sender == BaseSepoliaCallbackProxy`) and `onlyCallbackSender(callbackSender)` (verifying Reactive Network injected `_CALLBACK_SENDER == FlashGuardReactiveV2`).
- **Reentrancy & CEI:** Order state (`active = false`, `executed = true`) is finalized before calling `SwapRouter02.exactInputSingle`, wrapped in a `nonReentrant` guard.
- **Known Limits:**
  - *Single-pool scope:* Currently monitors one Uniswap V3 pool (`WETH/USDC 0.05%`) per reactive instance; multi-pool routing would require a pool-keyed order index.
  - *Active-order loop bound:* `react()` iterates `activeOrderIds` with O(1) swap-and-pop removal on trigger/expiry; production mainnet deployments should cap max active orders per reactive instance to stay safely within Reactive Network's per-tx gas limit.
  - *Testnet liquidity depth:* Base Sepolia's 0.05% pool has thin testnet liquidity compared to mainnet, so benchmark swaps use `minAmountOut = 0`; mainnet users should always supply a tight `minAmountOut` slippage floor.
