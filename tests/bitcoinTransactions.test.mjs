import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { p2pkh, p2wpkh, SigHash, Transaction } from '@scure/btc-signer';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { BITCOIN_GENESIS_HASHES } from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import { bitcoinNetwork } from '../lib/bitcoin/network.ts';
import {
  bitcoinBalance,
  prepareBitcoinPayment,
  signBitcoinPayment,
} from '../lib/bitcoin/transactions.ts';
import {
  BitcoinEsplora,
  BitcoinNodeHttpError,
  bitcoinConnectionErrorMessage,
} from '../lib/bitcoin/esplora.ts';

test('Bitcoin server failures distinguish access denials, rate limits, timeouts and unreachable networks', async () => {
  const { snapshot } = fixture();
  const requests = [];
  const client = new BitcoinEsplora(
    'https://fixture.invalid/signet/api',
    snapshot.network,
    async (url) => {
      requests.push(url);
      return new Response('Denied', { status: 403 });
    },
  );
  await assert.rejects(client.getBalance(snapshot.address), (failure) => {
    assert.ok(failure instanceof BitcoinNodeHttpError);
    assert.equal(failure.status, 403);
    assert.match(bitcoinConnectionErrorMessage(failure), /Server denied access.*VPN/);
    return true;
  });
  assert.deepEqual(requests, ['https://fixture.invalid/signet/api/block-height/0']);
  assert.match(bitcoinConnectionErrorMessage(new BitcoinNodeHttpError(429)), /rate limit/);
  assert.match(
    bitcoinConnectionErrorMessage(new DOMException('Expired', 'TimeoutError')),
    /timed out/,
  );
  assert.match(bitcoinConnectionErrorMessage(new TypeError('Failed to fetch')), /network or VPN/);
});

function fixture(network = 'regtest', coinbase = false) {
  const identity = { network, genesisHash: BITCOIN_GENESIS_HASHES[network], signetChallenge: '' };
  const key = new Uint8Array(32);
  key[31] = 3;
  const publicKey = secp256k1.getPublicKey(key, true);
  const owner = p2wpkh(publicKey, bitcoinNetwork(identity));
  const destinationKey = new Uint8Array(32);
  destinationKey[31] = 5;
  const recipient = p2wpkh(
    secp256k1.getPublicKey(destinationKey, true),
    bitcoinNetwork(identity),
  ).address;
  const previous = new Transaction();
  previous.addInput({
    txid: coinbase ? '00'.repeat(32) : '01'.repeat(32),
    index: coinbase ? 0xffffffff : 0,
  });
  previous.addOutput({ script: owner.script, amount: 100_000n });
  const snapshot = {
    network: identity,
    address: owner.address,
    height: 200,
    blockHash: '02'.repeat(32),
    outputs: [
      {
        txid: previous.id,
        index: 0,
        amount: 100_000n,
        blockHeight: 190,
        previousTransaction: previous.unsignedTx,
      },
    ],
  };
  const request = {
    publicKey,
    recipient,
    amount: 50_000n,
    feeRate: 2n,
    maxFee: 1000n,
    minConfirmations: 6,
  };
  return { key, publicKey, snapshot, request };
}

test('ordinary P2WPKH payment builds and signs locally on each supported network', () => {
  for (const network of ['mainnet', 'signet', 'testnet4', 'regtest']) {
    const { key, snapshot, request } = fixture(network);
    const review = prepareBitcoinPayment(snapshot, request);
    const signed = signBitcoinPayment(review, key);
    const tx = Transaction.fromRaw(signed.transaction);
    assert.equal(tx.id, signed.txid);
    assert.equal(tx.getOutput(0).amount, request.amount);
    assert.equal(review.amount + review.change + signed.fee, 100_000n);
    assert.ok(signed.fee >= BigInt(signed.vsize) * request.feeRate);
    const witness = tx.getInput(0).finalScriptWitness;
    assert.equal(witness[0].at(-1), SigHash.ALL);
    const unsigned = Transaction.fromPSBT(review.psbt);
    const digest = unsigned.preimageWitnessV0(0, p2pkh(witness[1]).script, SigHash.ALL, 100_000n);
    const der = witness[0].slice(0, -1);
    assert.ok(secp256k1.verify(der, digest, witness[1], { prehash: false, format: 'der' }));
    const signature = secp256k1.Signature.fromBytes(der, 'der');
    const generatorKey = new Uint8Array(32);
    generatorKey[31] = 1;
    const generatorX = BigInt(
      '0x' + Buffer.from(secp256k1.getPublicKey(generatorKey, true).slice(1)).toString('hex'),
    );
    assert.notEqual(signature.r, generatorX);
    assert.equal(key[31], 3);
  }
});

