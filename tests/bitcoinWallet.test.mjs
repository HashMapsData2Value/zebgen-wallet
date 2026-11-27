import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import {
  deriveBitcoinWalletAddress,
  generateBitcoinMnemonic,
  normalizeBitcoinMnemonic,
  withBitcoinSigningKey,
} from '../lib/bitcoin/wallet/keyMaterial.ts';
import * as keyMaterial from '../lib/bitcoin/wallet/keyMaterial.ts';
import { encryptSeed, decryptSeed } from '../lib/wallet/seedVault.ts';
import * as recoveryMetadata from '../lib/bitcoin/recovery.ts';

const mnemonic =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

test('Bitcoin signing key scope wipes derived private material after success or failure', async () => {
  for (const fail of [false, true]) {
    let captured;
    const operation = withBitcoinSigningKey(
      mnemonic,
      { network: 'regtest', account: 0 },
      async (key) => {
        captured = key;
        assert.equal(key.length, 32);
        assert.ok(key.some((byte) => byte !== 0));
        if (fail) throw new Error('fixture signing failure');
        return 'signed';
      },
    );
    if (fail) await assert.rejects(operation, /fixture signing failure/);
    else assert.equal(await operation, 'signed');
    assert.ok(captured.every((byte) => byte === 0));
  }
});

function fixture() {
  const records = new Map();
  const settings = new Map();
  const buffers = [];
  let failCommit = false;
  const db = {
    get: async (store, id) => (store === 'wallets' ? records : settings).get(id),
    put: async (store, value, id) => settings.set(id, value),
    transaction() {
      const stagedRecords = new Map(records),
        stagedSettings = new Map(settings);
      let aborted = false;
      return {
        objectStore(name) {
          const store = name === 'wallets' ? stagedRecords : stagedSettings;
          return {
            getAll: async () => [...store.values()],
            get: async (id) => store.get(id),
            put: async (value, id) => store.set(id ?? value.id, value),
            add: async (record) => {
              const id = store.size + 1;
              store.set(id, { ...record, id });
              return id;
            },
            index: () => ({
              getKey: async ([network, account, address]) =>
                [...store.values()].find(
                  (record) =>
                    record.network === network &&
                    record.account === account &&
                    record.address === address,
                )?.id,
            }),
          };
        },
        abort() {
          aborted = true;
        },
        get done() {
          if (aborted || failCommit) return Promise.reject(new Error('Storage commit failed.'));
          records.clear();
          stagedRecords.forEach((value, id) => records.set(id, value));
          settings.clear();
          stagedSettings.forEach((value, id) => settings.set(id, value));
          return Promise.resolve();
        },
      };
    },
  };
  const api = {};
  const code = ts.transpileModule(
    readFileSync(new URL('../lib/bitcoin/wallet/walletVault.ts', import.meta.url), 'utf8'),
    {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    },
  ).outputText;
  runInNewContext(code, {
    exports: api,
    TextEncoder,
    TextDecoder,
    Date,
    require(name) {
      if (name === 'idb') return { openDB: async () => db };
      if (name === './keyMaterial') return keyMaterial;
      if (name === '../recovery.ts') return recoveryMetadata;
      if (name === '../../wallet/walletLock')
        return {
          authenticateWallet: async (secret) => {
            if (secret !== 'fixture-password') throw new Error('Invalid wallet password.');
          },
        };
      if (name === '../../wallet/seedVault')
        return {
          encryptSeed: async (bytes, password) => {
            buffers.push(bytes);
            return encryptSeed(bytes, password);
          },
          decryptSeed: async (...args) => {
            const bytes = await decryptSeed(...args);
            buffers.push(bytes);
            return bytes;
          },
        };
      throw new Error(`Unexpected dependency ${name}`);
    },
  });
  return {
    api,
    records,
    settings,
    buffers,
    fail: () => {
      failCommit = true;
    },
  };
}

test('BIP84 published vector, normalization, account and network isolation', () => {
  assert.equal(
    deriveBitcoinWalletAddress(mnemonic, { network: 'mainnet', account: 0 }).address,
    'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu',
  );
  assert.equal(
    normalizeBitcoinMnemonic(`  ${mnemonic.toUpperCase().replaceAll(' ', '\n')}  `),
    mnemonic,
  );
  for (const network of ['mainnet', 'signet', 'testnet4', 'regtest']) {
    const first = deriveBitcoinWalletAddress(mnemonic, { network, account: 0 });
    assert.match(
      first.address,
      network === 'mainnet' ? /^bc1q/ : network === 'regtest' ? /^bcrt1q/ : /^tb1q/,
    );
    assert.notEqual(
      first.address,
      deriveBitcoinWalletAddress(mnemonic, { network, account: 1 }).address,
    );
    assert.notEqual(
      first.address,
      deriveBitcoinWalletAddress(mnemonic, { network, account: 0, passphrase: 'backup-passphrase' })
        .address,
    );
    assert.equal(
      deriveBitcoinWalletAddress(mnemonic, { network, account: 0, passphrase: '\u00e9' }).address,
      deriveBitcoinWalletAddress(mnemonic, { network, account: 0, passphrase: 'e\u0301' }).address,
    );
  }
  assert.equal(generateBitcoinMnemonic().split(' ').length, 24);
  for (const account of [-1, 0.5, 2 ** 31, NaN])
    assert.throws(() => deriveBitcoinWalletAddress(mnemonic, { network: 'mainnet', account }));
  assert.throws(() => deriveBitcoinWalletAddress(mnemonic, { network: 'testnet3', account: 0 }));
  assert.throws(() => normalizeBitcoinMnemonic('abandon '.repeat(12)));
});

