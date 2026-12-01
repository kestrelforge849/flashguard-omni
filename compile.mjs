import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import solc from 'solc';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const ARTIFACTS_DIR = path.join(ROOT, 'artifacts');
fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });

function findFile(name) {
  for (const rel of [path.join('contracts', name), name]) {
    const full = path.join(ROOT, rel);
    if (fs.existsSync(full)) return fs.readFileSync(full, 'utf8');
  }
  throw new Error(`Contract not found: ${name}`);
}

const sources = {
  'FlashGuardVaultV2.sol': { content: findFile('FlashGuardVaultV2.sol') },
  'FlashGuardReactiveV2.sol': { content: findFile('FlashGuardReactiveV2.sol') },
};

function findImports(importPath) {
  const candidates = [
    path.resolve(ROOT, importPath),
    path.resolve(ROOT, 'contracts', importPath),
    path.resolve(ROOT, 'lib/reactive-lib-omni/src', importPath.replace(/^\.\.\//, '')),
    path.resolve(ROOT, 'node_modules/reactive-lib-omni/src', importPath.replace(/^\.\.\//, '')),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return { contents: fs.readFileSync(c, 'utf8') };
  }
  return { error: `File not found: ${importPath}` };
}

const input = {
  language: 'Solidity',
  sources,
  settings: {
    viaIR: true,
    optimizer: { enabled: true, runs: 200 },
    outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } },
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
    fs.writeFileSync(outPath, JSON.stringify({ abi: data.abi, bytecode: `0x${data.evm.bytecode.object}` }, null, 2));
    console.log(`Compiled ${contractName}`);
  }
}