test('forged amounts, owners, outpoints, duplicates and network identities fail closed', () => {
  const { snapshot, request } = fixture();
  for (const output of [
    { ...snapshot.outputs[0], amount: 1n },
    { ...snapshot.outputs[0], txid: '04'.repeat(32) },
    { ...snapshot.outputs[0], index: 3 },
  ])
    assert.throws(() => prepareBitcoinPayment({ ...snapshot, outputs: [output] }, request));
  assert.throws(
    () =>
      prepareBitcoinPayment(
        { ...snapshot, outputs: [...snapshot.outputs, ...snapshot.outputs] },
        request,
      ),
    /Duplicate/,
  );
  assert.throws(
    () => bitcoinBalance({ ...snapshot, address: request.recipient }, request.publicKey, 6),
    /another key/,
  );
  assert.throws(
    () =>
      prepareBitcoinPayment(
        { ...snapshot, network: { ...snapshot.network, genesisHash: '00'.repeat(32) } },
        request,
      ),
    /network/,
  );
});

test('balances separate unconfirmed, insufficiently confirmed and immature coinbase outputs', () => {
  const { snapshot, request, publicKey } = fixture();
  const mempool = { ...snapshot, outputs: [{ ...snapshot.outputs[0], blockHeight: undefined }] };
  assert.equal(bitcoinBalance(mempool, publicKey, 6).unconfirmed, 100_000n);
  assert.equal(bitcoinBalance(mempool, publicKey, 6).spendable, 0n);
  assert.throws(() => prepareBitcoinPayment(mempool, request), /Insufficient/);
  assert.equal(bitcoinBalance(snapshot, publicKey, 12).spendable, 0n);
  const coinbase = fixture('regtest', true);
  assert.equal(bitcoinBalance(coinbase.snapshot, coinbase.publicKey, 6).spendable, 0n);
  assert.equal(
    bitcoinBalance({ ...coinbase.snapshot, height: 289 }, coinbase.publicKey, 6).spendable,
    100_000n,
  );
});

test('signing rejects changed reviews, keys, outputs and excessive fees', () => {
  const { key, snapshot, request } = fixture();
  const review = prepareBitcoinPayment(snapshot, request);
  for (const changed of [
    { ...review, amount: review.amount + 1n },
    { ...review, fee: review.fee + 1n },
    { ...review, recipient: review.sender },
    { ...review, maxFee: 1n },
  ])
    assert.throws(() => signBitcoinPayment(changed, key));
  const otherKey = new Uint8Array(32);
  otherKey[31] = 7;
  assert.throws(() => signBitcoinPayment(review, otherKey), /key/);
  assert.throws(() => prepareBitcoinPayment(snapshot, { ...request, maxFee: 1n }), /maximum/);
});

function esploraFixture(overrides = {}) {
  const base = fixture();
  const output = base.snapshot.outputs[0];
  const row = {
    txid: output.txid,
    vout: output.index,
    value: Number(output.amount),
    status: { confirmed: true, block_height: output.blockHeight, block_hash: '03'.repeat(32) },
  };
  const calls = [];
  let postCount = 0;
  const fetcher = async (url, options) => {
    calls.push({ url, options });
    assert.equal(options.redirect, 'error');
    options.signal.throwIfAborted();
    const path = new URL(url).pathname.slice(1);
    if (overrides[path]) return overrides[path](options);
    let body;
    if (path === 'block-height/0') body = base.snapshot.network.genesisHash;
    else if (path === 'blocks/tip/height') body = String(base.snapshot.height);
    else if (path === `block-height/${base.snapshot.height}`) body = base.snapshot.blockHash;
    else if (path === `block-height/${output.blockHeight}`) body = row.status.block_hash;
    else if (path.startsWith('address/')) body = JSON.stringify([row]);
    else if (path === `tx/${output.txid}/hex`)
      body = Buffer.from(output.previousTransaction).toString('hex');
    else if (path === 'fee-estimates') body = JSON.stringify({ 2: 1.2, 6: 1.1 });
    else if (path === 'tx') {
      postCount++;
      body = Transaction.fromRaw(Buffer.from(options.body, 'hex')).id;
    } else throw new Error(`Unexpected path ${path}`);
    return new Response(body);
  };
  const api = new BitcoinEsplora('http://127.0.0.1:3000', base.snapshot.network, fetcher);
  return { ...base, row, api, calls, posts: () => postCount };
}

