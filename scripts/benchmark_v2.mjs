import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient,
  createWalletClient,
  formatUnits,
  http,
  parseAbi,
  parseAbiItem,
  parseEther,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import { reactiveLasna } from './chains.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INT24_MAX = 8388607;
const INT24_MIN = -8388608;

function loadArtifact(name) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'artifacts', `${name}.json`), 'utf8'));
}

const WETH_ABI = parseAbi([
  'function deposit() payable',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function balanceOf(address) view returns (uint256)',
]);
const ERC20_ABI = parseAbi([
  'function approve(address spender, uint256 amount) returns (bool)',
  'function balanceOf(address) view returns (uint256)',
]);
const ROUTER_ABI = parseAbi([
  'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96)) payable returns (uint256 amountOut)',
]);
const POOL_ABI = parseAbi([
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)',
]);

const ORDER_EXECUTED_EVENT = parseAbiItem(
  'event OrderExecuted(uint256 indexed orderId, address indexed owner, address tokenIn, address tokenOut, uint256 amountIn, uint256 amountOut, int24 triggerTick, uint256 originBlock, uint256 executedBlock, uint256 originTimestamp, uint256 executedTimestamp)'
);

async function getTick(basePublic, pool) {
  const s0 = await basePublic.readContract({ address: pool, abi: POOL_ABI, functionName: 'slot0' });
  return Number(s0[1]);
}

async function waitForActiveOrders(lasnaPublic, reactiveAddr, reactiveAbi, expectedMin) {
  for (let i = 0; i < 40; i++) {
    const c = await lasnaPublic.readContract({
      address: reactiveAddr,
      abi: reactiveAbi,
      functionName: 'activeOrderCount',
    });
    if (Number(c) >= expectedMin) return Number(c);
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Timed out waiting for activeOrderCount >= ${expectedMin}`);
}

async function waitForOrderExecuted(basePublic, vaultAddr, fromBlock, expectedCount = 1) {
  for (let i = 0; i < 80; i++) {
    const logs = await basePublic.getLogs({
      address: vaultAddr,
      event: ORDER_EXECUTED_EVENT,
      fromBlock,
    });
    if (logs.length >= expectedCount) return logs;
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Timed out waiting for ${expectedCount} OrderExecuted callback(s)`);
}

async function swapOnUniV3(baseWallet, basePublic, dep, tokenIn, tokenOut, amountIn) {
  const t0 = Date.now();
  const tx = await baseWallet.writeContract({
    address: dep.uniswapV3SwapRouter02,
    abi: ROUTER_ABI,
    functionName: 'exactInputSingle',
    args: [
      {
        tokenIn,
        tokenOut,
        fee: dep.poolFee,
        recipient: baseWallet.account.address,
        amountIn,
        amountOutMinimum: 0n,
        sqrtPriceLimitX96: 0n,
      },
    ],
  });
  const receipt = await basePublic.waitForTransactionReceipt({ hash: tx });
  const tConfirmed = Date.now();
  const newTick = await getTick(basePublic, dep.uniswapV3Pool);
  return { tx, receipt, t0, tConfirmed, newTick };
}