test('Bitcoin vault encrypts mnemonic and passphrase, selects, reloads and wipes owned plaintext', async () => {
  const { api, records, buffers } = fixture();
  const wallet = await api.importBitcoinWallet(mnemonic, 'fixture-password', {
    network: 'regtest',
    account: 2,
    passphrase: 'extra-secret',
  });
  assert.equal(wallet.derivationPath, "m/84'/1'/2'/0/0");
  assert.equal((await api.listBitcoinWallets()).activeWalletId, wallet.id);
  assert.equal(records.get(wallet.id).mnemonic, undefined);
  assert.equal(records.get(wallet.id).passphrase, undefined);
  assert.ok(!Buffer.from(records.get(wallet.id).encryptedSeed).includes(Buffer.from('abandon')));
  assert.equal(
    (await api.selectBitcoinWallet(wallet.id, 'fixture-password')).address,
    wallet.address,
  );
  const revealed = await api.revealBitcoinWallet(wallet.id, 'fixture-password');
  assert.equal(revealed.mnemonic, mnemonic);
  assert.equal(revealed.passphrase, 'extra-secret');
  assert.ok(buffers.every((bytes) => bytes.every((value) => value === 0)));
  await assert.rejects(
    api.importBitcoinWallet(mnemonic, 'fixture-password', {
      network: 'regtest',
      account: 2,
      passphrase: 'extra-secret',
    }),
    /already been imported/,
  );
  assert.equal(records.size, 1);
});

test('wrong credentials, forged metadata and ciphertext fail without changing selection', async () => {
  const { api, records, settings, buffers } = fixture();
  await assert.rejects(
    api.importBitcoinWallet(mnemonic, 'wrong', { network: 'signet', account: 0 }),
    /Invalid wallet/,
  );
  assert.equal(records.size, 0);
  const wallet = await api.importBitcoinWallet(mnemonic, 'fixture-password', {
    network: 'signet',
    account: 0,
  });
  await assert.rejects(api.revealBitcoinWallet(wallet.id, 'wrong'), /Invalid wallet/);
  const original = records.get(wallet.id);
  for (const changes of [
    { network: 'testnet4' },
    { account: 1 },
    { address: 'forged' },
    { derivationPath: "m/84'/1'/1'/0/0" },
  ]) {
    records.set(wallet.id, { ...original, ...changes });
    await assert.rejects(api.selectBitcoinWallet(wallet.id, 'fixture-password'), /metadata/);
  }
  records.set(wallet.id, { ...original, encryptedSeed: new Uint8Array(32).buffer });
  await assert.rejects(api.revealBitcoinWallet(wallet.id, 'fixture-password'));
  assert.equal(settings.get('activeWalletId'), wallet.id);
  assert.ok(buffers.every((bytes) => bytes.every((value) => value === 0)));
});

test('failed atomic import leaves neither a wallet nor an active selection', async () => {
  const { api, records, settings, buffers, fail } = fixture();
  fail();
  await assert.rejects(
    api.importBitcoinWallet(mnemonic, 'fixture-password', { network: 'regtest', account: 0 }),
    /Storage commit failed/,
  );
  assert.equal(records.size, 0);
  assert.equal(settings.size, 0);
  assert.ok(buffers.every((bytes) => bytes.every((value) => value === 0)));
});

test('Bitcoin recovery metadata stays encrypted, updates atomically and survives reopening', async () => {
  const { api, records, settings, buffers, fail } = fixture();
  const recovery = {
    version: 1,
    origin: 'generated',
    birth: { height: 100, blockHash: '11'.repeat(32) },
    core: null,
  };
  const wallet = await api.importBitcoinWallet(
    mnemonic,
    'fixture-password',
    { network: 'regtest', account: 0 },
    recovery,
  );
  assert.equal(records.get(wallet.id).recovery, undefined);
  assert.equal(
    JSON.stringify((await api.revealBitcoinWallet(wallet.id, 'fixture-password')).recovery),
    JSON.stringify(recovery),
  );
  const updated = { ...recovery, birth: { height: 101, blockHash: '22'.repeat(32) } };
  await api.updateBitcoinWalletRecovery(wallet.id, 'fixture-password', updated);
  assert.equal(
    (await api.revealBitcoinWallet(wallet.id, 'fixture-password')).recovery.birth.height,
    101,
  );
  assert.equal(settings.get('activeWalletId'), wallet.id);
  const original = records.get(wallet.id);
  fail();
  await assert.rejects(
    api.updateBitcoinWalletRecovery(wallet.id, 'fixture-password', recovery),
    /Storage commit/,
  );
  assert.equal(records.get(wallet.id), original);
  assert.ok(buffers.every((bytes) => bytes.every((value) => value === 0)));
});

