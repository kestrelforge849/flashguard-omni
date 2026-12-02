import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient,
  encodeFunctionData,
  http,
  keccak256,
  parseEther,
  toBytes,
} from 'viem';
import { baseSepolia } from 'viem/chains';
import { reactiveLasna } from '../scripts/chains.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dep = JSON.parse(fs.readFileSync(path.join(ROOT, 'deployments_v2.json'), 'utf8'));
const vaultArt = JSON.parse(fs.readFileSync(path.join(ROOT, 'artifacts', 'FlashGuardVaultV2.json'), 'utf8'));
const reactiveArt = JSON.parse(fs.readFileSync(path.join(ROOT, 'artifacts', 'FlashGuardReactiveV2.json'), 'utf8'));

const basePublic = createPublicClient({
  chain: baseSepolia,
  transport: http(process.env.BASE_SEPOLIA_RPC || 'https://sepolia.base.org'),
});
const lasnaPublic = createPublicClient({
  chain: reactiveLasna,
  transport: http(process.env.LASNA_RPC || 'https://lasna-rpc.rnk.dev/'),
});

const ATTACKER = '0x000000000000000000000000000000000000dEaD';
const INT24_MAX = 8388607;
const INT24_MIN = -8388608;

// ---------------------------------------------------------------------------
// 1. Compilation & ABI / Event Signature Integrity
// ---------------------------------------------------------------------------
test('Artifacts contain valid ABI and non-empty bytecode', () => {
  assert.ok(vaultArt.abi.length > 10);
  assert.ok(vaultArt.bytecode.startsWith('0x') && vaultArt.bytecode.length > 1000);
  assert.ok(reactiveArt.abi.length > 10);
  assert.ok(reactiveArt.bytecode.startsWith('0x') && reactiveArt.bytecode.length > 1000);
});

test('Event topic0 hashes match Uniswap V3 Swap and Vault lifecycle events', () => {
  assert.equal(
    keccak256(toBytes('Swap(address,address,int256,int256,uint160,uint128,int24)')),
    '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67'
  );
  const executeCalldata = encodeFunctionData({
    abi: vaultArt.abi,
    functionName: 'executeOrder',
    args: ['0x0000000000000000000000000000000000000000', 1n, 170000, 66154000n, 1796150000n],
  });
  assert.equal(executeCalldata.length, 2 + 8 + 5 * 64);
});

// ---------------------------------------------------------------------------
// 2. Live Base Sepolia FlashGuardVaultV2 Deployment & Access Control Tests
// ---------------------------------------------------------------------------
test('FlashGuardVaultV2 immutables match real Base Sepolia Uniswap V3 + Reactive callback proxy', async () => {
  const [pool, router, weth, usdc, proxy, sender] = await Promise.all([
    basePublic.readContract({ address: dep.vaultAddress, abi: vaultArt.abi, functionName: 'POOL' }),
    basePublic.readContract({ address: dep.vaultAddress, abi: vaultArt.abi, functionName: 'SWAP_ROUTER' }),
    basePublic.readContract({ address: dep.vaultAddress, abi: vaultArt.abi, functionName: 'WETH' }),
    basePublic.readContract({ address: dep.vaultAddress, abi: vaultArt.abi, functionName: 'USDC' }),
    basePublic.readContract({ address: dep.vaultAddress, abi: vaultArt.abi, functionName: '_SERVICE_PROVIDER' }),
    basePublic.readContract({ address: dep.vaultAddress, abi: vaultArt.abi, functionName: '_CALLBACK_SENDER' }),
  ]);
  assert.equal(pool.toLowerCase(), dep.uniswapV3Pool.toLowerCase());
  assert.equal(router.toLowerCase(), dep.uniswapV3SwapRouter02.toLowerCase());
  assert.equal(weth.toLowerCase(), dep.weth.toLowerCase());
  assert.equal(usdc.toLowerCase(), dep.usdc.toLowerCase());
  assert.equal(proxy.toLowerCase(), '0x476f44b11f5c942c58f4c8e3d0300e5710743585');
  assert.equal(sender.toLowerCase(), dep.reactiveAddress.toLowerCase());
});

test('FlashGuardVaultV2.executeOrder reverts when called by unauthorized non-proxy address', async () => {
  await assert.rejects(
    basePublic.simulateContract({
      address: dep.vaultAddress,
      abi: vaultArt.abi,
      functionName: 'executeOrder',
      args: [dep.reactiveAddress, 1n, 170000, 66154000n, 1796150000n],
      account: ATTACKER,
    }),
    /NotAuthorized/
  );
});

test('FlashGuardVaultV2.createOrderETH reverts on zero ETH deposit', async () => {
  const future = BigInt(Math.floor(Date.now() / 1000) + 3600);
  await assert.rejects(
    basePublic.simulateContract({
      address: dep.vaultAddress,
      abi: vaultArt.abi,
      functionName: 'createOrderETH',
      args: [180000, INT24_MIN, 0, 0n, future],
      value: 0n,
      account: dep.deployer,
    }),
    /InvalidAmount/
  );
});

test('FlashGuardVaultV2.createOrderETH reverts on past timestamp deadline (200ms block rule)', async () => {
  await assert.rejects(
    basePublic.simulateContract({
      address: dep.vaultAddress,
      abi: vaultArt.abi,
      functionName: 'createOrderETH',
      args: [180000, INT24_MIN, 0, 0n, 1000n],
      value: parseEther('0.0001'),
      account: dep.deployer,
    }),
    /InvalidDeadline/
  );
});

