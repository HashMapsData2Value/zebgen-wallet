import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Address, OutScript, Transaction } from '@scure/btc-signer';
import { bitcoinNetwork } from '../lib/bitcoin/network.ts';

export const regtest = Object.freeze({
  network: 'regtest',
  genesisHash: '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206',
  signetChallenge: '',
});

export function regtestAddress(address) {
  const decoded = Address(bitcoinNetwork(regtest)).decode(address);
  assert.equal(decoded.type, 'wpkh', 'Use a regtest P2WPKH wallet address');
  return Buffer.from(OutScript.encode(decoded)).toString('hex');
}

export async function readBody(request, limit = 800_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    assert.ok(size <= limit, 'Request exceeds local session limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createRegtestBridge(rpc) {
  assert.equal(rpc('getblockhash', 0), regtest.genesisHash);
  assert.equal(JSON.parse(rpc('getblockchaininfo')).chain, 'regtest');
  const raw = new Map();
  const stats = (entries) => ({
    funded_txo_count: entries.length,
    spent_txo_count: 0,
    tx_count: new Set(entries.map((entry) => entry.txid)).size,
    funded_txo_sum: entries.reduce((sum, entry) => sum + entry.value, 0),
    spent_txo_sum: 0,
  });
  async function inventory(address) {
    const script = regtestAddress(address);
    const scan = JSON.parse(rpc('scantxoutset', 'start', [`addr(${address})`]));
    assert.equal(scan.success, true);
    assert.ok(scan.unspents.length <= 500, 'Too many local UTXOs');
    const confirmed = scan.unspents.map((output) => {
      const blockHash = rpc('getblockhash', output.height);
      raw.set(output.txid, rpc('getrawtransaction', output.txid, false, blockHash));
      return {
        txid: output.txid,
        vout: output.vout,
        value: Math.round(output.amount * 100_000_000),
        status: { confirmed: true, block_height: output.height, block_hash: blockHash },
      };
    });
    const ids = JSON.parse(rpc('getrawmempool'));
    assert.ok(ids.length <= 500, 'Too many local mempool transactions');
    const spent = new Set();
    const pending = [];
    for (const id of ids) {
      const hex = rpc('getrawtransaction', id, false);
      raw.set(id, hex);
      const transaction = Transaction.fromRaw(Buffer.from(hex, 'hex'));
      for (let index = 0; index < transaction.inputsLength; index++) {
        const input = transaction.getInput(index);
        spent.add(`${Buffer.from(input.txid).toString('hex')}:${input.index}`);
      }
      for (let index = 0; index < transaction.outputsLength; index++) {
        const output = transaction.getOutput(index);
        if (Buffer.from(output.script).toString('hex') === script)
          pending.push({
            txid: id,
            vout: index,
            value: Number(output.amount),
            status: { confirmed: false },
          });
      }
    }
    const isSpent = (entry) => spent.has(`${entry.txid}:${entry.vout}`);
    const mempool = stats(pending);
    const consumed = [...confirmed, ...pending].filter(isSpent);
    mempool.spent_txo_count = consumed.length;
    mempool.spent_txo_sum = consumed.reduce((sum, entry) => sum + entry.value, 0);
    return {
      rows: [...confirmed, ...pending].filter((entry) => !isSpent(entry)),
      balance: { address, chain_stats: stats(confirmed), mempool_stats: mempool },
    };
  }
  const server = createServer(async (request, response) => {
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    response.setHeader('Access-Control-Allow-Private-Network', 'true');
    response.setHeader('Cache-Control', 'no-store');
    try {
      if (request.method === 'OPTIONS') {
        response.writeHead(204).end();
        return;
      }
      const path = new URL(request.url, 'http://127.0.0.1').pathname;
      let result;
      if (request.method === 'GET') {
        if (path === '/blocks/tip/height') result = rpc('getblockcount');
        else if (/^\/block-height\/(0|[1-9][0-9]{0,8})$/.test(path))
          result = rpc('getblockhash', Number(path.split('/').at(-1)));
        else if (/^\/address\/[^/]+(?:\/utxo)?$/.test(path)) {
          const data = await inventory(decodeURIComponent(path.split('/')[2]));
          result = path.endsWith('/utxo') ? data.rows : data.balance;
        } else if (/^\/tx\/[0-9a-f]{64}\/hex$/.test(path)) {
          const id = path.split('/')[2];
          result = raw.get(id) ?? rpc('getrawtransaction', id, false);
        } else throw new Error('Unsupported local Bitcoin endpoint');
      } else if (request.method === 'POST' && path === '/tx') {
        const hex = await readBody(request);
        assert.match(hex, /^(?:[0-9a-f]{2})+$/);
        const transaction = Transaction.fromRaw(Buffer.from(hex, 'hex'));
        result = rpc('sendrawtransaction', hex);
        assert.equal(result, transaction.id);
        raw.set(transaction.id, hex);
      } else throw new Error('Unsupported local Bitcoin method');
      if (typeof result === 'object') {
        response.setHeader('Content-Type', 'application/json');
        result = JSON.stringify(result);
      }
      response.end(String(result));
      if (raw.size > 5000) raw.clear();
    } catch (error) {
      console.error('Local Bitcoin bridge request failed', error);
      response.writeHead(400, { 'Content-Type': 'text/plain' }).end(error.message);
    }
  });
  server.requestTimeout = 30_000;
  return server;
}
