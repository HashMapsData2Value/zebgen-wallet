import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCookieCoreRpc, validateCoreRequest } from '../lib/bitcoin/core/rpc.mjs';
import { Readable, Writable } from 'node:stream';
import { handleCoreNativeMessage, runCoreNativeHost } from '../lib/bitcoin/core/nativeHost.mjs';
import { BITCOIN_GENESIS_HASHES } from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import { BitcoinCore } from '../lib/bitcoin/core/client.ts';
import { bitcoinNetwork } from '../lib/bitcoin/network.ts';
import { deriveBitcoinPublicDescriptors } from '../lib/bitcoin/wallet/keyMaterial.ts';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as seedVault from '../lib/wallet/seedVault.ts';
import { Address, OutScript, Transaction } from '@scure/btc-signer';
import { p2wpkh } from '@scure/btc-signer';
import { HDKey } from '@scure/bip32';
import { planCoreHostInstallation, installCoreHost } from '../lib/bitcoin/core/installHost.mjs';
import { createHttpCoreRpc, coreEndpoint } from '../lib/bitcoin/core/httpTransport.ts';

const identity = {
  network: 'regtest',
  genesisHash: BITCOIN_GENESIS_HASHES.regtest,
  signetChallenge: '',
};
const mnemonic =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

test('Core pending inspection resolves incoming, outgoing and chained transactions without historical recovery', async () => {
  const { deriveBitcoinWalletAddress } = await import('../lib/bitcoin/wallet/keyMaterial.ts');
  const address = deriveBitcoinWalletAddress(mnemonic, { network: 'regtest', account: 0 }).address;
  const script = OutScript.encode(Address(bitcoinNetwork(identity)).decode(address));
  const foreign = OutScript.encode(
    Address(bitcoinNetwork(identity)).decode(
      deriveBitcoinWalletAddress(mnemonic, { network: 'regtest', account: 1 }).address,
    ),
  );
  const incoming = new Transaction();
  incoming.addInput({ txid: '22'.repeat(32), index: 0 });
  incoming.addOutput({ script, amount: 99_000n });
  const outgoing = new Transaction();
  outgoing.addInput({ txid: incoming.id, index: 0 });
  outgoing.addOutput({ script: foreign, amount: 50_000n });
  outgoing.addOutput({ script, amount: 48_000n });
  const unrelated = new Transaction();
  unrelated.addInput({ txid: '44'.repeat(32), index: 0 });
  unrelated.addOutput({ script: foreign, amount: 99_000n });
  const tip = '11'.repeat(32);
  const rows = new Map([
    [incoming.id, incoming],
    [outgoing.id, outgoing],
    [unrelated.id, unrelated],
  ]);
  const calls = [];
  let mode = 'normal',
    inventories = 0;
  const core = new BitcoinCore(identity, async (method, params) => {
    calls.push(method);
    if (method === 'getblockhash') return identity.genesisHash;
    if (method === 'getblockchaininfo')
      return { blocks: 500, headers: 500, bestblockhash: tip, initialblockdownload: false };
    if (method === 'getrawmempool')
      return {
        txids:
          mode === 'empty'
            ? []
            : mode === 'limit'
              ? Array.from({ length: 501 }, () => incoming.id)
              : [...rows.keys()],
        mempool_sequence: mode === 'changed' ? ++inventories : 1,
      };
    if (method === 'getrawtransaction')
      return Buffer.from(
        (mode === 'substitute' ? incoming : rows.get(params[0])).unsignedTx,
      ).toString('hex');
    if (method === 'gettxout')
      return mode === 'unknown'
        ? null
        : {
            bestblock: tip,
            value: 0.001,
            confirmations: 10,
            scriptPubKey: { hex: Buffer.from(foreign).toString('hex') },
          };
    throw new Error(`Unexpected pending RPC ${method}`);
  });
  const activity = await core.getPendingTransactions(address);
  assert.equal(activity.transactions.length, 2);
  assert.equal(activity.transactions.find((row) => row.txid === incoming.id).net, 99_000n);
  assert.equal(activity.transactions.find((row) => row.txid === outgoing.id).net, -51_000n);
  assert.equal(activity.transactions.find((row) => row.txid === outgoing.id).fee, 1_000n);
  assert.ok(
    !calls.some((method) =>
      ['scantxoutset', 'createwallet', 'importdescriptors', 'rescanblockchain'].includes(method),
    ),
  );
  mode = 'empty';
  assert.deepEqual((await core.getPendingTransactions(address)).transactions, []);
  for (const failure of ['limit', 'changed', 'substitute', 'unknown']) {
    mode = failure;
    inventories = 0;
    await assert.rejects(core.getPendingTransactions(address));
  }
  mode = 'normal';
  const replacement = new Transaction();
  replacement.addInput({ txid: incoming.id, index: 0 });
  replacement.addOutput({ script: foreign, amount: 60_000n });
  replacement.addOutput({ script, amount: 37_000n });
  rows.delete(outgoing.id);
  rows.set(replacement.id, replacement);
  const replaced = await core.getPendingTransactions(address);
  assert.ok(!replaced.transactions.some((row) => row.txid === outgoing.id));
  assert.equal(replaced.transactions.find((row) => row.txid === replacement.id).net, -62_000n);
  assert.equal(replaced.transactions.find((row) => row.txid === replacement.id).fee, 2_000n);
  assert.doesNotThrow(() => validateCoreRequest('getrawmempool', [false, true]));
  assert.doesNotThrow(() => validateCoreRequest('getrawtransaction', [incoming.id, false]));
  for (const params of [[], [true], [false], [true, true], [false, true, true]])
    assert.throws(() => validateCoreRequest('getrawmempool', params));
  assert.throws(() => validateCoreRequest('getrawtransaction', [incoming.id, true]));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(core.getPendingTransactions(address, controller.signal), {
    name: 'AbortError',
  });
});