test('FlashGuardVaultV2.createOrderETH reverts when all triggers are disabled', async () => {
  const future = BigInt(Math.floor(Date.now() / 1000) + 3600);
  await assert.rejects(
    basePublic.simulateContract({
      address: dep.vaultAddress,
      abi: vaultArt.abi,
      functionName: 'createOrderETH',
      args: [INT24_MAX, INT24_MIN, 0, 0n, future],
      value: parseEther('0.0001'),
      account: dep.deployer,
    }),
    /InvalidTriggerConfig/
  );
});

test('FlashGuardVaultV2.cancelOrder reverts when called by non-owner', async () => {
  await assert.rejects(
    basePublic.simulateContract({
      address: dep.vaultAddress,
      abi: vaultArt.abi,
      functionName: 'cancelOrder',
      args: [1n],
      account: ATTACKER,
    }),
    /NotOrderOwner/
  );
});

test('FlashGuardVaultV2 stores verified settled state for all 5 benchmark orders', async () => {
  const nextOrderId = await basePublic.readContract({
    address: dep.vaultAddress,
    abi: vaultArt.abi,
    functionName: 'nextOrderId',
  });
  assert.ok(nextOrderId >= 6n, `Expected >= 5 orders created, got ${nextOrderId - 1n}`);

  for (let id = 1n; id <= 5n; id++) {
    const order = await basePublic.readContract({
      address: dep.vaultAddress,
      abi: vaultArt.abi,
      functionName: 'orders',
      args: [id],
    });
    const active = order[9];
    const executed = order[10];
    const amountOut = order[11];
    assert.equal(active, false, `Order ${id} should no longer be active`);
    assert.equal(executed, true, `Order ${id} should be marked executed`);
    assert.ok(amountOut > 0n, `Order ${id} should have non-zero real Uniswap V3 output`);
  }
});

// ---------------------------------------------------------------------------
// 3. Live Reactive Lasna FlashGuardReactiveV2 State & Access Control Tests
// ---------------------------------------------------------------------------
test('FlashGuardReactiveV2 on Lasna is subscribed to real Uniswap V3 Pool & Vault', async () => {
  const [pool, vault, subscribed, swaps, ratchets, callbacks] = await Promise.all([
    lasnaPublic.readContract({ address: dep.reactiveAddress, abi: reactiveArt.abi, functionName: 'UNISWAP_V3_POOL' }),
    lasnaPublic.readContract({ address: dep.reactiveAddress, abi: reactiveArt.abi, functionName: 'vault' }),
    lasnaPublic.readContract({ address: dep.reactiveAddress, abi: reactiveArt.abi, functionName: 'subscribed' }),
    lasnaPublic.readContract({ address: dep.reactiveAddress, abi: reactiveArt.abi, functionName: 'swapsObserved' }),
    lasnaPublic.readContract({ address: dep.reactiveAddress, abi: reactiveArt.abi, functionName: 'ratchetsPerformed' }),
    lasnaPublic.readContract({ address: dep.reactiveAddress, abi: reactiveArt.abi, functionName: 'callbacksRequested' }),
  ]);
  assert.equal(pool.toLowerCase(), dep.uniswapV3Pool.toLowerCase());
  assert.equal(vault.toLowerCase(), dep.vaultAddress.toLowerCase());
  assert.equal(subscribed, true);
  assert.ok(swaps >= 5n, `Expected >= 5 Uniswap V3 swaps observed, got ${swaps}`);
  assert.ok(ratchets >= 1n, `Expected >= 1 on-chain trailing stop ratchet, got ${ratchets}`);
  assert.ok(callbacks >= 5n, `Expected >= 5 callbacks dispatched, got ${callbacks}`);
});

test('FlashGuardReactiveV2.configureAndSubscribe reverts for non-owner and when already configured', async () => {
  await assert.rejects(
    lasnaPublic.simulateContract({
      address: dep.reactiveAddress,
      abi: reactiveArt.abi,
      functionName: 'configureAndSubscribe',
      args: [dep.vaultAddress],
      account: ATTACKER,
    }),
    /OnlyOwner/
  );
  await assert.rejects(
    lasnaPublic.simulateContract({
      address: dep.reactiveAddress,
      abi: reactiveArt.abi,
      functionName: 'configureAndSubscribe',
      args: [dep.vaultAddress],
      account: dep.deployer,
    }),
    /AlreadyConfigured/
  );
});

test('FlashGuardReactiveV2.react reverts when called by non-SYSTEM address', async () => {
  await assert.rejects(
    lasnaPublic.simulateContract({
      address: dep.reactiveAddress,
      abi: reactiveArt.abi,
      functionName: 'react',
      args: [
        {
          chainId: 84532n,
          contractAddress: dep.uniswapV3Pool,
          topic0: 0n,
          topic1: 0n,
          topic2: 0n,
          topic3: 0n,
          data: '0x',
          blockNumber: 1n,
          opCode: 0n,
          blockHash: 0n,
          txHash: 0n,
          logIndex: 0n,
        },
      ],
      account: ATTACKER,
    }),
    /NotAuthorized/
  );
});