async function main() {
  const dep = JSON.parse(fs.readFileSync(path.join(ROOT, 'deployments_v2.json'), 'utf8'));
  const account = privateKeyToAccount(process.env.PRIVATE_KEY);

  const basePublic = createPublicClient({ chain: baseSepolia, transport: http(process.env.BASE_SEPOLIA_RPC) });
  const baseWallet = createWalletClient({ account, chain: baseSepolia, transport: http(process.env.BASE_SEPOLIA_RPC) });
  const lasnaPublic = createPublicClient({ chain: reactiveLasna, transport: http(process.env.LASNA_RPC) });

  const vaultArt = loadArtifact('FlashGuardVaultV2');
  const reactiveArt = loadArtifact('FlashGuardReactiveV2');

  // Wrap 0.002 ETH -> WETH and approve SwapRouter02 & VaultV2
  console.log('Preparing WETH & approvals for live Uniswap V3 market moves...');
  const wrapTx = await baseWallet.writeContract({
    address: dep.weth,
    abi: WETH_ABI,
    functionName: 'deposit',
    value: parseEther('0.002'),
  });
  await basePublic.waitForTransactionReceipt({ hash: wrapTx });

  const appWethRouter = await baseWallet.writeContract({
    address: dep.weth,
    abi: WETH_ABI,
    functionName: 'approve',
    args: [dep.uniswapV3SwapRouter02, parseEther('10')],
  });
  await basePublic.waitForTransactionReceipt({ hash: appWethRouter });

  const appUsdcRouter = await baseWallet.writeContract({
    address: dep.usdc,
    abi: ERC20_ABI,
    functionName: 'approve',
    args: [dep.uniswapV3SwapRouter02, 1_000_000_000_000n],
  });
  await basePublic.waitForTransactionReceipt({ hash: appUsdcRouter });

  const appUsdcVault = await baseWallet.writeContract({
    address: dep.usdc,
    abi: ERC20_ABI,
    functionName: 'approve',
    args: [dep.vaultAddress, 1_000_000_000_000n],
  });
  await basePublic.waitForTransactionReceipt({ hash: appUsdcVault });

  const runs = [];
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 7200);

  // =========================================================================
  // RUN 1: Stop-Loss (WETH -> Real USDC on Uniswap V3)
  // =========================================================================
  console.log('\n--- RUN 1: Stop-Loss (WETH -> Real USDC) ---');
  let curTick = await getTick(basePublic, dep.uniswapV3Pool);
  console.log('Current Uniswap V3 tick:', curTick);
  const slTriggerTick = curTick + 1; // Selling WETH pushes tick UP

  const create1Tx = await baseWallet.writeContract({
    address: dep.vaultAddress,
    abi: vaultArt.abi,
    functionName: 'createOrderETH',
    args: [slTriggerTick, INT24_MIN, 0, 0n, deadline],
    value: parseEther('0.0002'),
  });
  await basePublic.waitForTransactionReceipt({ hash: create1Tx });
  await waitForActiveOrders(lasnaPublic, dep.reactiveAddress, reactiveArt.abi, 1);
  console.log('Order #1 indexed on Lasna! Triggering real Uniswap V3 Swap (WETH -> USDC)...');

  const swap1 = await swapOnUniV3(baseWallet, basePublic, dep, dep.weth, dep.usdc, parseEther('0.0005'));
  console.log('Origin Swap #1 tx:', swap1.tx, 'newTick:', swap1.newTick, '(target >=', slTriggerTick, ')');

  const cb1Logs = await waitForOrderExecuted(basePublic, dep.vaultAddress, swap1.receipt.blockNumber, 1);
  const tCb1 = Date.now();
  const cb1 = cb1Logs[0];
  runs.push({
    scenario: 'Stop-Loss (WETH -> USDC)',
    orderCreateTx: create1Tx,
    originSwapTx: swap1.tx,
    callbackTx: cb1.transactionHash,
    originBlock: Number(cb1.args.originBlock),
    executedBlock: Number(cb1.args.executedBlock),
    blockDelta: Number(cb1.args.executedBlock - cb1.args.originBlock),
    onChainLatencySeconds: Number(cb1.args.executedTimestamp - cb1.args.originTimestamp),
    wallClockOriginToCallbackMs: tCb1 - swap1.tConfirmed,
    triggerTick: Number(cb1.args.triggerTick),
    amountIn: formatUnits(cb1.args.amountIn, 18) + ' WETH',
    amountOut: formatUnits(cb1.args.amountOut, 6) + ' USDC',
  });
  console.log('RUN 1 DONE:', runs[runs.length - 1]);

  // =========================================================================
  // RUN 2: Take-Profit / Buy-Back (Real USDC -> Real WETH on Uniswap V3)
  // =========================================================================
  console.log('\n--- RUN 2: Take-Profit (Real USDC -> Real WETH) ---');
  const usdcBal = await basePublic.readContract({
    address: dep.usdc,
    abi: ERC20_ABI,
    functionName: 'balanceOf',
    args: [account.address],
  });
  console.log('Wallet real USDC balance:', formatUnits(usdcBal, 6));
  const orderUsdc = usdcBal / 4n;
  const swapUsdc = usdcBal / 2n;

  curTick = await getTick(basePublic, dep.uniswapV3Pool);
  const tpTriggerTick = curTick - 1; // Buying WETH with USDC pushes tick DOWN

  const create2Tx = await baseWallet.writeContract({
    address: dep.vaultAddress,
    abi: vaultArt.abi,
    functionName: 'createOrderToken',
    args: [dep.usdc, orderUsdc, INT24_MAX, tpTriggerTick, 0, 0n, deadline],
  });
  await basePublic.waitForTransactionReceipt({ hash: create2Tx });
  await waitForActiveOrders(lasnaPublic, dep.reactiveAddress, reactiveArt.abi, 1);
  console.log('Order #2 indexed on Lasna! Triggering real Uniswap V3 Swap (USDC -> WETH)...');

  const swap2 = await swapOnUniV3(baseWallet, basePublic, dep, dep.usdc, dep.weth, swapUsdc);
  console.log('Origin Swap #2 tx:', swap2.tx, 'newTick:', swap2.newTick, '(target <=', tpTriggerTick, ')');

  const cb2Logs = await waitForOrderExecuted(basePublic, dep.vaultAddress, swap2.receipt.blockNumber, 1);
  const tCb2 = Date.now();
  const cb2 = cb2Logs[0];
  runs.push({
    scenario: 'Take-Profit (USDC -> WETH)',
    orderCreateTx: create2Tx,
    originSwapTx: swap2.tx,
    callbackTx: cb2.transactionHash,
    originBlock: Number(cb2.args.originBlock),
    executedBlock: Number(cb2.args.executedBlock),
    blockDelta: Number(cb2.args.executedBlock - cb2.args.originBlock),
    onChainLatencySeconds: Number(cb2.args.executedTimestamp - cb2.args.originTimestamp),
    wallClockOriginToCallbackMs: tCb2 - swap2.tConfirmed,
    triggerTick: Number(cb2.args.triggerTick),
    amountIn: formatUnits(cb2.args.amountIn, 6) + ' USDC',
    amountOut: formatUnits(cb2.args.amountOut, 18) + ' WETH',
  });
  console.log('RUN 2 DONE:', runs[runs.length - 1]);

  // =========================================================================
  // RUN 3: Dynamic Trailing Stop-Loss (Ratchet Down + Trigger Up)
  // =========================================================================
  console.log('\n--- RUN 3: Dynamic Trailing Stop-Loss (On-Chain Ratchet + Trigger) ---');
  curTick = await getTick(basePublic, dep.uniswapV3Pool);
  const create3Tx = await baseWallet.writeContract({
    address: dep.vaultAddress,
    abi: vaultArt.abi,
    functionName: 'createOrderETH',
    args: [INT24_MAX, INT24_MIN, 2, 0n, deadline], // trailingDeltaTicks = 2
    value: parseEther('0.0002'),
  });
  await basePublic.waitForTransactionReceipt({ hash: create3Tx });
  await waitForActiveOrders(lasnaPublic, dep.reactiveAddress, reactiveArt.abi, 1);

  // Step 3a: Move price favorably (USDC -> WETH pushes tick DOWN -> triggers on-chain ratchet on Lasna!)
  const usdcNow = await basePublic.readContract({
    address: dep.usdc,
    abi: ERC20_ABI,
    functionName: 'balanceOf',
    args: [account.address],
  });
  let ratchetTx = null;
  if (usdcNow > 1000n) {
    const rSwap = await swapOnUniV3(baseWallet, basePublic, dep, dep.usdc, dep.weth, usdcNow / 2n);
    ratchetTx = rSwap.tx;
    console.log('Favorable Swap (ratchet) tx:', ratchetTx, 'newTick:', rSwap.newTick);
    await new Promise((r) => setTimeout(r, 3000));
  }

  const ratchets = await lasnaPublic.readContract({
    address: dep.reactiveAddress,
    abi: reactiveArt.abi,
    functionName: 'ratchetsPerformed',
  });
  console.log('Lasna ratchetsPerformed:', ratchets.toString());

  // Step 3b: Reverse market (WETH -> USDC pushes tick UP across tightened trailing stop)
  const swap3 = await swapOnUniV3(baseWallet, basePublic, dep, dep.weth, dep.usdc, parseEther('0.0006'));
  console.log('Reversal Swap #3 tx:', swap3.tx, 'newTick:', swap3.newTick);

  const cb3Logs = await waitForOrderExecuted(basePublic, dep.vaultAddress, swap3.receipt.blockNumber, 1);
  const tCb3 = Date.now();
  const cb3 = cb3Logs[0];
  runs.push({
    scenario: 'Dynamic Trailing Stop-Loss (WETH -> USDC)',
    orderCreateTx: create3Tx,
    ratchetSwapTx: ratchetTx,
    ratchetsObservedOnLasna: Number(ratchets),
    originSwapTx: swap3.tx,
    callbackTx: cb3.transactionHash,
    originBlock: Number(cb3.args.originBlock),
    executedBlock: Number(cb3.args.executedBlock),
    blockDelta: Number(cb3.args.executedBlock - cb3.args.originBlock),
    onChainLatencySeconds: Number(cb3.args.executedTimestamp - cb3.args.originTimestamp),
    wallClockOriginToCallbackMs: tCb3 - swap3.tConfirmed,
    triggerTick: Number(cb3.args.triggerTick),
    amountIn: formatUnits(cb3.args.amountIn, 18) + ' WETH',
    amountOut: formatUnits(cb3.args.amountOut, 6) + ' USDC',
  });
  console.log('RUN 3 DONE:', runs[runs.length - 1]);

  // =========================================================================
  // RUN 4: Batch Multi-Order Trigger (2 orders triggered by 1 Uniswap V3 Swap)
  // =========================================================================
  console.log('\n--- RUN 4: Multi-Order Batch Trigger (2 Orders in 1 Swap) ---');
  curTick = await getTick(basePublic, dep.uniswapV3Pool);
  const batchTrigger = curTick + 1;

  const create4aTx = await baseWallet.writeContract({
    address: dep.vaultAddress,
    abi: vaultArt.abi,
    functionName: 'createOrderETH',
    args: [batchTrigger, INT24_MIN, 0, 0n, deadline],
    value: parseEther('0.00015'),
  });
  await basePublic.waitForTransactionReceipt({ hash: create4aTx });

  const create4bTx = await baseWallet.writeContract({
    address: dep.vaultAddress,
    abi: vaultArt.abi,
    functionName: 'createOrderETH',
    args: [batchTrigger, INT24_MIN, 0, 0n, deadline],
    value: parseEther('0.00015'),
  });
  await basePublic.waitForTransactionReceipt({ hash: create4bTx });

  await waitForActiveOrders(lasnaPublic, dep.reactiveAddress, reactiveArt.abi, 2);
  console.log('2 concurrent orders indexed on Lasna! Firing single Uniswap V3 Swap...');

  const swap4 = await swapOnUniV3(baseWallet, basePublic, dep, dep.weth, dep.usdc, parseEther('0.0005'));
  console.log('Origin Batch Swap #4 tx:', swap4.tx, 'newTick:', swap4.newTick);

  const cb4Logs = await waitForOrderExecuted(basePublic, dep.vaultAddress, swap4.receipt.blockNumber, 2);
  const tCb4 = Date.now();
  for (let idx = 0; idx < 2; idx++) {
    const cb = cb4Logs[idx];
    runs.push({
      scenario: `Batch Multi-Order #${idx + 1}/2 (WETH -> USDC)`,
      orderCreateTx: idx === 0 ? create4aTx : create4bTx,
      originSwapTx: swap4.tx,
      callbackTx: cb.transactionHash,
      originBlock: Number(cb.args.originBlock),
      executedBlock: Number(cb.args.executedBlock),
      blockDelta: Number(cb.args.executedBlock - cb.args.originBlock),
      onChainLatencySeconds: Number(cb.args.executedTimestamp - cb.args.originTimestamp),
      wallClockOriginToCallbackMs: tCb4 - swap4.tConfirmed,
      triggerTick: Number(cb.args.triggerTick),
      amountIn: formatUnits(cb.args.amountIn, 18) + ' WETH',
      amountOut: formatUnits(cb.args.amountOut, 6) + ' USDC',
    });
  }
  console.log('RUN 4 DONE (2 callbacks settled from 1 swap!)');

  // Compute summary stats
  const wallMs = runs.map((r) => r.wallClockOriginToCallbackMs).sort((a, b) => a - b);
  const blockDeltas = runs.map((r) => r.blockDelta).sort((a, b) => a - b);
  const summary = {
    totalRuns: runs.length,
    minWallClockMs: wallMs[0],
    medianWallClockMs: wallMs[Math.floor(wallMs.length / 2)],
    maxWallClockMs: wallMs[wallMs.length - 1],
    avgWallClockMs: Math.round(wallMs.reduce((a, b) => a + b, 0) / wallMs.length),
    minBlockDelta: blockDeltas[0],
    medianBlockDelta: blockDeltas[Math.floor(blockDeltas.length / 2)],
    maxBlockDelta: blockDeltas[blockDeltas.length - 1],
  };

  const out = { deployment: dep, summary, runs };
  fs.writeFileSync(path.join(ROOT, 'benchmark_v2.json'), JSON.stringify(out, null, 2));
  console.log('\n=== FLASHGUARD OMNI V2 BENCHMARK COMPLETE ===');
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
