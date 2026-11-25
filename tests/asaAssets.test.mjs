import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import algosdk from 'algosdk';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const shared = require('leakswap-utils/dist/algorandAssets.js');
const sender = algosdk.generateAccount().addr.toString();
const receiver = algosdk.generateAccount().addr.toString();
const endpoint = { server: 'https://testnet-api.algonode.cloud', port: '', token: '' };

test('packaged shared library pins source provenance and lockfile integrity without a sibling checkout', () => {
  const json = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
  const provenance = json('../vendor/leakswap-utils.json');
  const manifest = json('../package.json');
  const lock = json('../package-lock.json');
  assert.match(provenance.commit, /^[a-f0-9]{40}$/);
  assert.match(provenance.tree, /^[a-f0-9]{40}$/);
  assert.equal(
    provenance.repository,
    'https://github.com/HashMapsData2Value/leakswap-protocol.git',
  );
  assert.equal(provenance.archive, `leakswap-utils-${provenance.commit}.tgz`);
  const dependency = `file:vendor/${provenance.archive}`;
  assert.equal(manifest.dependencies['leakswap-utils'], dependency);
  assert.equal(lock.packages[''].dependencies['leakswap-utils'], dependency);
  const installed = lock.packages['node_modules/leakswap-utils'];
  assert.equal(installed.resolved, dependency);
  assert.notEqual(installed.link, true);
  const archive = readFileSync(new URL(`../vendor/${provenance.archive}`, import.meta.url));
  assert.equal(
    provenance.integrity,
    `sha512-${createHash('sha512').update(archive).digest('base64')}`,
  );
  assert.equal(installed.integrity, provenance.integrity);
  assert.equal(installed.version, provenance.version);
  assert.equal(require('leakswap-utils/package.json').version, provenance.version);
  assert.deepEqual(require('leakswap-utils').CURATED_ASSETS, shared.CURATED_ASSETS);
});

function fixture() {
  const state = {
    sender: { amount: 201_000n, minBalance: 100_000n, assets: [] },
    receiver: {
      amount: 200_000n,
      minBalance: 200_000n,
      assets: [{ assetId: 10458941n, amount: 0n, isFrozen: false }],
    },
    asset: {
      index: 10458941n,
      params: { decimals: 6, unitName: 'Fake name', name: 'Untrusted node label' },
    },
    params: {
      genesisID: 'testnet-v1.0',
      genesisHash: algosdk.base64ToBytes('SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI='),
      firstValid: 1n,
      lastValid: 1000n,
      minFee: 1000n,
      fee: 1000n,
      flatFee: true,
    },
    metadataRequests: 0,
  };
  const client = {
    getTransactionParams: () => ({ do: async () => state.params }),
    getAssetByID: () => ({
      do: async () => {
        state.metadataRequests++;
        return state.asset;
      },
    }),
    accountInformation: (address) => ({
      do: async () => (address === sender ? state.sender : state.receiver),
    }),
  };
  const networkApi = {};
  runInNewContext(
    ts.transpileModule(
      readFileSync(new URL('../lib/network/chainIdentity.ts', import.meta.url), 'utf8'),
      {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      },
    ).outputText,
    { exports: networkApi, URL, require: () => ({ networkLabel: (value) => value }) },
  );
  const api = {};
  const dependencies = {
    algosdk,
    'leakswap-utils/dist/algorandAssets.js': shared,
    '../network/chainIdentity': networkApi,
    './algodClient': { createAlgodClient: () => client },
  };
  runInNewContext(
    ts.transpileModule(
      readFileSync(new URL('../lib/algorand/assets.ts', import.meta.url), 'utf8'),
      {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          esModuleInterop: true,
        },
      },
    ).outputText,
    { exports: api, console, Uint8Array, require: (name) => dependencies[name] },
  );
  return { state, api };
}

test('ASA opt-in constructs only a self-transfer and reserves exactly 0.1 ALGO plus fees', async () => {
  const { state, api } = fixture();
  const result = await api.buildAssetTransfer(
    endpoint,
    'testnet',
    sender,
    sender,
    0n,
    '10458941',
    true,
  );
  assert.equal(result.transaction.type, 'axfer');
  assert.equal(result.transaction.assetTransfer.assetIndex, 10458941n);
  assert.equal(result.transaction.assetTransfer.amount, 0n);
  assert.equal(result.transaction.assetTransfer.receiver.toString(), sender);
  assert.equal(result.transaction.assetTransfer.closeRemainderTo, undefined);
  assert.equal(result.transaction.rekeyTo, undefined);
  assert.equal(result.reserveMicroAlgos, 100_000n);
  assert.equal(result.asset.symbol, 'USDC');
  assert.equal(result.asset.optIn, true);
  state.sender.amount--;
  await assert.rejects(
    api.buildAssetTransfer(endpoint, 'testnet', sender, sender, 0n, '10458941', true),
    /0.1 ALGO/,
  );
  state.sender.minBalance = 0n;
  state.sender.amount = 101_000n;
  await assert.rejects(
    api.buildAssetTransfer(endpoint, 'testnet', sender, sender, 0n, '10458941', true),
    /0.1 ALGO/,
  );
  state.sender.amount = 201_000n;
  await api.buildAssetTransfer(endpoint, 'testnet', sender, sender, 0n, '10458941', true);
});

