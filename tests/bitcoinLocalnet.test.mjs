import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createRegtestBridge, regtest, regtestAddress } from './bitcoinLocalnetBridge.mjs';
import { BitcoinEsplora } from '../lib/bitcoin/esplora.ts';
import { deriveBitcoinWalletAddress } from '../lib/bitcoin/wallet/keyMaterial.ts';
import { createChainManager } from '../../leakswap-all/leakswap-private/docker/local-chains.mjs';
import { p2wpkh } from '@scure/btc-signer';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bitcoinNetwork } from '../lib/bitcoin/network.ts';
import { prepareBitcoinPayment, signBitcoinPayment } from '../lib/bitcoin/transactions.ts';
import { validateLocalAction } from './bitcoinLocalnet.mjs';

test(
  'local session smoke completes and its CLI exits normally',
  { skip: process.env.BITCOIN_LOCALNET_SMOKE !== '1' },
  () => {
    const open = process.env.BITCOIN_LOCALNET_OPEN === '1';
    const result = spawnSync(
      process.execPath,
      [
        '--experimental-transform-types',
        '--no-warnings',
        fileURLToPath(new URL('./bitcoinLocalnet.mjs', import.meta.url)),
        'start',
        '--smoke',
        ...(open ? ['--open'] : []),
      ],
      { encoding: 'utf8', timeout: 210_000, maxBuffer: 32 * 1024 * 1024 },
    );
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    assert.ifError(result.error);
    assert.equal(result.status, 0, output);
    assert.match(result.stdout, /PASS local session smoke:/);
    assert.match(result.stdout, /Stopped local BTC session\./);
    if (open) {
      assert.match(result.stdout, /ali testing profile opened; extension ID/);
      assert.match(result.stdout, /xin testing profile opened; extension ID/);
    }
  },
);

test('manual regtest bridge binds real Core identity and returns actual balance and checkpoint', async () => {
  const address = deriveBitcoinWalletAddress('abandon '.repeat(11) + 'about', {
    network: 'regtest',
    account: 0,
  }).address;
  const hash = '12'.repeat(32);
  const calls = [];
  const server = createRegtestBridge((method, ...params) => {
    calls.push([method, ...params]);
    if (method === 'getblockchaininfo') return JSON.stringify({ chain: 'regtest' });
    if (method === 'getblockhash') return params[0] === 0 ? regtest.genesisHash : hash;
    if (method === 'getblockcount') return '101';
    if (method === 'scantxoutset')
      return JSON.stringify({
        success: true,
        unspents: [{ txid: '34'.repeat(32), vout: 0, amount: 1.25, height: 1 }],
      });
    if (method === 'getrawtransaction') return '00';
    if (method === 'getrawmempool') return '[]';
    throw new Error(`Unexpected Core call: ${method}`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const client = new BitcoinEsplora(`http://127.0.0.1:${server.address().port}`, regtest);
    assert.deepEqual(await client.getNetworkIdentity(), regtest);
    assert.equal((await client.getBalance(address)).total, 125_000_000n);
    assert.deepEqual(await client.getCheckpoint(), { height: 101, blockHash: hash });
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/address/${address}/utxo`,
    );
    assert.equal((await response.json())[0].value, 125_000_000);
    assert.ok(
      !calls.some(([method]) => method === 'generatetoaddress' || method === 'sendrawtransaction'),
    );
    assert.throws(() => regtestAddress('bc1invalid'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('manual bridge rejects a different Core chain before serving', () => {
  assert.throws(() => createRegtestBridge(() => 'wrong genesis'));
});

test('local session control rejects arbitrary RPC, invalid counts and unexpected arguments', () => {
  for (const [command, args] of [
    ['sendrawtransaction', ['00']],
    ['mine-btc', ['0']],
    ['mine-algo', ['2001']],
    ['mine-btc', ['1.5']],
    ['fund-algo', ['address', '-1']],
    ['fund-btc', ['bc1invalid']],
    ['stop', ['unexpected']],
  ])
    assert.throws(() => validateLocalAction(command, args));
  for (const [command, args] of [
    ['status', []],
    ['stop', []],
    ['mine-btc', ['6']],
    ['mine-algo', ['1200']],
    ['fund-algo', ['address', '100000000']],
  ])
    assert.doesNotThrow(() => validateLocalAction(command, args));
});

test(
  'local Esplora translator tracks actual Core funding, wallet-signed spend and confirmation',
  { skip: process.env.BITCOIN_LOCALNET_REGTEST !== '1', timeout: 180_000 },
  async () => {
    const key = new Uint8Array(32).fill(3);
    const destinationKey = new Uint8Array(32).fill(5);
    try {
      await createChainManager().withDisposable('bitcoin', async ({ compose }) => {
        const rpc = (method, ...params) =>
          compose([
            'exec',
            '-T',
            'bitcoin',
            'bitcoin-cli',
            '-regtest',
            '-datadir=/home/bitcoin/.bitcoin',
            method,
            ...params.map((value) => (typeof value === 'string' ? value : JSON.stringify(value))),
          ]);
        const publicKey = secp256k1.getPublicKey(key, true);
        const sender = p2wpkh(publicKey, bitcoinNetwork(regtest)).address;
        const recipient = p2wpkh(
          secp256k1.getPublicKey(destinationKey, true),
          bitcoinNetwork(regtest),
        ).address;
        rpc('generatetoaddress', 1, sender);
        rpc('generatetoaddress', 100, recipient);
        const server = createRegtestBridge(rpc);
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        try {
          const client = new BitcoinEsplora(`http://127.0.0.1:${server.address().port}`, regtest);
          assert.equal((await client.getBalance(sender)).total, 5_000_000_000n);
          const snapshot = await client.getSnapshot(sender);
          const signed = signBitcoinPayment(
            prepareBitcoinPayment(snapshot, {
              publicKey,
              recipient,
              amount: 50_000n,
              feeRate: 2n,
              maxFee: 1000n,
              minConfirmations: 6,
            }),
            key,
          );
          assert.equal(await client.broadcast(signed.transaction), signed.txid);
          const pending = await client.getBalance(sender);
          assert.equal(pending.pending, -50_000n - signed.fee);
          assert.equal(pending.total, 5_000_000_000n - 50_000n - signed.fee);
          assert.ok(
            !(await client.getSnapshot(sender)).outputs.some(
              (output) => output.txid === snapshot.outputs[0].txid,
            ),
          );
          rpc('generatetoaddress', 1, recipient);
          const confirmed = await client.getBalance(sender);
          assert.equal(confirmed.pending, 0n);
          assert.equal(confirmed.confirmed, pending.total);
          assert.equal((await client.getSnapshot(sender)).outputs[0].txid, signed.txid);
          console.log(
            'Verified local Esplora-to-Core path: actual 50 BTC coinbase, wallet-signed payment, pending debit, spent-input removal and confirmed change; no public node or node-held keys.',
          );
        } finally {
          await new Promise((resolve) => server.close(resolve));
        }
      });
    } finally {
      key.fill(0);
      destinationKey.fill(0);
    }
  },
);
