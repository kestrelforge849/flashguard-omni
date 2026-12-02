import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, formatEther, http, parseEther } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import { reactiveLasna } from './chains.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE_SEPOLIA_CALLBACK_PROXY = '0x476F44b11F5C942c58f4c8E3d0300E5710743585';
const BASE_SEPOLIA_WETH = '0x4200000000000000000000000000000000000006';
const BASE_SEPOLIA_USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const BASE_SEPOLIA_SWAP_ROUTER02 = '0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4';
const BASE_SEPOLIA_UNIV3_POOL = '0x94bfc0574FF48E92cE43d495376C477B1d0EEeC0'; // WETH/USDC 0.05%
const POOL_FEE = 500;

function loadArtifact(name) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'artifacts', `${name}.json`), 'utf8'));
}

async function main() {
  const account = privateKeyToAccount(process.env.PRIVATE_KEY);
  const basePublic = createPublicClient({ chain: baseSepolia, transport: http(process.env.BASE_SEPOLIA_RPC) });
  const baseWallet = createWalletClient({ account, chain: baseSepolia, transport: http(process.env.BASE_SEPOLIA_RPC) });
  const lasnaPublic = createPublicClient({ chain: reactiveLasna, transport: http(process.env.LASNA_RPC) });
  const lasnaWallet = createWalletClient({ account, chain: reactiveLasna, transport: http(process.env.LASNA_RPC) });

  const baseBal = await basePublic.getBalance({ address: account.address });
  const lasnaBal = await lasnaPublic.getBalance({ address: account.address });
  console.log(`Deployer: ${account.address}`);
  console.log(`Base Sepolia ETH: ${formatEther(baseBal)}`);
  console.log(`Reactive Lasna lREACT: ${formatEther(lasnaBal)}`);

  const vaultArt = loadArtifact('FlashGuardVaultV2');
  const reactiveArt = loadArtifact('FlashGuardReactiveV2');

  const lasnaGasPrice = await lasnaPublic.getGasPrice();

  // 1. Deploy FlashGuardReactiveV2 on Reactive Lasna (funded with 0.3 lREACT)
  console.log('\n1. Deploying FlashGuardReactiveV2 on Reactive Lasna...');
  const reactiveHash = await lasnaWallet.deployContract({
    abi: reactiveArt.abi,
    bytecode: reactiveArt.bytecode,
    args: [BASE_SEPOLIA_UNIV3_POOL],
    value: parseEther('0.3'),
    type: 'legacy',
    gasPrice: lasnaGasPrice,
  });
  const reactiveReceipt = await lasnaPublic.waitForTransactionReceipt({ hash: reactiveHash });
  const reactiveAddress = reactiveReceipt.contractAddress;
  console.log('FlashGuardReactiveV2:', reactiveAddress, 'tx:', reactiveHash);

  // 2. Deploy FlashGuardVaultV2 on Base Sepolia (funded with 0.005 ETH for callback proxy debt)
  console.log('\n2. Deploying FlashGuardVaultV2 on Base Sepolia...');
  const vaultHash = await baseWallet.deployContract({
    abi: vaultArt.abi,
    bytecode: vaultArt.bytecode,
    args: [
      BASE_SEPOLIA_CALLBACK_PROXY,
      reactiveAddress,
      BASE_SEPOLIA_WETH,
      BASE_SEPOLIA_USDC,
      BASE_SEPOLIA_SWAP_ROUTER02,
      BASE_SEPOLIA_UNIV3_POOL,
      POOL_FEE,
    ],
    value: parseEther('0.005'),
  });
  const vaultReceipt = await basePublic.waitForTransactionReceipt({ hash: vaultHash });
  const vaultAddress = vaultReceipt.contractAddress;
  console.log('FlashGuardVaultV2:', vaultAddress, 'tx:', vaultHash);

  // 3. Configure & Subscribe to real Uniswap V3 Swap + Vault events
  console.log('\n3. Subscribing FlashGuardReactiveV2 to Base Sepolia Uniswap V3 Pool + Vault...');
  const subHash = await lasnaWallet.writeContract({
    address: reactiveAddress,
    abi: reactiveArt.abi,
    functionName: 'configureAndSubscribe',
    args: [vaultAddress],
    type: 'legacy',
    gasPrice: lasnaGasPrice,
  });
  await lasnaPublic.waitForTransactionReceipt({ hash: subHash });
  console.log('Subscribe tx:', subHash);

  const deployment = {
    version: 'v2-uniswap-v3',
    networkOrigin: 'Base Sepolia (84532)',
    networkReactive: 'Reactive Lasna Testnet (5318007)',
    deployer: account.address,
    uniswapV3Pool: BASE_SEPOLIA_UNIV3_POOL,
    uniswapV3SwapRouter02: BASE_SEPOLIA_SWAP_ROUTER02,
    weth: BASE_SEPOLIA_WETH,
    usdc: BASE_SEPOLIA_USDC,
    poolFee: POOL_FEE,
    reactiveAddress,
    reactiveDeployTx: reactiveHash,
    vaultAddress,
    vaultDeployTx: vaultHash,
    subscribeTx: subHash,
    deployedAt: new Date().toISOString(),
  };

  fs.writeFileSync(path.join(ROOT, 'deployments_v2.json'), JSON.stringify(deployment, null, 2));
  console.log('\nSaved deployments_v2.json');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