test('ASA opt-in rejects disguised payments, duplicate opt-ins, and invalid IDs', async () => {
  const { state, api } = fixture();
  await assert.rejects(
    api.buildAssetTransfer(endpoint, 'testnet', sender, receiver, 0n, '10458941', true),
    /self-transfer/,
  );
  await assert.rejects(
    api.buildAssetTransfer(endpoint, 'testnet', sender, sender, 1n, '10458941', true),
    /self-transfer/,
  );
  state.sender.assets = [{ assetId: 10458941n, amount: 0n, isFrozen: false }];
  await assert.rejects(
    api.buildAssetTransfer(endpoint, 'testnet', sender, sender, 0n, '10458941', true),
    /already opted/,
  );
  for (const id of ['0', '-1', '1e8', '10458941.0', '18446744073709551616'])
    await assert.rejects(
      api.buildAssetTransfer(endpoint, 'testnet', sender, sender, 0n, id, true),
      /Asset ID/,
    );
});

test('ASA transfers check both holdings, frozen status, exact quantities and ALGO fees', async () => {
  const { state, api } = fixture();
  state.sender = {
    amount: 201_000n,
    minBalance: 200_000n,
    assets: [{ assetId: 10458941n, amount: 1_000_001n, isFrozen: false }],
  };
  const transfer = () =>
    api.buildAssetTransfer(endpoint, 'testnet', sender, receiver, 1_000_001n, '10458941');
  const result = await transfer();
  assert.equal(result.transaction.assetTransfer.amount, 1_000_001n);
  assert.equal(result.transaction.fee, 1000n);
  assert.equal(result.reserveMicroAlgos, 0n);
  state.sender.amount--;
  await assert.rejects(transfer(), /Insufficient ALGO/);
  state.sender.amount++;
  state.sender.assets[0].isFrozen = true;
  await assert.rejects(transfer(), /sender.*frozen/);
  state.sender.assets[0].isFrozen = false;
  state.sender.assets[0].amount--;
  await assert.rejects(transfer(), /Insufficient ASA/);
  state.sender.assets[0].amount++;
  state.receiver.assets[0].isFrozen = true;
  await assert.rejects(transfer(), /Recipient/);
  state.receiver.assets = [];
  await assert.rejects(transfer(), /Recipient/);
});

test('ASA operations reject a mismatched genesis ID or hash before metadata lookup', async () => {
  for (const mismatch of ['id', 'hash']) {
    const { state, api } = fixture();
    if (mismatch === 'id') state.params.genesisID = 'mainnet-v1.0';
    else state.params.genesisHash = new Uint8Array(32);
    await assert.rejects(api.getAlgoAssets(endpoint, sender, 'testnet'), /mismatch|genesis hash/);
    assert.equal(state.metadataRequests, 0);
  }
});

test('metadata cannot impersonate curated assets or change their decimals', async () => {
  const { state, api } = fixture();
  state.asset.params.decimals = 0;
  await assert.rejects(
    api.buildAssetTransfer(endpoint, 'testnet', sender, sender, 0n, '10458941', true),
    /precision/,
  );
  state.asset.index = 123n;
  await assert.rejects(
    api.buildAssetTransfer(endpoint, 'testnet', sender, sender, 0n, '10458941', true),
    /different asset ID/,
  );
  const metadata = await api.loadAssetMetadata(
    {
      getAssetByID: () => ({
        do: async () => ({ index: 123n, params: { decimals: 0, name: 'USDC', unitName: 'USDC' } }),
      }),
    },
    'testnet',
    '123',
  );
  assert.equal(metadata.curated, false);
});

test('holdings include zero balances and frozen status without dropping uncurated assets', async () => {
  const { state, api } = fixture();
  state.sender.assets = [{ assetId: 10458941n, amount: 0n, isFrozen: true }];
  const [holding] = await api.getAlgoAssets(endpoint, sender, 'testnet');
  assert.equal(holding.amountAtomic, '0');
  assert.equal(holding.frozen, true);
  assert.equal(holding.metadata.symbol, 'USDC');
  assert.equal(holding.metadata.curated, true);
});