test('Esplora pending transactions validate address amounts, stable inventory and incomplete responses', async () => {
  const base = fixture();
  const script = Buffer.from(
    p2wpkh(base.publicKey, bitcoinNetwork(base.snapshot.network)).script,
  ).toString('hex');
  const row = {
    txid: '11'.repeat(32),
    status: { confirmed: false },
    fee: 1000,
    vin: [
      {
        txid: '22'.repeat(32),
        vout: 0,
        is_coinbase: false,
        prevout: { scriptpubkey: script, value: 100000 },
      },
    ],
    vout: [
      { scriptpubkey: '0014' + '33'.repeat(20), value: 50000 },
      { scriptpubkey: script, value: 49000 },
    ],
  };
  const path = `address/${base.snapshot.address}/txs/mempool`;
  const state = esploraFixture({ [path]: () => Response.json([row]) });
  const activity = await state.api.getPendingTransactions(base.snapshot.address);
  assert.equal(activity.transactions[0].net, -51000n);
  assert.equal(activity.transactions[0].fee, 1000n);
  for (const response of [
    [{ ...row, fee: 0 }],
    [{ ...row, status: { confirmed: true } }],
    [row, row],
    Array.from({ length: 50 }, () => row),
    [{ ...row, vin: [{ ...row.vin[0], prevout: null }] }],
  ]) {
    const invalid = esploraFixture({ [path]: () => Response.json(response) });
    await assert.rejects(invalid.api.getPendingTransactions(base.snapshot.address));
  }
  let reads = 0;
  const changing = esploraFixture({ [path]: () => Response.json(++reads === 1 ? [row] : []) });
  await assert.rejects(changing.api.getPendingTransactions(base.snapshot.address), /changed/);
  let confirmations = 0;
  const confirmed = esploraFixture({
    [path]: () => Response.json([{ ...row, status: { confirmed: ++confirmations > 1 } }]),
  });
  await assert.rejects(confirmed.api.getPendingTransactions(base.snapshot.address), /inventory/);
  const conflicting = esploraFixture({
    [path]: () => Response.json([row, { ...row, txid: '33'.repeat(32) }]),
  });
  await assert.rejects(conflicting.api.getPendingTransactions(base.snapshot.address), /input/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(state.api.getPendingTransactions(base.snapshot.address, controller.signal), {
    name: 'AbortError',
  });
  const empty = esploraFixture({ [path]: () => Response.json([]) });
  assert.deepEqual(
    (await empty.api.getPendingTransactions(base.snapshot.address)).transactions,
    [],
  );
});

test('Esplora balance uses bounded address statistics, including negative pending spends, without raw transactions', async () => {
  const base = fixture();
  const stats = (funded, spent) => ({
    funded_txo_count: 1,
    spent_txo_count: 1,
    tx_count: 2,
    funded_txo_sum: funded,
    spent_txo_sum: spent,
  });
  for (const [funded, spent, pendingFunded, pendingSpent, total] of [
    [0, 0, 0, 0, 0n],
    [100000, 0, 50000, 0, 150000n],
    [100000, 0, 20000, 50000, 70000n],
  ]) {
    const state = esploraFixture({
      [`address/${base.snapshot.address}`]: () =>
        new Response(
          JSON.stringify({
            address: base.snapshot.address,
            chain_stats: stats(funded, spent),
            mempool_stats: stats(pendingFunded, pendingSpent),
          }),
        ),
    });
    const result = await state.api.getBalance(base.snapshot.address);
    assert.equal(result.total, total);
    assert.equal(result.confirmed, BigInt(funded - spent));
    assert.equal(result.pending, BigInt(pendingFunded - pendingSpent));
    assert.equal(state.calls.length, 3);
    assert.equal(state.posts(), 0);
    assert.deepEqual(await state.api.getNetworkIdentity(), base.snapshot.network);
  }
});

test('Esplora balance rejects wrong network before sharing an address and malformed, wrong-address or excessive responses', async () => {
  const base = fixture();
  const wrongNetwork = esploraFixture({ 'block-height/0': () => new Response('00'.repeat(32)) });
  await assert.rejects(wrongNetwork.api.getBalance(base.snapshot.address), /genesis/);
  assert.equal(wrongNetwork.calls.length, 1);
  const stats = {
    funded_txo_count: 0,
    spent_txo_count: 0,
    tx_count: 0,
    funded_txo_sum: 0,
    spent_txo_sum: 0,
  };
  const valid = { address: base.snapshot.address, chain_stats: stats, mempool_stats: stats };
  for (const response of [
    { ...valid, address: 'another address' },
    { ...valid, chain_stats: { ...stats, funded_txo_sum: -1 } },
    { ...valid, chain_stats: { ...stats, funded_txo_sum: 0.5 } },
    { ...valid, chain_stats: { ...stats, funded_txo_sum: Number.MAX_SAFE_INTEGER + 1 } },
    { ...valid, chain_stats: { ...stats, spent_txo_sum: 1 } },
    { ...valid, mempool_stats: { ...stats, spent_txo_sum: 1 } },
    { ...valid, chain_stats: { ...stats, funded_txo_sum: 2100000000000001 } },
    { ...valid, mempool_stats: null },
    { ...valid, padding: 'x'.repeat(4096) },
  ]) {
    const state = esploraFixture({
      [`address/${base.snapshot.address}`]: () => new Response(JSON.stringify(response)),
    });
    await assert.rejects(state.api.getBalance(base.snapshot.address));
  }
  const controller = new AbortController();
  controller.abort();
  const cancelled = esploraFixture();
  await assert.rejects(cancelled.api.getBalance(base.snapshot.address, controller.signal));
  assert.equal(cancelled.calls.length, 0);
});

test('Bitcoin endpoints remain isolated by network, persist only valid URLs, and never fall back to a public node', async () => {
  const stored = {};
  const origins = [];
  const api = {};
  runInNewContext(
    ts.transpileModule(
      readFileSync(new URL('../lib/bitcoin/networkConnection.ts', import.meta.url), 'utf8'),
      {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      },
    ).outputText,
    {
      exports: api,
      URL,
      Error,
      require(name) {
        if (name === 'wxt/browser')
          return {
            browser: {
              storage: {
                local: {
                  get: async () => ({ ...stored }),
                  set: async (value) => Object.assign(stored, value),
                  remove: async (key) => {
                    delete stored[key];
                  },
                },
              },
              permissions: {
                contains: async (options) => {
                  origins.push(...options.origins);
                  return false;
                },
              },
            },
          };
        if (name === 'leakswap-utils/dist/bitcoinSwapHandshake.js')
          return { BITCOIN_GENESIS_HASHES };
        if (name === './esplora.ts') return { BitcoinEsplora };
        throw new Error(`Unexpected import: ${name}`);
      },
    },
  );
  for (const network of ['mainnet', 'signet', 'testnet4', 'regtest']) {
    assert.equal(await api.getBitcoinEndpoint(network), null);
    await api.saveBitcoinEndpoint(network, ` https://node.example/${network}/ `);
    assert.equal(await api.getBitcoinEndpoint(network), `https://node.example/${network}`);
  }
  await api.saveBitcoinEndpoint('signet', null);
  assert.equal(await api.getBitcoinEndpoint('signet'), null);
  assert.equal(await api.getBitcoinEndpoint('testnet4'), 'https://node.example/testnet4');
  await assert.rejects(api.saveBitcoinEndpoint('mainnet', 'http://public.example'), /URL/);
  await assert.rejects(
    api.saveBitcoinEndpoint('mainnet', 'https://user:secret@node.example'),
    /URL/,
  );
  assert.equal(await api.getBitcoinEndpoint('mainnet'), 'https://node.example/mainnet');
  stored[api.bitcoinConnectionKey('regtest')] = 123;
  await assert.rejects(api.getBitcoinEndpoint('regtest'), /stored/);
  assert.throws(() => api.createBitcoinClient('testnet3', 'https://node.example'), /network/);
  assert.equal(await api.hasBitcoinHostPermission('https://node.example/signet'), false);
  assert.deepEqual(origins, ['https://node.example/*']);
  assert.equal(await api.getBitcoinBackend('regtest'), 'esplora');
  await api.saveBitcoinBackend('regtest', 'core');
  assert.equal(await api.getBitcoinBackend('regtest'), 'core');
  assert.equal(await api.getBitcoinBackend('mainnet'), 'esplora');
  assert.equal(await api.getBitcoinEndpoint('mainnet'), 'https://node.example/mainnet');
  await assert.rejects(api.saveBitcoinBackend('signet', 'core'), /Unsupported/);
  await api.saveBitcoinBackend('regtest', null);
  assert.equal(await api.getBitcoinBackend('regtest'), 'esplora');
});

test('Esplora balance rejects a network changing after the address response', async () => {
  const base = fixture();
  let checks = 0;
  const stats = {
    funded_txo_count: 0,
    spent_txo_count: 0,
    tx_count: 0,
    funded_txo_sum: 0,
    spent_txo_sum: 0,
  };
  const state = esploraFixture({
    'block-height/0': () =>
      new Response(++checks === 1 ? base.snapshot.network.genesisHash : '00'.repeat(32)),
    [`address/${base.snapshot.address}`]: () =>
      new Response(
        JSON.stringify({
          address: base.snapshot.address,
          chain_stats: stats,
          mempool_stats: stats,
        }),
      ),
  });
  await assert.rejects(state.api.getBalance(base.snapshot.address), /genesis/);
  assert.equal(checks, 2);
});

test('Esplora snapshot verifies raw outputs, rounds fees upward and broadcasts only explicitly', async () => {
  const { api, snapshot, key, request, calls, posts } = esploraFixture();
  const loaded = await api.getSnapshot(snapshot.address);
  assert.equal(loaded.outputs[0].amount, 100_000n);
  assert.equal(await api.estimateFeeRate(6), 2n);
  const signed = signBitcoinPayment(prepareBitcoinPayment(loaded, request), key);
  assert.equal(posts(), 0);
  assert.equal(await api.broadcast(signed.transaction), signed.txid);
  assert.equal(posts(), 1);
  assert.equal(calls.filter((call) => call.url.endsWith('/hex')).length, 1);
});

test('Bitcoin birth checkpoint binds genesis and block hash with a reorg look-back without exposing addresses', async () => {
  const state = esploraFixture({ 'block-height/194': () => new Response('03'.repeat(32)) });
  const checkpoint = await state.api.getCheckpoint(undefined, 6);
  assert.equal(checkpoint.height, 194);
  assert.equal(checkpoint.blockHash, '03'.repeat(32));
  assert.ok(state.calls.every((call) => !call.url.includes('/address/')));
  const wrong = esploraFixture({ 'block-height/0': () => new Response('00'.repeat(32)) });
  await assert.rejects(wrong.api.getCheckpoint(), /genesis/);
  let checks = 0;
  const fork = esploraFixture({
    'block-height/194': () => new Response(++checks === 1 ? '03'.repeat(32) : '04'.repeat(32)),
  });
  await assert.rejects(fork.api.getCheckpoint(undefined, 6), /changed/);
});

test('Esplora rejects wrong genesis, unsafe endpoints and malformed or excessive responses', async () => {
  const { snapshot } = fixture();
  for (const endpoint of [
    'http://public.example',
    'https://user:password@example.com',
    'https://example.com?node=1',
  ])
    assert.throws(() => new BitcoinEsplora(endpoint, snapshot.network), /URL/);
  const wrong = esploraFixture({ 'block-height/0': () => new Response('00'.repeat(32)) });
  await assert.rejects(wrong.api.getSnapshot(snapshot.address), /genesis/);
  const oversized = esploraFixture({ 'block-height/0': () => new Response('0'.repeat(129)) });
  await assert.rejects(oversized.api.getSnapshot(snapshot.address), /limit/);
  const malformed = esploraFixture({ 'fee-estimates': () => new Response('{"2":-1}') });
  await assert.rejects(malformed.api.estimateFeeRate(2), /fee estimates/);
});

test('Esplora rejects raw-transaction substitutions, changed UTXO sets and cancellation', async () => {
  const base = fixture();
  const path = `tx/${base.snapshot.outputs[0].txid}/hex`;
  const forged = esploraFixture({ [path]: () => new Response('00') });
  await assert.rejects(forged.api.getSnapshot(base.snapshot.address));
  let reads = 0;
  const changing = esploraFixture({
    [`address/${base.snapshot.address}/utxo`]: () => {
      reads++;
      return new Response(JSON.stringify(reads === 1 ? [changing.row] : []));
    },
  });
  await assert.rejects(changing.api.getSnapshot(base.snapshot.address), /changed/);
  const aborted = new AbortController();
  aborted.abort();
  const cancelled = esploraFixture();
  await assert.rejects(cancelled.api.getSnapshot(base.snapshot.address, aborted.signal));
  assert.equal(cancelled.calls.length, 0);
});

test('uncertain Bitcoin broadcast never retries automatically and retains the cause', async () => {
  let posts = 0;
  const failed = esploraFixture({
    tx: () => {
      posts++;
      throw new Error('connection lost');
    },
  });
  const signed = signBitcoinPayment(
    prepareBitcoinPayment(failed.snapshot, failed.request),
    failed.key,
  );
  await assert.rejects(failed.api.broadcast(signed.transaction), (error) => {
    assert.match(error.message, /uncertain/);
    assert.equal(error.cause.message, 'connection lost');
    return true;
  });
  assert.equal(posts, 1);
});

test('signing rejects altered PSBT outputs, sighash flags and completed inputs', () => {
  const { key, snapshot, request } = fixture();
  const review = prepareBitcoinPayment(snapshot, request);
  const original = Transaction.fromPSBT(review.psbt);
  const witnessOnly = new Transaction();
  const input = original.getInput(0);
  delete input.nonWitnessUtxo;
  witnessOnly.addInput(input);
  for (let index = 0; index < original.outputsLength; index++)
    witnessOnly.addOutput(original.getOutput(index));
  assert.throws(() => signBitcoinPayment({ ...review, psbt: witnessOnly.toPSBT() }, key), /input/);
  for (const modify of [
    (tx) => tx.updateOutput(0, { amount: request.amount + 1n }),
    (tx) => tx.updateInput(0, { sighashType: SigHash.NONE }),
    (tx) => tx.updateInput(0, { sequence: 0xfffffffd }),
    (tx) => tx.updateInput(0, { finalScriptWitness: [new Uint8Array([1])] }),
  ]) {
    const tx = Transaction.fromPSBT(review.psbt);
    modify(tx);
    assert.throws(() => signBitcoinPayment({ ...review, psbt: tx.toPSBT() }, key));
  }
});

test('Bitcoin payment policies reject dust, malformed fees, uncompressed keys and future heights', () => {
  const { key, snapshot, request } = fixture();
  for (const changed of [
    { ...request, amount: 1n },
    { ...request, feeRate: 0n },
    { ...request, feeRate: 10_001n },
    { ...request, minConfirmations: 0 },
    { ...request, publicKey: secp256k1.getPublicKey(key, false) },
  ])
    assert.throws(() => prepareBitcoinPayment(snapshot, changed));
  assert.throws(() =>
    prepareBitcoinPayment(
      { ...snapshot, outputs: [{ ...snapshot.outputs[0], blockHeight: snapshot.height + 1 }] },
      request,
    ),
  );
  const review = prepareBitcoinPayment(snapshot, request);
  assert.throws(() => signBitcoinPayment({ ...review, feeRate: undefined }, key));
});

test('Esplora confirmation-fork mismatch and unexpected broadcast IDs fail closed', async () => {
  const base = fixture();
  const forked = esploraFixture({
    [`block-height/${base.snapshot.outputs[0].blockHeight}`]: () => new Response('04'.repeat(32)),
  });
  await assert.rejects(forked.api.getSnapshot(base.snapshot.address), /fork/);
  let posts = 0;
  const substituted = esploraFixture({
    tx: () => {
      posts++;
      return new Response('05'.repeat(32));
    },
  });
  const signed = signBitcoinPayment(
    prepareBitcoinPayment(substituted.snapshot, substituted.request),
    substituted.key,
  );
  await assert.rejects(substituted.api.broadcast(signed.transaction), /uncertain/);
  assert.equal(posts, 1);
});
