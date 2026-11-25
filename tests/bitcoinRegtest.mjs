import assert from 'node:assert/strict';
import { test } from 'node:test';
import { p2wpkh } from '@scure/btc-signer';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { BITCOIN_GENESIS_HASHES } from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import { bitcoinNetwork } from '../lib/bitcoin/network.ts';
import {
  bitcoinBalance,
  prepareBitcoinPayment,
  signBitcoinPayment,
} from '../lib/bitcoin/transactions.ts';
import { createChainManager } from '../../leakswap-all/leakswap-private/docker/local-chains.mjs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HDKey } from '@scure/bip32';
import { mnemonicToSeedSync } from '@scure/bip39';
import { BitcoinCore } from '../lib/bitcoin/core/client.ts';
import { createCookieCoreRpc } from '../lib/bitcoin/core/rpc.mjs';
import { deriveBitcoinPublicDescriptors } from '../lib/bitcoin/wallet/keyMaterial.ts';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

test(
  'Zebgen signs funded P2WPKH transactions accepted by a disposable, wallet-disabled Bitcoin Core',
  { timeout: 180_000 },
  async () => {
    const key = new Uint8Array(32);
    key[31] = 3;
    const destinationKey = new Uint8Array(32);
    destinationKey[31] = 5;
    try {
      await createChainManager().withDisposable('bitcoin', async ({ compose, identity }) => {
        assert.equal(identity.genesis, BITCOIN_GENESIS_HASHES.regtest);
        const binding = compose(['port', 'bitcoin', '18443']);
        assert.match(binding, /^127\.0\.0\.1:[0-9]+$/);
        const response = await fetch(`http://${binding}/`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 'readiness',
            method: 'getblockchaininfo',
            params: [],
          }),
          signal: AbortSignal.timeout(5_000),
          redirect: 'error',
        });
        assert.equal(response.status, 401);
        await response.body?.cancel();
        const rpc = (method, ...parameters) =>
          compose([
            'exec',
            '-T',
            'bitcoin',
            'bitcoin-cli',
            '-regtest',
            '-datadir=/home/bitcoin/.bitcoin',
            method,
            ...parameters.map((value) =>
              typeof value === 'string' ? value : JSON.stringify(value),
            ),
          ]);
        const network = { network: 'regtest', genesisHash: identity.genesis, signetChallenge: '' };
        const publicKey = secp256k1.getPublicKey(key, true);
        const sender = p2wpkh(publicKey, bitcoinNetwork(network)).address;
        const recipient = p2wpkh(
          secp256k1.getPublicKey(destinationKey, true),
          bitcoinNetwork(network),
        ).address;
        assert.throws(() => rpc('listwallets'), /disabled|not found|Method not found/i);
        const firstBlock = JSON.parse(rpc('generatetoaddress', 1, sender))[0];
        const block = JSON.parse(rpc('getblock', firstBlock, 2));
        const coinbase = block.tx[0];
        const raw = rpc('getrawtransaction', coinbase.txid, false, firstBlock);
        const amount = 5_000_000_000n;
        assert.equal(coinbase.vout[0].value, 50);
        const snapshot = {
          network,
          address: sender,
          height: 1,
          blockHash: firstBlock,
          outputs: [
            {
              txid: coinbase.txid,
              index: 0,
              amount,
              blockHeight: 1,
              previousTransaction: Uint8Array.from(Buffer.from(raw, 'hex')),
            },
          ],
        };
        const request = {
          publicKey,
          recipient,
          amount: 50_000n,
          feeRate: 2n,
          maxFee: 1_000n,
          minConfirmations: 6,
        };
        assert.equal(bitcoinBalance(snapshot, publicKey, 6).spendable, 0n);
        assert.throws(() => prepareBitcoinPayment(snapshot, request), /Insufficient/);
        const premature = signBitcoinPayment(
          prepareBitcoinPayment({ ...snapshot, height: 100 }, request),
          key,
        );
        const prematureResult = JSON.parse(
          rpc('testmempoolaccept', [Buffer.from(premature.transaction).toString('hex')]),
        )[0];
        assert.equal(prematureResult.allowed, false);
        assert.match(prematureResult['reject-reason'], /premature-spend-of-coinbase/);
        rpc('generatetoaddress', 100, sender);
        snapshot.height = Number(rpc('getblockcount'));
        snapshot.blockHash = rpc('getbestblockhash');
        assert.equal(snapshot.height, 101);
        assert.equal(bitcoinBalance(snapshot, publicKey, 6).spendable, amount);
        assert.throws(
          () =>
            bitcoinBalance(
              { ...snapshot, network: { ...network, genesisHash: '00'.repeat(32) } },
              publicKey,
              6,
            ),
          /network|genesis/,
        );
        const review = prepareBitcoinPayment(snapshot, request);
        const signed = signBitcoinPayment(review, key);
        const transaction = Buffer.from(signed.transaction).toString('hex');
        const corrupted = signed.transaction.slice();
        corrupted[corrupted.length - 5] ^= 1;
        const invalid = JSON.parse(
          rpc('testmempoolaccept', [Buffer.from(corrupted).toString('hex')]),
        )[0];
        assert.equal(invalid.allowed, false);
        const accepted = JSON.parse(rpc('testmempoolaccept', [transaction]))[0];
        assert.equal(accepted.allowed, true);
        assert.equal(accepted.txid, signed.txid);
        assert.equal(BigInt(Math.round(accepted.fees.base * 100_000_000)), signed.fee);
        assert.equal(accepted.vsize, signed.vsize);
        assert.equal(rpc('sendrawtransaction', transaction), signed.txid);
        const alternative = signBitcoinPayment(
          prepareBitcoinPayment(snapshot, { ...request, amount: 60_000n }),
          key,
        );
        const conflict = JSON.parse(
          rpc('testmempoolaccept', [Buffer.from(alternative.transaction).toString('hex')]),
        )[0];
        assert.equal(conflict.allowed, false);
        const confirmation = JSON.parse(rpc('generatetoaddress', 1, recipient))[0];
        const confirmed = JSON.parse(rpc('getrawtransaction', signed.txid, true, confirmation));
        assert.equal(confirmed.confirmations, 1);
        assert.equal(confirmed.vout[0].scriptPubKey.address, recipient);
        assert.equal(BigInt(Math.round(confirmed.vout[0].value * 100_000_000)), request.amount);
        assert.equal(confirmed.vout[1].scriptPubKey.address, sender);
        assert.equal(BigInt(Math.round(confirmed.vout[1].value * 100_000_000)), review.change);
        assert.equal(review.change + request.amount + signed.fee, amount);
        assert.equal(rpc('gettxout', coinbase.txid, 0), '');
        const spent = JSON.parse(
          rpc('testmempoolaccept', [Buffer.from(alternative.transaction).toString('hex')]),
        )[0];
        assert.equal(spent.allowed, false);
        assert.equal(spent['reject-reason'], 'missing-inputs');
        console.log(
          `Core verified ${request.amount} sat payment, ${signed.fee} sat fee, ${review.change} sat change and one confirmation; no node wallet or private keys.`,
        );
      });
    } finally {
      key.fill(0);
      destinationKey.fill(0);
    }
  },
);

