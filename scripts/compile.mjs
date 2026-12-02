import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import solc from 'solc';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ARTIFACTS_DIR = path.join(ROOT, 'artifacts');
fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });

function readContract(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

const sources = {
  'contracts/FlashGuardVaultV2.sol': { content: readContract('contracts/FlashGuardVaultV2.sol') },
  'contracts/FlashGuardReactiveV2.sol': { content: readContract('contracts/FlashGuardReactiveV2.sol') },
};

function findImports(importPath) {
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

for (const contracts of Object.values(output.contracts)) {
  for (const [contractName, data] of Object.entries(contracts)) {
    const outPath = path.join(ARTIFACTS_DIR, `${contractName}.json`);
    fs.writeFileSync(
      outPath,
      JSON.stringify({ abi: data.abi, bytecode: `0x${data.evm.bytecode.object}` }, null, 2)
    );
    console.log(`Compiled ${contractName} -> ${path.relative(ROOT, outPath)}`);
  }
}