test('Core address lookup scans only confirmed UTXOs without a wallet import or historical rescan', async () => {
  const { address } = (
    await import('../lib/bitcoin/wallet/keyMaterial.ts')
  ).deriveBitcoinWalletAddress(mnemonic, { network: 'regtest', account: 0 });
  const script = Buffer.from(
    OutScript.encode(Address(bitcoinNetwork(identity)).decode(address)),
  ).toString('hex');
  const tip = '11'.repeat(32);
  const output = { txid: '22'.repeat(32), vout: 0, scriptPubKey: script, amount: 0.25, height: 1 };
  const calls = [];
  let mode = 'normal';
  let tipReads = 0;
  let duringScan;
  const core = new BitcoinCore(identity, async (method, params) => {
    calls.push({ method, params });
    if (method === 'getblockhash')
      return mode === 'genesis' ? '33'.repeat(32) : identity.genesisHash;
    if (method === 'getblockchaininfo')
      return {
        blocks: 500,
        headers: 500,
        bestblockhash: mode === 'changed' && ++tipReads > 1 ? '44'.repeat(32) : tip,
        initialblockdownload: false,
        pruned: true,
      };
    if (method === 'scantxoutset') {
      assert.deepEqual(params, ['start', [`addr(${address})`]]);
      duringScan?.abort();
      return {
        success: mode !== 'incomplete',
        height: 500,
        bestblock: mode === 'fork' ? '44'.repeat(32) : tip,
        total_amount: mode === 'empty' ? 0 : mode === 'amount' ? 0.5 : 0.25,
        unspents:
          mode === 'empty'
            ? []
            : mode === 'duplicate'
              ? [output, output]
              : [
                  {
                    ...output,
                    ...(mode === 'script' ? { scriptPubKey: '00' } : {}),
                    ...(mode === 'immature' ? { height: 500 } : {}),
                  },
                ],
      };
    }
    if (method === 'gettxout') {
      assert.equal(params[2], false);
      if (mode === 'spent') return null;
      return {
        bestblock: tip,
        value: 0.25,
        confirmations: mode === 'immature' ? 1 : 500,
        coinbase: true,
        scriptPubKey: { hex: script },
      };
    }
    throw new Error(`Unexpected scan RPC ${method}`);
  });
  const balance = await core.scanConfirmedBalance(address);
  assert.equal(balance.total, 25_000_000n);
  assert.equal(balance.pending, null);
  assert.equal(balance.confirmedOnly, true);
  assert.ok(
    !calls.some(({ method }) =>
      ['createwallet', 'importdescriptors', 'rescanblockchain', 'getwalletinfo'].includes(method),
    ),
  );
  mode = 'empty';
  assert.equal((await core.scanConfirmedBalance(address)).total, 0n);
  mode = 'immature';
  const immature = await core.scanConfirmedBalance(address);
  assert.equal(immature.confirmed, 0n);
  assert.equal(immature.immature, 25_000_000n);
  for (const failure of [
    'incomplete',
    'fork',
    'amount',
    'duplicate',
    'script',
    'genesis',
    'spent',
    'changed',
  ]) {
    mode = failure;
    tipReads = 0;
    await assert.rejects(core.scanConfirmedBalance(address));
  }
  mode = 'normal';
  duringScan = new AbortController();
  await assert.rejects(core.scanConfirmedBalance(address, duringScan.signal), {
    name: 'AbortError',
  });
  const controller = new AbortController();
  controller.abort();
  const count = calls.length;
  await assert.rejects(core.scanConfirmedBalance(address, controller.signal), {
    name: 'AbortError',
  });
  assert.equal(calls.length, count);
  for (const params of [
    ['abort'],
    ['start', ['raw(00)']],
    ['start', [`addr(${address})`, `addr(${address})`]],
    ['status'],
  ])
    assert.throws(() => validateCoreRequest('scantxoutset', params), /Unsupported/);
});

test('extension Core HTTP authenticates directly, scopes wallet calls and rejects unsafe requests', async () => {
  let calls = 0;
  const connection = {
    endpoint: 'http://127.0.0.1:18443',
    username: 'zebgen',
    password: 'synthetic-only',
  };
  const rpc = createHttpCoreRpc(connection, async (url, options) => {
    calls++;
    const body = JSON.parse(options.body);
    assert.equal(
      url,
      body.method === 'getwalletinfo'
        ? 'http://127.0.0.1:18443/wallet/zebgen-watchonly'
        : 'http://127.0.0.1:18443/',
    );
    assert.equal(
      options.headers.Authorization,
      `Basic ${Buffer.from('zebgen:synthetic-only').toString('base64')}`,
    );
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    return Response.json({
      jsonrpc: '2.0',
      id: body.id,
      result: body.method === 'getblockhash' ? identity.genesisHash : {},
    });
  });
  assert.equal(await rpc('getblockhash', [0]), identity.genesisHash);
  await rpc('getwalletinfo', []);
  for (const method of ['stop', 'dumpprivkey', 'importprivkey', 'walletpassphrase', 'loadwallet'])
    await assert.rejects(rpc(method, []), /Unsupported/);
  await assert.rejects(rpc('createwallet', ['other']), /Unsupported/);
  assert.equal(calls, 2);
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(rpc('getblockhash', [0], abort.signal), { name: 'AbortError' });
  assert.equal(calls, 2);
  for (const endpoint of [
    'http://example.com',
    'http://192.168.1.2:8332',
    'https://user:secret@example.com',
    'https://example.com/wallet/other',
    'https://example.com/?token=secret',
  ])
    assert.throws(() => coreEndpoint(endpoint));
  assert.equal(coreEndpoint('https://node.example.com:8332'), 'https://node.example.com:8332/');
  assert.equal(coreEndpoint('http://localhost:8332'), 'http://localhost:8332/');
  for (const response of [
    new Response('do not echo synthetic-only', { status: 401 }),
    new Response('synthetic-only'),
    Response.json({ jsonrpc: '2.0', id: 'wrong', result: true }),
  ]) {
    const failing = createHttpCoreRpc(connection, async () => response);
    await assert.rejects(
      failing('getblockhash', [0]),
      (error) => !error.message.includes('synthetic-only'),
    );
  }
  const oversized = createHttpCoreRpc(connection, async () => new Response('x'.repeat(900001)));
  await assert.rejects(oversized('getblockhash', [0]), /download limit/);
});

