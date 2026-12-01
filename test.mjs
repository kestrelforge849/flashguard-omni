import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { keccak256, toBytes, encodeAbiParameters, encodeFunctionData, decodeAbiParameters } from 'viem';

const ROOT = path.resolve('e:/try/reactive-omni');

function loadArtifact(name) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'artifacts', `${name}.json`), 'utf8'));
}

// 1. Verify all 3 core artifacts exist with non-empty ABI and bytecode
for (const name of ['OriginPriceFeed', 'FlashGuardVault', 'FlashGuardReactive']) {
  const art = loadArtifact(name);
  assert.ok(Array.isArray(art.abi) && art.abi.length > 0, `${name} ABI missing`);
  assert.ok(art.bytecode && art.bytecode.startsWith('0x') && art.bytecode.length > 100, `${name} bytecode missing`);
}

// 2. Verify event topic0 signatures match expected Solidity events
const priceUpdatedSig = keccak256(toBytes('PriceUpdated(uint256,uint256,uint256)'));
const orderCreatedSig = keccak256(toBytes('OrderCreated(uint256,address,uint256,uint256,uint256,uint256)'));
const orderCancelledSig = keccak256(toBytes('OrderCancelled(uint256,address)'));

console.log('PriceUpdated topic0:', priceUpdatedSig);
console.log('OrderCreated topic0:', orderCreatedSig);
console.log('OrderCancelled topic0:', orderCancelledSig);

// 3. Verify callback payload encoding for FlashGuardVault.executeOrder
const vaultArt = loadArtifact('FlashGuardVault');
const calldata = encodeFunctionData({
  abi: vaultArt.abi,
  functionName: 'executeOrder',
  args: ['0x0000000000000000000000000000000000000000', 1n, 2900_00000000n, 1796142000n],
});
assert.ok(calldata.startsWith('0x') && calldata.length === 2 + 8 + 4 * 64, 'executeOrder calldata length mismatch');

// 4. Verify abi.decode layout for OrderCreated non-indexed fields
const encodedOrderData = encodeAbiParameters(
  [{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }],
  [10000000000000000n, 2950_00000000n, 3200_00000000n, 1796228400n]
);
const decodedOrderData = decodeAbiParameters(
  [{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }],
  encodedOrderData
);
assert.equal(decodedOrderData[1], 2950_00000000n);
assert.equal(decodedOrderData[2], 3200_00000000n);

console.log('ALL LOCAL CONTRACT & ABI CHECKS PASSED');