test('recovery-only backup restores metadata only for its matching wallet and rejects version 1 payloads', async () => {
  const source = fixture();
  const recovery = {
    version: 1,
    origin: 'generated',
    birth: { height: 100, blockHash: '11'.repeat(32) },
    core: null,
  };
  const wallet = await source.api.importBitcoinWallet(
    mnemonic,
    'fixture-password',
    { network: 'regtest', account: 0 },
    recovery,
  );
  const backup = {
    version: 1,
    kind: 'zebgen-bitcoin-recovery',
    network: wallet.network,
    account: wallet.account,
    address: wallet.address,
    recovery,
  };
  const destination = fixture();
  const imported = await destination.api.importBitcoinWallet(
    mnemonic,
    'fixture-password',
    { network: 'regtest', account: 0 },
    backup,
  );
  assert.equal(
    (await destination.api.revealBitcoinWallet(imported.id, 'fixture-password')).recovery.birth
      .height,
    100,
  );
  await assert.rejects(
    fixture().api.importBitcoinWallet(
      mnemonic,
      'fixture-password',
      { network: 'testnet4', account: 0 },
      backup,
    ),
    /does not match/,
  );
  await assert.rejects(
    fixture().api.importBitcoinWallet(
      mnemonic,
      'fixture-password',
      { network: 'regtest', account: 0, passphrase: 'other' },
      backup,
    ),
    /does not match/,
  );
  const foreign = keyMaterial.deriveBitcoinPublicDescriptors(mnemonic, {
    network: 'regtest',
    account: 1,
  });
  const forged = {
    ...backup,
    recovery: {
      ...recovery,
      core: {
        version: 2,
        network: 'regtest',
        genesisHash: '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206',
        receiving: `${foreign.receiving}#abcdefgh`,
        change: `${foreign.change}#12345678`,
        fromHeight: 0,
        rangeEnd: 999,
        start: {
          height: 0,
          blockHash: '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206',
        },
        timestamp: 0,
        through: { height: 100, blockHash: '11'.repeat(32) },
      },
    },
  };
  await assert.rejects(
    fixture().api.importBitcoinWallet(
      mnemonic,
      'fixture-password',
      { network: 'regtest', account: 0 },
      forged,
    ),
    /does not belong/,
  );
  const owned = keyMaterial.deriveBitcoinPublicDescriptors(mnemonic, {
    network: 'regtest',
    account: 0,
  });
  const discovered = {
    ...recovery,
    core: {
      ...forged.recovery.core,
      receiving: `${owned.receiving}#abcdefgh`,
      change: `${owned.change}#12345678`,
      discovery: {
        gapLimit: 20,
        maxRangeEnd: 9999,
        receivingLastUsed: 7,
        changeLastUsed: 5,
        status: 'gap-found',
      },
    },
  };
  await source.api.updateBitcoinWalletRecovery(wallet.id, 'fixture-password', discovered);
  assert.deepEqual(
    (await source.api.revealBitcoinWallet(wallet.id, 'fixture-password')).recovery,
    discovered,
  );
  const restored = fixture();
  const restoredWallet = await restored.api.importBitcoinWallet(
    mnemonic,
    'fixture-password',
    { network: 'regtest', account: 0 },
    { ...backup, recovery: discovered },
  );
  assert.deepEqual(
    (await restored.api.loadBitcoinWalletRecovery(restoredWallet.id, 'fixture-password')).recovery,
    discovered,
  );
  const record = source.records.get(wallet.id);
  const bytes = await decryptSeed(record.encryptedSeed, 'fixture-password', record.salt, record.iv);
  const payload = JSON.parse(new TextDecoder().decode(bytes));
  bytes.fill(0);
  payload.version = 1;
  delete payload.recovery;
  const v1Bytes = new TextEncoder().encode(JSON.stringify(payload));
  const encrypted = await encryptSeed(v1Bytes, 'fixture-password');
  v1Bytes.fill(0);
  source.records.set(wallet.id, { ...record, ...encrypted });
  await assert.rejects(
    source.api.revealBitcoinWallet(wallet.id, 'fixture-password'),
    /does not match its encrypted backup/,
  );
});
