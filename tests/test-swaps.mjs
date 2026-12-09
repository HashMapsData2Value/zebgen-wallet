import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const flags = new Set(process.argv.slice(2));
if (
  [...flags].some((flag) => !['--unit', '--avm'].includes(flag)) ||
  (flags.has('--unit') && flags.has('--avm'))
) {
  throw new Error('Usage: node tests/test-swaps.mjs [--unit | --avm]');
}
const wallet = resolve(import.meta.dirname, '..');
const privateRoot = resolve(wallet, '../leakswap-all/leakswap-private');
const page = resolve(privateRoot, 'swap-page');
const ui = resolve(privateRoot, 'e2e-ui');
const protocol = resolve(wallet, '../leakswap-all/leakswap-protocol/algorand/projects/algorand');
const walletTests = [
  'asaAssets',
  'bitcoinTransactions',
  'bitcoinLifecycle',
  'bitcoinCore',
  'bitcoinWallet',
  'fundingProvider',
  'requestSafety',
  'connectionApproval',
  'connectionSelection',
  'walletInventoryUi',
  'swapHandshake',
  'swapShareVault',
  'swapShareProvider',
  'swapKeyUse',
  'swapAgreementArtifact',
  'swapAgreement',
  'swapAgreementUse',
  'swapRecordVaultAgreementUse',
  'swapRecords',
  'swapSettlement',
  'settleLeakSwap',
  'settlementRecovery',
  'recoverLeakSwap',
  'settlementInspection',
  'leakSwapDeposit',
  'depositAttempt',
  'combinedAddressContext',
  'combinedRecovery',
  'swapAffordability',
  'roundDeadlines',
  'swapTimingPolicy',
  'swapBackup',
  'swapDiagnostics',
  'swapOrigin',
];

let activeChild;
process.once('SIGINT', () => activeChild?.kill('SIGINT'));
process.once('SIGTERM', () => activeChild?.kill('SIGTERM'));

async function run(label, command, args, cwd, env = {}) {
  console.log(`\nSwap checks: ${label}`);
  await new Promise((accept, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: 'inherit',
    });
    activeChild = child;
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      activeChild = undefined;
      if (code === 0) accept();
      else reject(new Error(`${label} failed (${signal ?? code}). Remaining checks were not run.`));
    });
  });
}

await run(
  'wallet/provider/crypto/recovery (controlled dependencies)',
  process.execPath,
  [
    '--experimental-transform-types',
    '--no-warnings',
    '--test',
    '--test-concurrency=2',
    ...walletTests.map((name) => `tests/${name}.test.mjs`),
  ],
  wallet,
);

await run('wallet modules in headless Chromium', 'npm', ['run', 'test:browser'], wallet);

if (!flags.has('--unit')) {
  const { createServer } = await import(
    pathToFileURL(resolve(page, 'node_modules/vite/dist/node/index.js')).href
  );
  process.env.VITE_BETA_PAGE = 'true';
  const server = await createServer({
    root: page,
    server: { host: '127.0.0.1', port: 0, strictPort: true, open: false },
  });
  try {
    await server.listen();
    const address = server.httpServer.address();
    if (!address || typeof address === 'string')
      throw new Error('Swap test server has no TCP address.');
    const env = { SWAP_URL: `http://127.0.0.1:${address.port}/` };
    await run(
      'page budgets and rendered workflow branches (fixture-backed)',
      resolve(ui, 'node_modules/.bin/tsx'),
      ['--test', 'fundingBudget.test.ts', 'deploymentBudget.test.ts', 'taskFirstSwapUi.test.ts'],
      ui,
      env,
    );
    await run(
      'real extension approvals, signatures and browser restart (read-only RPC fixtures)',
      'npm',
      ['run', 'test:swap-invite-ui'],
      wallet,
      env,
    );
    await run('ASA contract and sponsor unit branches', 'npm', ['run', 'test:asa'], protocol);
    if (flags.has('--avm')) {
      await run(
        'ASA settlement on disposable real AVM (cached Docker image only)',
        'npm',
        ['run', 'test:asa:localnet'],
        protocol,
      );
    }
  } finally {
    await server.close();
  }
}

console.log(
  '\nSelected swap checks passed. This is not a full funded ASA/XMR browser-swap certification.',
);