test(
  'Core watch-only recovery discovers receiving and change history without holding signing keys',
  { timeout: 180_000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'zebgen-core-regtest-'));
    const mnemonic =
      'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
    const seed = mnemonicToSeedSync(mnemonic);
    const master = HDKey.fromMasterSeed(seed);
    const receiving = master.derive("m/84'/1'/0'/0/7");
    const change = master.derive("m/84'/1'/0'/1/5");
    const distantReceiving = master.derive("m/84'/1'/0'/0/2007");
    const distantChange = master.derive("m/84'/1'/0'/1/2005");
    const miner = master.derive("m/84'/1'/1'/0/0");
    seed.fill(0);
    master.wipePrivateData();
    try {
      await createChainManager().withDisposable(
        'bitcoin',
        async ({ compose, identity }) => {
          assert.equal(identity.walletEnabled, true);
          const network = {
            network: 'regtest',
            genesisHash: identity.genesis,
            signetChallenge: '',
          };
          const address = (node) => p2wpkh(node.publicKey, bitcoinNetwork(network)).address;
          const sender = address(receiving);
          const changeAddress = address(change);
          const recipient = address(miner);
          const cli = (method, ...params) =>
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
          cli('setmocktime', Math.floor(Date.now() / 1000) - 3 * 3600);
          cli('generatetoaddress', 1, sender);
          cli('generatetoaddress', 1, changeAddress);
          cli('generatetoaddress', 1, address(distantReceiving));
          cli('generatetoaddress', 1, address(distantChange));
          cli('setmocktime', 0);
          cli('generatetoaddress', 100, recipient);
          const cookieFile = join(directory, '.cookie');
          await writeFile(
            cookieFile,
            compose(['exec', '-T', 'bitcoin', 'cat', '/home/bitcoin/.bitcoin/regtest/.cookie']),
            { mode: 0o600 },
          );
          const endpoint = `http://${compose(['port', 'bitcoin', '18443'])}/`;
          const cookieRpc = createCookieCoreRpc({ endpoint, cookieFile });
          const origin = `chrome-extension://${'a'.repeat(32)}/`;
          const calls = [];
          const scanStarts = [];
          const rpc = async (method, params, signal) => {
            calls.push(method);
            if (method === 'rescanblockchain') scanStarts.push(params[0]);
            const message = { version: 1, id: randomUUID(), network: 'regtest', method, params };
            const body = Buffer.from(JSON.stringify(message));
            const header = Buffer.alloc(4);
            header.writeUInt32LE(body.length);
            return new Promise((resolve, reject) => {
              const child = spawn(
                process.execPath,
                [
                  fileURLToPath(new URL('../lib/bitcoin/core/nativeHost.mjs', import.meta.url)),
                  origin,
                ],
                {
                  signal,
                  env: {
                    ...process.env,
                    ZEBGEN_BITCOIN_EXTENSION_ORIGIN: origin,
                    ZEBGEN_BITCOIN_NETWORK: 'regtest',
                    ZEBGEN_BITCOIN_RPC_URL: endpoint,
                    ZEBGEN_BITCOIN_COOKIE_FILE: cookieFile,
                  },
                  stdio: ['pipe', 'pipe', 'pipe'],
                },
              );
              const output = [];
              const errors = [];
              let size = 0;
              child.on('error', reject);
              child.stdout.on('data', (chunk) => {
                size += chunk.length;
                if (size > 1_000_000) {
                  child.kill();
                  reject(new Error('Oversized native response.'));
                } else output.push(chunk);
              });
              child.stderr.on('data', (chunk) => errors.push(chunk));
              child.on('close', (code) => {
                try {
                  assert.equal(code, 0, Buffer.concat(errors).toString());
                  const bytes = Buffer.concat(output);
                  assert.equal(bytes.readUInt32LE(0), bytes.length - 4);
                  const response = JSON.parse(bytes.subarray(4));
                  assert.equal(response.id, message.id);
                  assert.equal(response.ok, true, Buffer.concat(errors).toString());
                  resolve(response.result);
                } catch (error) {
                  reject(error);
                }
              });
              child.stdin.on('error', reject);
              child.stdin.end(Buffer.concat([header, body]));
            });
          };
          const core = new BitcoinCore(network, rpc);
          const birthCheckpoint = await core.getCheckpoint(undefined, 6);
          assert.equal(birthCheckpoint.height, 98);
          assert.equal(birthCheckpoint.blockHash, cli('getblockhash', 98));
          const wrong = new BitcoinCore(
            {
              network: 'mainnet',
              genesisHash: BITCOIN_GENESIS_HASHES.mainnet,
              signetChallenge: '',
            },
            rpc,
          );
          await assert.rejects(wrong.getNetworkIdentity(), /genesis/);
          await core.createWatchWallet();
          const descriptors = deriveBitcoinPublicDescriptors(mnemonic, {
            network: 'regtest',
            account: 0,
          });
          assert.match(descriptors.receiving, /^wpkh\(tpub/);
          const limited = await core.importPublicDescriptors(descriptors, undefined, {
            startHeight: 100,
          });
          assert.equal(limited.fromHeight, 100);
          assert.equal(limited.start.height, 100);
          assert.deepEqual(scanStarts, [100]);
          assert.equal(
            (await core.getBalance(sender)).total,
            0n,
            'A late scan can miss older funded outputs.',
          );
          const limitedReopen = new BitcoinCore(network, rpc);
          calls.length = 0;
          await limitedReopen.restorePublicDescriptors(limited, descriptors);
          assert.ok(!calls.includes('rescanblockchain') && !calls.includes('importdescriptors'));
          const receipt = await core.importPublicDescriptors(descriptors);
          const accountCoins = await rpc('listunspent', [
            0,
            9999999,
            [],
            true,
            { include_immature_coinbase: true, maximumCount: 501 },
          ]);
          assert.ok(accountCoins.some((coin) => coin.address === sender));
          assert.ok(accountCoins.some((coin) => coin.address === changeAddress));
          assert.ok(
            accountCoins.every(
              (coin) => Array.isArray(coin.parent_descs) && coin.parent_descs.length > 0,
            ),
          );
          const accountBalance = await core.getAccountBalance();
          assert.equal(accountBalance.confirmed, 10_000_000_000n);
          assert.equal(accountBalance.pending, 0n);
          assert.equal(accountBalance.immature, 0n);
          assert.equal(accountBalance.total, 10_000_000_000n);
          const received = (
            await rpc('listsinceblock', [network.genesisHash, 1, true, false, true])
          ).transactions;
          for (const [branch, node] of [
            [0, receiving],
            [1, change],
          ]) {
            assert.ok(
              received.some((entry) => entry.address === address(node)),
              'Public Core history must include both receiving and change.',
            );
            const info = await rpc('getaddressinfo', [address(node)]);
            assert.equal(info.hdkeypath, `m/${branch}/${branch === 0 ? 7 : 5}`);
          }
          const descriptorInventory = await cookieRpc('listdescriptors', [false]);
          for (const descriptor of descriptorInventory.descriptors)
            assert.equal(descriptor.timestamp, 1, JSON.stringify(descriptor));
          const reopened = new BitcoinCore(network, rpc);
          calls.length = 0;
          await reopened.restorePublicDescriptors(receipt, descriptors);
          assert.ok(
            !calls.includes('importdescriptors'),
            'Reopening must not repeat historical recovery.',
          );
          assert.equal((await reopened.getBalance(sender)).confirmed, 5_000_000_000n);
          const wallet = await cookieRpc('getwalletinfo', []);
          assert.equal(wallet.private_keys_enabled, false);
          assert.equal(wallet.descriptors, true);
          assert.equal(wallet.scanning, false);
          const snapshot = await core.getSnapshot(sender);
          assert.equal(snapshot.outputs.length, 1);
          assert.equal(snapshot.outputs[0].amount, 5_000_000_000n);
          assert.equal(snapshot.outputs[0].blockHeight, 1);
          const repeated = await core.importPublicDescriptors(descriptors, undefined, {
            startHeight: 100,
          });
          assert.equal(repeated.fromHeight, 100);
          assert.equal(
            (await core.getBalance(sender)).confirmed,
            5_000_000_000n,
            'Core may retain funds discovered by an earlier full scan.',
          );
          const recoveredChange = await core.getSnapshot(changeAddress);
          assert.equal(recoveredChange.outputs.length, 1);
          assert.equal(recoveredChange.outputs[0].blockHeight, 2);
          calls.length = 0;
          const balance = await core.getBalance(sender);
          assert.equal(balance.confirmed, 5_000_000_000n);
          assert.equal(balance.pending, 0n);
          assert.ok(
            !calls.includes('gettransaction'),
            'Confirmed balance polling must not download raw transactions.',
          );
          assert.ok(
            !calls.includes('importdescriptors'),
            'Balance polling must not start historical scans.',
          );
          const review = prepareBitcoinPayment(snapshot, {
            publicKey: receiving.publicKey,
            recipient,
            amount: 50_000n,
            feeRate: 2n,
            maxFee: 1_000n,
            minConfirmations: 6,
          });
          const signed = signBitcoinPayment(review, receiving.privateKey);
          assert.equal(await core.broadcast(signed.transaction), signed.txid);
          const pending = await core.getBalance(sender);
          assert.equal(pending.confirmed, 5_000_000_000n);
          assert.equal(pending.pending, -50_000n - signed.fee);
          assert.equal(pending.total, review.change);
          const pendingAccount = await core.getAccountBalance();
          assert.equal(pendingAccount.confirmed, 10_000_000_000n);
          assert.equal(pendingAccount.pending, -50_000n - signed.fee);
          cli('generatetoaddress', 1, recipient);
          const confirmed = await core.getBalance(sender);
          assert.equal(confirmed.confirmed, review.change);
          assert.equal(confirmed.pending, 0n);
          const minerBlockHash = cli('getblockhash', 5);
          const minerCoinbase = JSON.parse(cli('getblock', minerBlockHash, 2)).tx[0];
          const minerSnapshot = {
            network,
            address: recipient,
            height: Number(cli('getblockcount')),
            blockHash: cli('getbestblockhash'),
            outputs: [
              {
                txid: minerCoinbase.txid,
                index: 0,
                amount: 5_000_000_000n,
                blockHeight: 5,
                previousTransaction: Uint8Array.from(
                  Buffer.from(
                    cli('getrawtransaction', minerCoinbase.txid, false, minerBlockHash),
                    'hex',
                  ),
                ),
              },
            ],
          };
          const incoming = signBitcoinPayment(
            prepareBitcoinPayment(minerSnapshot, {
              publicKey: miner.publicKey,
              recipient: sender,
              amount: 70_000n,
              feeRate: 2n,
              maxFee: 1_000n,
              minConfirmations: 6,
            }),
            miner.privateKey,
          );
          await core.broadcast(incoming.transaction);
          const incomingBalance = await core.getBalance(sender);
          assert.equal(incomingBalance.confirmed, review.change);
          assert.equal(incomingBalance.pending, 70_000n);
          const incomingAccount = await core.getAccountBalance();
          assert.equal(incomingAccount.confirmed, review.change + 5_000_000_000n);
          assert.equal(incomingAccount.pending, 70_000n);
          const incomingBlock = JSON.parse(cli('generatetoaddress', 1, recipient))[0];
          assert.equal((await core.getBalance(sender)).confirmed, review.change + 70_000n);
          cli('invalidateblock', incomingBlock);
          const rolledBack = await core.getBalance(sender);
          assert.equal(rolledBack.confirmed, review.change);
          assert.equal(rolledBack.pending, 70_000n);
          await assert.rejects(core.getSnapshot(address(distantReceiving)), /not tracked/);
          const localGap = await core.discoverPublicDescriptors(descriptors, undefined, {
            rangeEnd: 19,
            gapLimit: 20,
            maxRangeEnd: 2999,
          });
          assert.equal(localGap.discovery.status, 'gap-found');
          assert.equal(localGap.rangeEnd, 119);
          await assert.rejects(
            core.getSnapshot(address(distantReceiving)),
            /not tracked/,
            'A standard gap rule cannot guarantee discovery beyond a large unused gap.',
          );
          const expanded = await core.importPublicDescriptors(descriptors, undefined, {
            rangeEnd: 2999,
          });
          assert.equal(expanded.fromHeight, 0);
          assert.equal(expanded.rangeEnd, 2999);
          assert.equal(
            (await core.getSnapshot(address(distantReceiving))).outputs[0].blockHeight,
            3,
          );
          assert.equal((await core.getSnapshot(address(distantChange))).outputs[0].blockHeight, 4);
          const discovered = await core.discoverPublicDescriptors(descriptors, undefined, {
            rangeEnd: 19,
            gapLimit: 20,
            maxRangeEnd: 2999,
          });
          assert.equal(discovered.rangeEnd, 2027);
          assert.deepEqual(discovered.discovery, {
            gapLimit: 20,
            maxRangeEnd: 2999,
            receivingLastUsed: 2007,
            changeLastUsed: 2005,
            status: 'gap-found',
          });
          const history = (await rpc('listsinceblock', [network.genesisHash, 1, true, false, true]))
            .transactions;
          assert.ok(
            history.some((entry) => entry.address === sender && entry.blockheight === 1),
            'Discovery history retains fully spent receiving outputs.',
          );
          const bounded = await core.discoverPublicDescriptors(descriptors, undefined, {
            rangeEnd: 19,
            gapLimit: 20,
            maxRangeEnd: 25,
          });
          assert.equal(bounded.rangeEnd, 25);
          assert.equal(bounded.discovery.status, 'range-limit');
          const expandedReopen = new BitcoinCore(network, rpc);
          calls.length = 0;
          await expandedReopen.restorePublicDescriptors(discovered, descriptors);
          assert.ok(!calls.includes('rescanblockchain') && !calls.includes('importdescriptors'));
          calls.length = 0;
          const scoped = await expandedReopen.getAccountBalance();
          assert.equal(scoped.confirmed, review.change + 15_000_000_000n);
          assert.equal(scoped.pending, 70_000n);
          assert.equal(scoped.coverage.discovery.status, 'gap-found');
          assert.ok(!calls.includes('rescanblockchain') && !calls.includes('importdescriptors'));
          const foreignCore = new BitcoinCore(network, rpc);
          await foreignCore.importPublicDescriptors(
            deriveBitcoinPublicDescriptors(mnemonic, { network: 'regtest', account: 1 }),
          );
          const isolated = await expandedReopen.getAccountBalance();
          assert.equal(
            isolated.total,
            scoped.total,
            'Another account in the same Core wallet must not change this account balance.',
          );
          const foreignBalance = await foreignCore.getAccountBalance();
          assert.equal(foreignBalance.immature, 500_000_000_000n + signed.fee);
          assert.equal((await cookieRpc('getwalletinfo', [])).private_keys_enabled, false);
          const swapPublicKey = secp256k1.Point.BASE.toBytes(true);
          const swapWatch = new BitcoinCore(network, rpc);
          await swapWatch.watchSwapPublicKey(swapPublicKey);
          const staticDescriptor = (await cookieRpc('listdescriptors', [false])).descriptors.find(
            (entry) =>
              entry.desc.startsWith(`wpkh(${Buffer.from(swapPublicKey).toString('hex')})#`),
          );
          assert.ok(staticDescriptor && [0, 1].includes(staticDescriptor.timestamp));
          assert.equal(staticDescriptor.active, false);
          calls.length = 0;
          const swapReopen = new BitcoinCore(network, rpc);
          await swapReopen.watchSwapPublicKey(swapPublicKey);
          assert.ok(!calls.includes('rescanblockchain') && !calls.includes('importdescriptors'));
          assert.equal(
            (await swapReopen.getSnapshot(p2wpkh(swapPublicKey, bitcoinNetwork(network)).address))
              .outputs.length,
            0,
          );
          console.log(
            'Native Core helper verified scoped account totals, both branches, signed pending deltas, foreign-account isolation, inactive descriptors and immature rewards; full/limited recovery, bounded discovery, distant-gap limits and rollback remain covered. Signing stayed in Zebgen; only disposable fixtures were used.',
          );
        },
        'watchonly',
      );
    } finally {
      receiving.wipePrivateData();
      change.wipePrivateData();
      distantReceiving.wipePrivateData();
      distantChange.wipePrivateData();
      miner.wipePrivateData();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