test('Core RPC confines authentication to loopback and refuses key and administrative methods', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'zebgen-core-auth-'));
  const cookieFile = join(directory, '.cookie');
  const cookie = '__cookie__:synthetic-test-secret';
  await writeFile(cookieFile, cookie, { mode: 0o600 });
  let calls = 0;
  try {
    const rpc = createCookieCoreRpc({
      endpoint: 'http://127.0.0.1:18443/',
      cookieFile,
      fetcher: async (url, options) => {
        calls++;
        assert.equal(url, 'http://127.0.0.1:18443/');
        assert.equal(
          options.headers.Authorization,
          `Basic ${Buffer.from(cookie).toString('base64')}`,
        );
        assert.equal(options.redirect, 'error');
        const request = JSON.parse(options.body);
        assert.equal(request.method, 'getblockhash');
        assert.deepEqual(request.params, [0]);
        return Response.json({ jsonrpc: '2.0', id: request.id, result: '11'.repeat(32) });
      },
    });
    assert.equal(await rpc('getblockhash', [0]), '11'.repeat(32));
    for (const method of [
      'dumpprivkey',
      'importprivkey',
      'walletpassphrase',
      'stop',
      'generatetoaddress',
    ])
      await assert.rejects(rpc(method, []), /Unsupported/);
    await assert.rejects(rpc('createwallet', ['other', false]), /Unsupported/);
    await assert.rejects(rpc('getblockhash', [-1]), /Unsupported/);
    for (const params of [[-1], [1.5], [], [0, 10], ['0']])
      await assert.rejects(rpc('rescanblockchain', params), /Unsupported/);
    await assert.rejects(rpc('sendrawtransaction', ['abc']), /Unsupported/);
    const swapDescriptor = `wpkh(02${'11'.repeat(32)})#abcdefgh`;
    assert.doesNotThrow(() => validateCoreRequest('getdescriptorinfo', [swapDescriptor]));
    assert.doesNotThrow(() =>
      validateCoreRequest('importdescriptors', [
        [{ desc: swapDescriptor, active: false, timestamp: 0 }],
      ]),
    );
    for (const entry of [
      { desc: swapDescriptor, active: true, timestamp: 0 },
      { desc: swapDescriptor, active: false, timestamp: 1 },
      { desc: `wpkh(${'11'.repeat(32)})#abcdefgh`, active: false, timestamp: 0 },
      { desc: swapDescriptor, active: false, timestamp: 0, range: [0, 999] },
    ])
      assert.throws(() => validateCoreRequest('importdescriptors', [[entry]]), /Unsupported/);
    assert.doesNotThrow(() =>
      validateCoreRequest('listunspent', [
        0,
        9999999,
        [],
        true,
        { maximumCount: 501, include_immature_coinbase: true },
      ]),
    );
    for (const options of [
      { maximumCount: 500, include_immature_coinbase: true },
      { maximumCount: 501 },
      { maximumCount: 501, include_immature_coinbase: true, minimumAmount: 1 },
    ])
      await assert.rejects(rpc('listunspent', [0, 9999999, [], true, options]), /Unsupported/);
    await assert.rejects(rpc('listunspent', [0, 9999999, [], true]), /Unsupported/);
    for (const params of [
      [identity.genesisHash, 1, true, false, false],
      [identity.genesisHash, 1, true, false, true, 'other'],
    ])
      await assert.rejects(rpc('listsinceblock', params), /Unsupported/);
    assert.equal(calls, 1);
    for (const endpoint of [
      'https://example.com/',
      'http://localhost/',
      'http://user:secret@127.0.0.1/',
      'http://127.0.0.1/wallet/other',
      'http://127.0.0.1/?token=secret',
    ])
      assert.throws(() => createCookieCoreRpc({ endpoint, cookieFile }), /loopback/);
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(rpc('getblockhash', [0], abort.signal), { name: 'AbortError' });
    assert.equal(calls, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('Core HTTP credentials persist sealed under the wallet secret, network-bound and never silently replaced by Esplora', async () => {
  const local = {};
  let allowed = true;
  const area = (records) => ({
    get: async () => ({ ...records }),
    set: async (entries) => Object.assign(records, entries),
    remove: async (key) => {
      delete records[key];
    },
  });
  const api = {};
  runInNewContext(
    ts.transpileModule(
      readFileSync(new URL('../lib/bitcoin/core/connection.ts', import.meta.url), 'utf8'),
      {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      },
    ).outputText,
    {
      exports: api,
      crypto,
      Error,
      URL,
      require(name) {
        if (name === 'wxt/browser') return { browser: { storage: { local: area(local) } } };
        if (name === 'leakswap-utils/dist/bitcoinSwapHandshake.js')
          return { BITCOIN_GENESIS_HASHES };
        if (name === '../networkConnection.ts')
          return {
            bitcoinConnectionKey(network) {
              assert.ok(Object.hasOwn(BITCOIN_GENESIS_HASHES, network));
            },
            hasBitcoinHostPermission: async () => allowed,
          };
        if (name === './client.ts') return { BitcoinCore };
        if (name === '../../wallet/seedVault.ts') return seedVault;
        if (name === './httpTransport.ts') return { createHttpCoreRpc, coreEndpoint };
        throw new Error(`Unexpected connection import ${name}`);
      },
    },
  );
  const connection = {
    endpoint: 'http://127.0.0.1:18443',
    username: 'test',
    password: 'rpc-secret',
  };
  assert.equal(api.LOCAL_REGTEST_CORE_DEFAULTS.endpoint, 'http://127.0.0.1:18443/');
  assert.equal(api.LOCAL_REGTEST_CORE_DEFAULTS.username, 'leakswap');
  assert.equal(api.LOCAL_REGTEST_CORE_DEFAULTS.password, 'leakswap-regtest');
  assert.ok(Object.isFrozen(api.LOCAL_REGTEST_CORE_DEFAULTS));
  for (const settings of [
    null,
    { endpoint: 'http://127.0.0.1:18443/', username: 'leakswap' },
    { endpoint: 'http://localhost:18443/', username: '__cookie__' },
    { endpoint: 'http://127.0.0.1:55664/', username: 'leakswap' },
  ]) {
    const defaults = api.getBitcoinCoreFormDefaults('regtest', settings);
    assert.equal(defaults.username, 'leakswap');
    assert.equal(defaults.password, 'leakswap-regtest');
    if (settings) assert.equal(defaults.endpoint, settings.endpoint);
  }
  for (const [network, settings] of [
    ['mainnet', null],
    ['testnet4', null],
    ['regtest', { endpoint: 'http://127.0.0.1:18443/', username: 'custom-user' }],
    ['regtest', { endpoint: 'http://127.0.0.1:55664/', username: '__cookie__' }],
    ['regtest', { endpoint: 'https://core.example.com/', username: 'leakswap' }],
    ['mainnet', { endpoint: 'http://127.0.0.1:8332/', username: 'leakswap' }],
  ]) {
    const defaults = api.getBitcoinCoreFormDefaults(network, settings);
    assert.equal(defaults.password, '');
    assert.equal(defaults.username, settings?.username ?? '');
  }
  const secret = 'wallet-secret';
  await assert.rejects(
    api.createConfiguredBitcoinCore('regtest', secret),
    /Configure Bitcoin Core/,
  );
  await assert.rejects(api.saveBitcoinCoreConnection('regtest', connection, ''), /Unlock Zebgen/);
  await api.saveBitcoinCoreConnection('regtest', connection, secret);
  assert.ok(!JSON.stringify(local).includes('rpc-secret'));
  assert.equal((await api.getBitcoinCoreConnection('regtest', secret)).password, 'rpc-secret');
  assert.equal(Object.hasOwn(await api.getBitcoinCoreSettings('regtest'), 'password'), false);
  assert.ok((await api.createConfiguredBitcoinCore('regtest', secret)) instanceof BitcoinCore);
  await assert.rejects(api.getBitcoinCoreConnection('regtest', ''), /Unlock Zebgen/);
  await assert.rejects(api.getBitcoinCoreConnection('regtest', 'wrong-secret'));
  await assert.rejects(api.getBitcoinCoreConnection('mainnet', secret), /Configure/);
  allowed = false;
  await assert.rejects(api.createConfiguredBitcoinCore('regtest', secret), /Permission/);
  allowed = true;
  const key = api.bitcoinCoreConnectionKey('regtest');
  const saved = local[key];
  local[key] = { ...saved, revision: 'stale' };
  await assert.rejects(api.createConfiguredBitcoinCore('regtest', secret), /do not match/);
  const { password: _sealed, ...unsealed } = saved;
  local[key] = unsealed;
  await assert.rejects(api.getBitcoinCoreSettings('regtest'), /Invalid stored/);
  local[key] = saved;
  await api.saveBitcoinCoreConnection('regtest', null, secret);
  assert.equal(local[key], undefined);
  await assert.rejects(api.saveBitcoinCoreConnection('signet', connection, secret), /Signet/);
});

test('native Core helper checks origin, framing, genesis and public-only imports', async () => {
  const origin = `chrome-extension://${'a'.repeat(32)}/`;
  const request = {
    version: 1,
    id: 'request-1',
    network: 'regtest',
    method: 'getblockchaininfo',
    params: [],
  };
  const calls = [];
  const rpc = async (method) => {
    calls.push(method);
    return method === 'getblockhash' ? BITCOIN_GENESIS_HASHES.regtest : { blocks: 12 };
  };
  const bytes = Buffer.from(JSON.stringify(request));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(bytes.length);
  const output = [];
  const options = {
    input: Readable.from([header.subarray(0, 2), Buffer.concat([header.subarray(2), bytes])]),
    output: new Writable({
      write(chunk, encoding, callback) {
        output.push(chunk);
        callback();
      },
    }),
    rpc,
    network: 'regtest',
    origin,
    expectedOrigin: origin,
  };
  await runCoreNativeHost(options);
  const response = Buffer.concat(output);
  assert.equal(response.readUInt32LE(0), response.length - 4);
  assert.deepEqual(JSON.parse(response.subarray(4)), {
    version: 1,
    id: request.id,
    ok: true,
    result: { blocks: 12 },
  });
  assert.deepEqual(calls, ['getblockhash', 'getblockchaininfo']);
  calls.length = 0;
  await assert.rejects(
    runCoreNativeHost({ ...options, origin: `chrome-extension://${'b'.repeat(32)}/` }),
    /authorized/,
  );
  await assert.rejects(
    handleCoreNativeMessage({ ...request, method: 'dumpprivkey' }, { rpc, network: 'regtest' }),
    /Unsupported/,
  );
  assert.equal(calls.length, 0);
  await assert.rejects(
    handleCoreNativeMessage(request, { rpc: async () => '00'.repeat(32), network: 'regtest' }),
    /genesis/,
  );
  const oversized = Buffer.alloc(4);
  oversized.writeUInt32LE(1_000_000);
  await assert.rejects(
    runCoreNativeHost({ ...options, input: Readable.from([oversized]) }),
    /size/,
  );
  await assert.rejects(
    runCoreNativeHost({ ...options, input: Readable.from([header, bytes.subarray(0, 5)]) }),
    /incomplete/,
  );
});

test('Core cookie rotation, bounded responses and error redaction are enforced', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'zebgen-core-errors-'));
  const cookieFile = join(directory, '.cookie');
  const secret = '__cookie__:synthetic-only-never-log';
  await writeFile(cookieFile, secret, { mode: 0o600 });
  let cancelled = false;
  try {
    const rpc = createCookieCoreRpc({
      endpoint: 'http://127.0.0.1/',
      cookieFile,
      fetcher: async (url, options) => {
        const { id } = JSON.parse(options.body);
        return Response.json({ jsonrpc: '2.0', id, error: { code: -5, message: secret } });
      },
    });
    await assert.rejects(rpc('getblockhash', [0]), (error) => {
      assert.match(error.message, /RPC error \(-5\)/);
      assert.ok(!error.stack.includes(secret));
      return true;
    });
    const rotated = '__cookie__:rotated-synthetic-only';
    await writeFile(cookieFile, rotated);
    const headers = [];
    const fresh = createCookieCoreRpc({
      endpoint: 'http://127.0.0.1/',
      cookieFile,
      fetcher: async (url, options) => {
        headers.push(options.headers.Authorization);
        const { id } = JSON.parse(options.body);
        return Response.json({ jsonrpc: '2.0', id, result: 0 });
      },
    });
    await fresh('getblockhash', [0]);
    await writeFile(cookieFile, secret);
    await fresh('getblockhash', [0]);
    assert.equal(headers[0], `Basic ${Buffer.from(rotated).toString('base64')}`);
    assert.equal(headers[1], `Basic ${Buffer.from(secret).toString('base64')}`);
    const oversized = createCookieCoreRpc({
      endpoint: 'http://127.0.0.1/',
      cookieFile,
      fetcher: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(900_001));
            },
            cancel() {
              cancelled = true;
            },
          }),
        ),
    });
    await assert.rejects(oversized('getblockhash', [0]), /download limit/);
    assert.equal(cancelled, true);
    const mismatched = createCookieCoreRpc({
      endpoint: 'http://127.0.0.1/',
      cookieFile,
      fetcher: async () => Response.json({ jsonrpc: '2.0', id: 'different', result: 0 }),
    });
    await assert.rejects(mismatched('getblockhash', [0]), /Invalid/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('Core refuses unsafe wallets, unfinished scans, missing history and uncertain broadcasts', async () => {
  let genesis = identity.genesisHash;
  const blockchain = {
    blocks: 10,
    headers: 10,
    bestblockhash: '11'.repeat(32),
    initialblockdownload: false,
    pruned: false,
  };
  const wallet = {
    private_keys_enabled: false,
    descriptors: true,
    scanning: false,
    lastprocessedblock: { hash: blockchain.bestblockhash, height: 10 },
  };
  const calls = [];
  const rpc = async (method) => {
    calls.push(method);
    if (method === 'getblockhash') return genesis;
    if (method === 'getblockchaininfo') return blockchain;
    if (method === 'getwalletinfo') return wallet;
    throw new Error('Unexpected RPC call.');
  };
  const core = new BitcoinCore(identity, rpc);
  await assert.rejects(core.getBalance('not-disclosed'), /coverage has not been verified/);
  const descriptors = deriveBitcoinPublicDescriptors(mnemonic, { network: 'regtest', account: 0 });
  for (const state of [
    { private_keys_enabled: true },
    { descriptors: false },
    { scanning: { progress: 0.2 } },
  ]) {
    const previous = { ...wallet };
    Object.assign(wallet, state);
    await assert.rejects(
      core.importPublicDescriptors(descriptors),
      /private-keys-disabled|incomplete/,
    );
    Object.assign(wallet, previous);
  }
  blockchain.initialblockdownload = true;
  await assert.rejects(core.importPublicDescriptors(descriptors), /syncing/);
  blockchain.initialblockdownload = false;
  blockchain.pruned = true;
  await assert.rejects(core.importPublicDescriptors(descriptors), /unpruned/);
  blockchain.pruned = false;
  assert.ok(!calls.includes('importdescriptors'));
  calls.length = 0;
  for (const options of [
    { startHeight: -1 },
    { startHeight: 0.5 },
    { rangeEnd: 18 },
    { rangeEnd: 10000 },
  ])
    await assert.rejects(
      core.importPublicDescriptors(descriptors, undefined, options),
      /Invalid Bitcoin recovery/,
    );
  assert.deepEqual(calls, []);
  await assert.rejects(
    core.importPublicDescriptors(descriptors, undefined, { startHeight: 11 }),
    /after the node tip/,
  );
  await assert.rejects(
    core.importPublicDescriptors(descriptors, undefined, {
      startHeight: 1,
      startCheckpoint: { height: 1, blockHash: '33'.repeat(32) },
    }),
    /birth checkpoint changed/,
  );
  assert.ok(!calls.includes('importdescriptors'));
  const incomplete = new BitcoinCore(identity, async (method, params) => {
    if (method === 'getblockhash') return genesis;
    if (method === 'getblockchaininfo') return blockchain;
    if (method === 'getwalletinfo') return wallet;
    if (method === 'getblockheader') return { height: 10, time: 1700000000 };
    if (method === 'listdescriptors') return { descriptors: [] };
    if (method === 'getdescriptorinfo')
      return {
        descriptor: `${params[0]}#aaaaaaaa`,
        hasprivatekeys: false,
        isrange: true,
        issolvable: true,
      };
    if (method === 'importdescriptors') return [{ success: true }, { success: true }];
    if (method === 'rescanblockchain') return { start_height: 1, stop_height: 9 };
    throw new Error(`Unexpected incomplete scan RPC ${method}.`);
  });
  await assert.rejects(
    incomplete.importPublicDescriptors(descriptors, undefined, { startHeight: 1 }),
    /limited-history scan did not complete/,
  );
  await assert.rejects(incomplete.getBalance('not-disclosed'), /coverage has not been verified/);
  calls.length = 0;
  genesis = '00'.repeat(32);
  await assert.rejects(core.importPublicDescriptors(descriptors), /genesis/);
  assert.deepEqual(calls, ['getblockhash']);
  await assert.rejects(
    core.importPublicDescriptors({
      receiving: 'wpkh(xprvPRIVATE/0/*)',
      change: descriptors.change,
    }),
    /Only public/,
  );
  assert.throws(
    () =>
      new BitcoinCore(
        { network: 'signet', genesisHash: BITCOIN_GENESIS_HASHES.signet, signetChallenge: '' },
        rpc,
      ),
    /challenge verification/,
  );
  const transaction = new Transaction();
  transaction.addInput({ txid: '01'.repeat(32), index: 0 });
  transaction.addOutput({ script: Uint8Array.from([0, 20, ...Array(20).fill(2)]), amount: 9000n });
  let broadcasts = 0;
  const uncertain = new BitcoinCore(identity, async (method) => {
    if (method === 'getblockhash') return identity.genesisHash;
    if (method === 'sendrawtransaction') {
      broadcasts++;
      throw new Error('Lost response.');
    }
    throw new Error('Unexpected RPC.');
  });
  await assert.rejects(uncertain.broadcast(transaction.unsignedTx), /outcome is uncertain/);
  assert.equal(broadcasts, 1);
  const fees = new BitcoinCore(identity, async (method) =>
    method === 'getblockhash' ? identity.genesisHash : { feerate: 0.00002 },
  );
  assert.equal(await fees.estimateFeeRate(6), 2n);
});

test('Core swap watch imports only a public static descriptor and verifies full-history coverage', async () => {
  const publicKey = Uint8Array.from(
    Buffer.from('0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798', 'hex'),
  );
  const raw = `wpkh(${Buffer.from(publicKey).toString('hex')})`;
  const descriptor = `${raw}#aaaaaaaa`;
  let stored = [];
  let imports = 0;
  let importSuccess = true;
  let descriptorInfo = { descriptor, hasprivatekeys: false, isrange: false, issolvable: true };
  const blockchain = {
    blocks: 10,
    headers: 10,
    bestblockhash: '11'.repeat(32),
    initialblockdownload: false,
    pruned: false,
  };
  const wallet = {
    private_keys_enabled: false,
    descriptors: true,
    scanning: false,
    lastprocessedblock: { height: 10, hash: blockchain.bestblockhash },
  };
  const core = new BitcoinCore(identity, async (method, params) => {
    validateCoreRequest(method, params);
    if (method === 'getblockhash') return identity.genesisHash;
    if (method === 'getblockchaininfo') return blockchain;
    if (method === 'getwalletinfo') return wallet;
    if (method === 'getdescriptorinfo') {
      assert.deepEqual(params, [raw]);
      return descriptorInfo;
    }
    if (method === 'listdescriptors') return { descriptors: stored };
    if (method === 'importdescriptors') {
      assert.deepEqual(params, [[{ desc: descriptor, active: false, timestamp: 0 }]]);
      imports++;
      if (importSuccess) stored = [{ desc: descriptor, timestamp: 1, active: false }];
      return [{ success: importSuccess }];
    }
    throw new Error(`Unexpected swap watch RPC ${method}`);
  });
  await core.watchSwapPublicKey(publicKey);
  assert.equal(imports, 1);
  await core.watchSwapPublicKey(publicKey);
  assert.equal(
    imports,
    1,
    'Full-history coverage must survive Core timestamp normalization without another scan',
  );
  stored[0].timestamp = 100;
  await core.watchSwapPublicKey(publicKey);
  assert.equal(imports, 2, 'Limited history must be replaced with a full-history import');
  wallet.lastprocessedblock.height = 9;
  await assert.rejects(core.watchSwapPublicKey(publicKey), /scan is incomplete/);
  wallet.lastprocessedblock.height = 10;
  blockchain.pruned = true;
  await assert.rejects(core.watchSwapPublicKey(publicKey), /unpruned/);
  blockchain.pruned = false;
  wallet.private_keys_enabled = true;
  await assert.rejects(core.watchSwapPublicKey(publicKey), /private-keys-disabled/);
  wallet.private_keys_enabled = false;
  descriptorInfo = { ...descriptorInfo, isrange: true };
  await assert.rejects(core.watchSwapPublicKey(publicKey), /rejected the swap public descriptor/);
  descriptorInfo = { ...descriptorInfo, isrange: false };
  stored = [];
  importSuccess = false;
  await assert.rejects(core.watchSwapPublicKey(publicKey), /historical scan failed/);
  await assert.rejects(core.watchSwapPublicKey(new Uint8Array(64)), /compressed public key/);
});

test('Core gap discovery expands both public branches, preserves bounds and fails closed', async () => {
  const descriptors = deriveBitcoinPublicDescriptors(mnemonic, { network: 'regtest', account: 0 });
  const account = HDKey.fromExtendedKey(descriptors.receiving.slice(5).split('/')[0], {
    public: 0x043587cf,
    private: 0x04358394,
  });
  const address = (branch, index) =>
    p2wpkh(account.deriveChild(branch).deriveChild(index).publicKey, bitcoinNetwork(identity))
      .address;
  const receiving = `${descriptors.receiving}#aaaaaaaa`;
  const change = `${descriptors.change}#aaaaaaaa`;
  const tip = '11'.repeat(32);
  let currentRange = 19;
  const ranges = [];
  let mode = 'normal';
  const core = new BitcoinCore(identity, async (method, params) => {
    if (method === 'getblockhash') return identity.genesisHash;
    if (method === 'getblockchaininfo')
      return { blocks: 10, headers: 10, bestblockhash: tip, initialblockdownload: false };
    if (method === 'getwalletinfo')
      return {
        private_keys_enabled: false,
        descriptors: true,
        scanning: false,
        lastprocessedblock: { height: 10, hash: tip },
      };
    if (method === 'listsinceblock') {
      assert.deepEqual(params, [identity.genesisHash, 1, true, false, true]);
      if (mode === 'oversized') return { lastblock: tip, transactions: Array(501).fill({}) };
      const rows = [
        [0, 19],
        [1, 110],
      ].filter(([, index]) => index <= currentRange);
      return {
        lastblock: mode === 'reorg' ? '22'.repeat(32) : tip,
        transactions: rows.map(([branch, index]) => ({
          category: 'receive',
          address: address(branch, index),
        })),
      };
    }
    if (method === 'getaddressinfo') {
      const branch = params[0] === address(0, 19) ? 0 : 1;
      return {
        ismine: true,
        solvable: true,
        parent_desc: branch === 0 ? receiving : change,
        hdkeypath: mode === 'forged' ? 'm/0/20' : `m/${branch}/${branch === 0 ? 19 : 110}`,
      };
    }
    throw new Error(`Unexpected discovery RPC ${method}.`);
  });
  core.importPublicDescriptors = async (_descriptors, _signal, options) => {
    ranges.push(options.rangeEnd);
    currentRange = options.rangeEnd;
    return {
      version: 2,
      ...identity,
      receiving,
      change,
      fromHeight: 0,
      rangeEnd: currentRange,
      start: { height: 0, blockHash: identity.genesisHash },
      timestamp: 0,
      through: { height: 10, blockHash: tip },
    };
  };
  const receipt = await core.discoverPublicDescriptors(descriptors, undefined, {
    rangeEnd: 19,
    gapLimit: 20,
    maxRangeEnd: 999,
  });
  assert.deepEqual(ranges, [19, 119, 219]);
  assert.equal(receipt.discovery.receivingLastUsed, 19);
  assert.equal(receipt.discovery.changeLastUsed, 110);
  assert.equal(receipt.discovery.status, 'gap-found');
  const capped = await core.discoverPublicDescriptors(descriptors, undefined, {
    rangeEnd: 19,
    maxRangeEnd: 25,
  });
  assert.equal(capped.discovery.status, 'range-limit');
  for (const [failureMode, pattern] of [
    ['forged', /does not match/],
    ['reorg', /checkpoint changed/],
    ['oversized', /oversized/],
  ]) {
    mode = failureMode;
    await assert.rejects(
      core.discoverPublicDescriptors(descriptors, undefined, { rangeEnd: 19 }),
      pattern,
    );
    await assert.rejects(core.getBalance('not-disclosed'), /coverage has not been verified/);
  }
  const aborted = new AbortController();
  aborted.abort();
  const before = ranges.length;
  await assert.rejects(core.discoverPublicDescriptors(descriptors, aborted.signal), {
    name: 'AbortError',
  });
  assert.equal(ranges.length, before);
  for (const options of [
    { gapLimit: 0 },
    { gapLimit: 1001 },
    { maxRangeEnd: 18 },
    { maxRangeEnd: 10000 },
  ])
    await assert.rejects(
      core.discoverPublicDescriptors(descriptors, undefined, options),
      /Invalid Bitcoin discovery/,
    );
});

test('Core account balances bind scope, maturity and pending transfers to stable public inventories', async () => {
  const descriptors = deriveBitcoinPublicDescriptors(mnemonic, { network: 'regtest', account: 0 });
  const publicAccount = HDKey.fromExtendedKey(descriptors.receiving.slice(5).split('/')[0], {
    public: 0x043587cf,
    private: 0x04358394,
  });
  const output = (branch, index) =>
    p2wpkh(
      publicAccount.deriveChild(branch).deriveChild(index).publicKey,
      bitcoinNetwork(identity),
    );
  const receiving = output(0, 0);
  const change = output(1, 5);
  const distant = output(0, 2000);
  const tip = '11'.repeat(32);
  const receipt = {
    version: 2,
    ...identity,
    receiving: `${descriptors.receiving}#aaaaaaaa`,
    change: `${descriptors.change}#aaaaaaaa`,
    fromHeight: 0,
    rangeEnd: 999,
    timestamp: 0,
    start: { height: 0, blockHash: identity.genesisHash },
    through: { height: 500, blockHash: tip },
  };
  const coin = (payment, branch, index, txid, amount, confirmations) => ({
    address: payment.address,
    scriptPubKey: Buffer.from(payment.script).toString('hex'),
    parent_descs: [branch === 0 ? receipt.receiving : receipt.change],
    branch,
    index,
    txid,
    vout: 0,
    amount,
    confirmations,
  });
  let rows = [
    coin(receiving, 0, 0, '33'.repeat(32), 0.25, 250),
    coin(change, 1, 5, '44'.repeat(32), 0.5, 1),
    coin(distant, 0, 2000, '55'.repeat(32), 100, 250),
  ];
  let mode = 'normal';
  let inventoryCalls = 0;
  let pendingTransaction;
  let fundingTransaction;
  let rawCalls = 0;
  const rpc = async (method, params) => {
    if (method === 'getblockhash') return params[0] === 0 ? identity.genesisHash : tip;
    if (method === 'getblockchaininfo')
      return { blocks: 500, headers: 500, bestblockhash: tip, initialblockdownload: false };
    if (method === 'getwalletinfo')
      return {
        private_keys_enabled: false,
        descriptors: true,
        scanning: false,
        lastprocessedblock: { height: 500, hash: tip },
      };
    if (method === 'listdescriptors')
      return {
        descriptors: [receipt.receiving, receipt.change].map((desc, index) => ({
          desc,
          internal: index === 1,
          timestamp: 1,
          range: [0, 2999],
        })),
      };
    if (method === 'listunspent') {
      assert.deepEqual(params, [
        0,
        9999999,
        [],
        true,
        { include_immature_coinbase: true, maximumCount: 501 },
      ]);
      inventoryCalls++;
      if (mode === 'oversized') return Array(501).fill(rows[0]);
      if (mode === 'changed' && inventoryCalls % 2 === 0) return rows.slice(1);
      if (mode === 'duplicate') return [...rows, rows[0]];
      return rows;
    }
    if (method === 'getaddressinfo') {
      const row = rows.find((entry) => entry.address === params[0]) ?? { branch: 0, index: 0 };
      return {
        ismine: true,
        solvable: true,
        parent_desc: row.branch === 0 ? receipt.receiving : receipt.change,
        hdkeypath: mode === 'forged' ? 'm/0/1' : `m/${row.branch}/${row.index}`,
      };
    }
    if (method === 'gettxout') {
      if (fundingTransaction && params[0] === fundingTransaction.id)
        return {
          bestblock: tip,
          confirmations: 250,
          value: 0.001,
          coinbase: false,
          scriptPubKey: { hex: Buffer.from(receiving.script).toString('hex') },
        };
      const row = rows.find((entry) => entry.txid === params[0]);
      return {
        bestblock: mode === 'fork' ? '22'.repeat(32) : tip,
        confirmations: row.confirmations,
        value: mode === 'amount' ? row.amount + 0.01 : row.amount,
        coinbase: row.branch === 1 && row.confirmations > 0,
        scriptPubKey: { hex: row.scriptPubKey },
      };
    }
    if (method === 'listsinceblock')
      return {
        lastblock: tip,
        transactions: pendingTransaction
          ? [
              { confirmations: 0, txid: pendingTransaction.id },
              { confirmations: 0, txid: pendingTransaction.id },
            ]
          : [],
      };
    if (method === 'gettransaction') {
      rawCalls++;
      const transaction =
        params[0] === pendingTransaction.id ? pendingTransaction : fundingTransaction;
      return {
        confirmations: transaction === pendingTransaction ? 0 : 250,
        hex: Buffer.from(transaction.unsignedTx).toString('hex'),
      };
    }
    throw new Error(`Unexpected account RPC ${method}.`);
  };
  const core = new BitcoinCore(identity, rpc);
  await assert.rejects(core.getAccountBalance(), /coverage has not been verified/);
  await core.restorePublicDescriptors(receipt, descriptors);
  const balance = await core.getAccountBalance();
  assert.equal(balance.confirmed, 25_000_000n);
  assert.equal(balance.immature, 50_000_000n);
  assert.equal(balance.total, 75_000_000n);
  assert.equal(rawCalls, 0);
  for (const [failure, pattern] of [
    ['oversized', /oversized/],
    ['duplicate', /duplicate/],
    ['forged', /does not match|derivation/],
    ['fork', /changed/],
    ['amount', /changed/],
    ['changed', /changed/],
  ]) {
    mode = failure;
    inventoryCalls = 0;
    await assert.rejects(core.getAccountBalance(), pattern);
  }
  mode = 'normal';
  fundingTransaction = new Transaction();
  fundingTransaction.addInput({ txid: '66'.repeat(32), index: 0 });
  fundingTransaction.addOutput({ script: receiving.script, amount: 100_000n });
  pendingTransaction = new Transaction();
  pendingTransaction.addInput({ txid: fundingTransaction.id, index: 0 });
  pendingTransaction.addOutput({ script: change.script, amount: 99_000n });
  rows = [coin(change, 1, 5, pendingTransaction.id, 0.00099, 0)];
  const transfer = await core.getAccountBalance();
  assert.equal(transfer.confirmed, 100_000n);
  assert.equal(
    transfer.pending,
    -1_000n,
    'A transfer between branches changes the account only by its fee.',
  );
  assert.equal(transfer.total, 99_000n);
  assert.equal(rawCalls, 2);
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(core.getAccountBalance(abort.signal), { name: 'AbortError' });
});

test('extension native transport correlates responses and cancels stale requests', async () => {
  const source = readFileSync(
    new URL('../lib/bitcoin/core/nativeTransport.ts', import.meta.url),
    'utf8',
  );
  const javascript = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  const sent = [];
  let sender = async (message) => ({ version: 1, id: message.id, ok: true, result: 7 });
  runInNewContext(javascript, {
    exports,
    AbortSignal,
    Promise,
    crypto: { randomUUID: () => 'native-test-id' },
    require(name) {
      if (name === '../network.ts') return { bitcoinNetwork };
      if (name === 'wxt/browser')
        return {
          browser: {
            runtime: {
              sendNativeMessage(host, message) {
                sent.push({ host, message });
                return sender(message);
              },
            },
          },
        };
      throw new Error(`Unexpected native transport import: ${name}`);
    },
  });
  const rpc = exports.createNativeCoreRpc(identity);
  assert.equal(await rpc('getblockhash', [0]), 7);
  assert.equal(sent[0].host, 'org.zebgen.bitcoin_core');
  assert.equal(sent[0].message.network, 'regtest');
  assert.ok(!Object.hasOwn(sent[0].message, 'cookie'));
  sender = async () => ({ version: 1, id: 'wrong-id', ok: true, result: 7 });
  await assert.rejects(rpc('getblockhash', [0]), /Invalid/);
  sender = async (message) => ({
    version: 1,
    id: message.id,
    ok: false,
    error: 'untrusted response content',
  });
  await assert.rejects(rpc('getblockhash', [0]), /see local helper logs/);
  sender = async () => new Promise(() => {});
  const controller = new AbortController();
  const pending = rpc('getblockhash', [0], controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('Core receipts restore without rescanning and reject reset checkpoints or incomplete descriptor coverage', async () => {
  const descriptors = deriveBitcoinPublicDescriptors(mnemonic, { network: 'regtest', account: 0 });
  const receipt = {
    version: 2,
    network: 'regtest',
    genesisHash: identity.genesisHash,
    receiving: `${descriptors.receiving}#abcdefgh`,
    change: `${descriptors.change}#12345678`,
    fromHeight: 0,
    rangeEnd: 999,
    start: { height: 0, blockHash: identity.genesisHash },
    timestamp: 0,
    through: { height: 10, blockHash: '11'.repeat(32) },
  };
  const { validateBitcoinCoreRecovery } = await import('../lib/bitcoin/recovery.ts');
  const limited = {
    ...receipt,
    fromHeight: 5,
    rangeEnd: 1499,
    start: { height: 5, blockHash: '55'.repeat(32) },
    timestamp: 1700000000,
  };
  assert.equal(validateBitcoinCoreRecovery(limited, 'regtest').fromHeight, 5);
  assert.equal(validateBitcoinCoreRecovery(limited, 'regtest').rangeEnd, 1499);
  const discovery = {
    gapLimit: 20,
    maxRangeEnd: 9999,
    receivingLastUsed: 7,
    changeLastUsed: 5,
    status: 'gap-found',
  };
  assert.deepEqual(
    validateBitcoinCoreRecovery({ ...limited, discovery }, 'regtest').discovery,
    discovery,
  );
  for (const changes of [
    { gapLimit: 0 },
    { status: 'range-limit' },
    { receivingLastUsed: 1490 },
    { maxRangeEnd: 10000 },
  ])
    assert.throws(
      () =>
        validateBitcoinCoreRecovery(
          { ...limited, discovery: { ...discovery, ...changes } },
          'regtest',
        ),
      /discovery|coverage/,
    );
  for (const changes of [
    { fromHeight: 11 },
    { rangeEnd: 10000 },
    { timestamp: -1 },
    { start: { height: 4, blockHash: '55'.repeat(32) } },
  ])
    assert.throws(
      () => validateBitcoinCoreRecovery({ ...limited, ...changes }, 'regtest'),
      /recovery|coverage/,
    );
  let stored = [receipt.receiving, receipt.change].map((desc, index) => ({
    desc,
    timestamp: 1,
    internal: index === 1,
    range: [0, 999],
  }));
  let checkpoint = receipt.through.blockHash;
  const calls = [];
  const rpc = async (method, params) => {
    calls.push(method);
    if (method === 'getblockhash') return params[0] === 0 ? identity.genesisHash : checkpoint;
    if (method === 'getblockchaininfo')
      return {
        blocks: 10,
        headers: 10,
        bestblockhash: '11'.repeat(32),
        initialblockdownload: false,
      };
    if (method === 'getwalletinfo')
      return {
        private_keys_enabled: false,
        descriptors: true,
        scanning: false,
        lastprocessedblock: { height: 10, hash: '11'.repeat(32) },
      };
    if (method === 'listdescriptors') return { descriptors: stored };
    throw new Error('Unexpected RPC.');
  };
  const core = new BitcoinCore(identity, rpc);
  await core.restorePublicDescriptors(receipt, descriptors);
  assert.ok(!calls.includes('importdescriptors'));
  const active = stored;
  stored = stored.map(({ internal, ...entry }) => ({ ...entry, active: false }));
  await core.restorePublicDescriptors(receipt, descriptors);
  stored = stored.map((entry) => ({ ...entry, active: true }));
  await assert.rejects(
    core.restorePublicDescriptors(receipt, descriptors),
    /missing or incomplete/,
  );
  stored = active;
  checkpoint = '22'.repeat(32);
  await assert.rejects(core.restorePublicDescriptors(receipt, descriptors), /checkpoint changed/);
  await assert.rejects(core.getBalance('not-disclosed'), /coverage has not been verified/);
  checkpoint = receipt.through.blockHash;
  stored = stored.slice(0, 1);
  await assert.rejects(
    core.restorePublicDescriptors(receipt, descriptors),
    /missing or incomplete/,
  );
  await assert.rejects(
    core.restorePublicDescriptors(receipt, { ...descriptors, receiving: 'other-account' }),
    /does not belong/,
  );
});

test('Core host installation is explicit, origin-scoped and refuses to overwrite existing registrations', async () => {
  const home = await mkdtemp(join(tmpdir(), 'zebgen-core-host-plan-'));
  try {
    const plan = planCoreHostInstallation({
      extensionId: 'a'.repeat(32),
      network: 'regtest',
      endpoint: 'http://127.0.0.1:18443/',
      cookieFile: join(home, "cookie with 'quotes'"),
      home,
      platform: 'darwin',
    });
    assert.deepEqual(plan.manifest.allowed_origins, [`chrome-extension://${'a'.repeat(32)}/`]);
    assert.equal(plan.manifest.name, 'org.zebgen.bitcoin_core');
    assert.match(plan.launcher, /^#!\/bin\/sh/);
    assert.ok(plan.launcher.includes('"$@"'));
    await installCoreHost(plan);
    await assert.rejects(installCoreHost(plan), /already exists/);
    assert.throws(
      () =>
        planCoreHostInstallation({
          extensionId: 'invalid',
          network: 'regtest',
          endpoint: 'http://127.0.0.1/',
          cookieFile: '/tmp/test',
          platform: 'darwin',
        }),
      /extension ID/,
    );
    assert.throws(
      () =>
        planCoreHostInstallation({
          extensionId: 'a'.repeat(32),
          network: 'regtest',
          endpoint: 'http://public.example/',
          cookieFile: '/tmp/test',
          platform: 'darwin',
        }),
      /loopback/,
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
