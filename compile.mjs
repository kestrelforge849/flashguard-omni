import fs from 'node:fs';
import path from 'node:path';
import solc from 'solc';

const ROOT = path.resolve('e:/try/reactive-omni');
const ARTIFACTS_DIR = path.join(ROOT, 'artifacts');
fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });

function readContract(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

const sources = {
  'contracts/OriginPriceFeed.sol': { content: readContract('contracts/OriginPriceFeed.sol') },
  'contracts/FlashGuardVault.sol': { content: readContract('contracts/FlashGuardVault.sol') },
  'contracts/FlashGuardReactive.sol': { content: readContract('contracts/FlashGuardReactive.sol') },
  'contracts/FlashGuardVaultV2.sol': { content: readContract('contracts/FlashGuardVaultV2.sol') },
  'contracts/FlashGuardReactiveV2.sol': { content: readContract('contracts/FlashGuardReactiveV2.sol') },
};

function findImports(importPath) {
  // Resolve relative to ROOT or lib/reactive-lib-omni
  const candidates = [
    path.resolve(ROOT, importPath),
    path.resolve(ROOT, 'contracts', importPath),
    path.resolve(ROOT, 'lib/reactive-lib-omni/src', importPath.replace(/^\.\.\//, '')),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      return { contents: fs.readFileSync(c, 'utf8') };
    }
  }
  return { error: `File not found: ${importPath}` };
}

const input = {
  language: 'Solidity',
  sources,
  settings: {
    viaIR: true,
    optimizer: { enabled: true, runs: 200 },
    outputSelection: {
      '*': {
        '*': ['abi', 'evm.bytecode.object'],
      },
    },
  },
};

const output = JSON.parse(solc.compile(JSON.stringify(input), { import: findImports }));

if (output.errors) {
  let hasError = false;
  for (const err of output.errors) {
    if (err.severity === 'error') hasError = true;
    console[err.severity === 'error' ? 'error' : 'warn'](err.formattedMessage);
  }
  if (hasError) process.exit(1);
}

for (const [sourceName, contracts] of Object.entries(output.contracts)) {
  for (const [contractName, data] of Object.entries(contracts)) {
    const outPath = path.join(ARTIFACTS_DIR, `${contractName}.json`);
    fs.writeFileSync(
      outPath,
      JSON.stringify({ abi: data.abi, bytecode: `0x${data.evm.bytecode.object}` }, null, 2)
    );
    console.log(`Compiled ${contractName} -> ${path.relative(ROOT, outPath)}`);
  }
}
