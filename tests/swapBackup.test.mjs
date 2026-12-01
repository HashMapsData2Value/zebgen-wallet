import assert from 'node:assert/strict';
import test from 'node:test';
import { exportSwapBackup, restoreSwapBackup } from '../lib/wallet/swapBackup.ts';
import { encryptSeed, decryptSeed } from '../lib/wallet/seedVault.ts';
import { MAX_SWAP_BACKUP_BYTES } from '../lib/wallet/swapBackup.ts';
import { swapBackupAdapters } from '../lib/chains/backupAdapters.ts';
import { bitcoinSwapBackupAdapter } from '../lib/bitcoin/wallet/swapBackup.ts';
import { moneroSwapBackupAdapter } from '../lib/monero/wallet/swapBackup.ts';
import algosdk from 'algosdk';
import { bitcoinDeployTerms, buildSwapDeployment } from '../lib/swap/deployment.ts';
import { buildBitcoinSwapFunding } from '../lib/bitcoin/funding.ts';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  getSecp256k1PublicKey,
  combineSecp256k1PublicKeys,
} from 'leakswap-utils/dist/secp256k1.js';
import {
  canonicalBitcoinOffer,
  bitcoinOfferDigest,
  BITCOIN_GENESIS_HASHES,
  bitcoinProofContext,
  createBitcoinKeyProof,
  bitcoinHandshakeSigningBytes,
  bitcoinFundingScript,
} from 'leakswap-utils/dist/bitcoinSwapHandshake.js';

test('trusted backup registry contains active chain adapters and unambiguous namespaces', () => {
  assert.ok(swapBackupAdapters.includes(moneroSwapBackupAdapter));
  assert.ok(swapBackupAdapters.includes(bitcoinSwapBackupAdapter));
  const prefixes = swapBackupAdapters.flatMap((adapter) => adapter.prefixes);
  for (const [index, prefix] of prefixes.entries()) {
    assert.ok(prefix.length > 0);
    for (const other of prefixes.slice(index + 1))
      assert.ok(!prefix.startsWith(other) && !other.startsWith(prefix));
  }
  for (const adapter of swapBackupAdapters) {
    for (const prefix of [...(adapter.sharePrefixes ?? []), ...(adapter.plaintextPrefixes ?? [])])
      assert.ok(adapter.prefixes.includes(prefix));
  }
});

Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { locks: { request: async (_name, action) => action() } },
});
const password = 'disposable-backup-password';
const sourceSecret = 'source-wallet-password';
const destinationSecret = 'different-wallet-password';
function storage(data = {}) {
  return {
    data,
    writes: 0,
    async get(key) {
      return structuredClone(key === null ? data : { [key]: data[key] });
    },
    async set(items) {
      this.writes++;
      Object.assign(data, structuredClone(items));
    },
  };
}
async function encrypted(value, secret = sourceSecret) {
  const result = await encryptSeed(new TextEncoder().encode(JSON.stringify(value)), secret);
  return {
    version: 1,
    ciphertext: Array.from(new Uint8Array(result.encryptedSeed)),
    salt: Array.from(result.salt),
    iv: Array.from(result.iv),
  };
}
async function fixture() {
  const share = {
    version: 1,
    walletId: -41,
    privateSpendKey: 'ab'.repeat(32),
    digest: 'cd'.repeat(32),
  };
  const data = {
    'leakswapShare:-41': await encrypted(share),
    'leakswapHandshake:fixture': await encrypted({ version: 1, walletId: -41 }),
    ['leakswapSingleUseKey:' + 'ef'.repeat(32)]: share.digest,
    networkSettings: { secret: 'never-export-this' },
  };
  return { source: storage(data), share };
}

async function bitcoinFixture({ asa = false } = {}) {
  const privateKey = '00'.repeat(31) + '03';
  const publicKey = Buffer.from(
    getSecp256k1PublicKey(new Uint8Array(Buffer.from(privateKey, 'hex'))),
  ).toString('hex');
  const account = algosdk.generateAccount();
  const algoAddress = account.addr.toString();
  const offer = canonicalBitcoinOffer({
    chain: 'bitcoin',
    curve: 'secp256k1',
    offerId: '01'.repeat(16),
    createdAt: 100,
    createdRound: 100,
    deadlineUnit: 'round',
    algoGenesisHash: asa
      ? 'SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI='
      : Buffer.alloc(32, 9).toString('base64'),
    bitcoin: {
      network: asa ? 'testnet4' : 'regtest',
      genesisHash: asa ? BITCOIN_GENESIS_HASHES.testnet4 : BITCOIN_GENESIS_HASHES.regtest,
      signetChallenge: '',
    },
    escrow: asa
      ? {
          contract: 'asa-secp256k1',
          asset: { id: '10458941', amount: '1000000', decimals: 6 },
          feePolicy: 'asa-0.5%-if-eligible',
          reservePolicy: 'return-to-ali',
        }
      : {
          contract: 'algo-secp256k1',
          amount: '1000000',
          feePolicy: 'algo-0.5%-if-eligible',
          reservePolicy: 'settlement-recipient',
        },
    satoshis: '100000',
    t0: 1000,
    t1: 2000,
    policy: { confirmations: 6, fundingSafetyRounds: 500, claimSafetyRounds: 500 },
    aliAlgoAddress: algoAddress,
    aliPublicKey: publicKey,
  });
  const share = {
    version: 1,
    role: 'ali',
    offer,
    algoAddress,
    origin: 'https://beta.leakswap.com',
    publicKey,
    privateKey,
  };
  const key = `leakswapBitcoinShare:${bitcoinOfferDigest(offer)}:ali:${algoAddress}`;
  const possessionProof = createBitcoinKeyProof(
    bitcoinProofContext('bitcoin-invite', offer),
    new Uint8Array(Buffer.from(privateKey, 'hex')),
  );
  const invite = {
    kind: 'bitcoin-invite',
    payload: offer,
    possessionProof,
    signature: Buffer.from(
      ed25519.sign(
        bitcoinHandshakeSigningBytes('bitcoin-invite', offer, possessionProof),
        account.sk.slice(0, 32),
      ),
    ).toString('hex'),
  };
  const handshakeKey = `leakswapBitcoinHandshake:${offer.algoGenesisHash}:${algoAddress}:${bitcoinOfferDigest(offer)}:invite`;
  const handshakeRecord = { version: 1, origin: share.origin, offer: invite };
  return {
    key,
    account,
    share,
    handshakeKey,
    handshakeRecord,
    source: storage({ [key]: await encrypted(share) }),
  };
}

for (const asa of [false, true])
  test(`${asa ? 'ASA' : 'ALGO'}/BTC deployment backups preserve signed phases and reject missing context or forged transactions before writing`, async () => {
    const fixture = await bitcoinFixture({ asa });
    const counterparty = algosdk.generateAccount();
    const privateKey = Buffer.alloc(32);
    privateKey[31] = 4;
    const publicKey = getSecp256k1PublicKey(privateKey);
    const payload = {
      chain: 'bitcoin',
      curve: 'secp256k1',
      offerDigest: bitcoinOfferDigest(fixture.share.offer),
      xinAlgoAddress: counterparty.addr.toString(),
      xinPublicKey: Buffer.from(publicKey).toString('hex'),
      fundingScript: bitcoinFundingScript(
        Buffer.from(
          combineSecp256k1PublicKeys(Buffer.from(fixture.share.publicKey, 'hex'), publicKey),
        ).toString('hex'),
      ),
    };
    const possessionProof = createBitcoinKeyProof(
      bitcoinProofContext('bitcoin-accept', payload),
      privateKey,
    );
    const acceptance = {
      kind: 'bitcoin-accept',
      payload,
      possessionProof,
      signature: Buffer.from(
        ed25519.sign(
          bitcoinHandshakeSigningBytes('bitcoin-accept', payload, possessionProof),
          counterparty.sk.slice(0, 32),
        ),
      ).toString('hex'),
    };
    const agreement = { offer: fixture.handshakeRecord.offer, acceptance };
    const transaction = buildSwapDeployment(
      bitcoinDeployTerms(agreement),
      {
        minFee: 1000n,
        fee: 0n,
        firstValid: 100n,
        lastValid: 1000n,
        genesisHash: Buffer.from(fixture.share.offer.algoGenesisHash, 'base64'),
      },
      100,
      8000n,
    );
    const signed = transaction.signTxn(fixture.account.sk);
    const journal = {
      version: 1,
      agreementDigest: payload.offerDigest,
      algoGenesisHash: fixture.share.offer.algoGenesisHash,
      algoAddress: fixture.share.algoAddress,
      origin: fixture.share.origin,
      unsigned: Buffer.from(transaction.toByte()).toString('base64'),
      signed: Buffer.from(signed).toString('base64'),
    };
    const acceptedKey = fixture.handshakeKey.replace(':invite', ':accepted');
    const accepted = { version: 1, origin: fixture.share.origin, ...agreement };
    const journalKey = `leakswapBitcoinDeployment:${journal.algoGenesisHash}:${journal.agreementDigest}`;
    Object.assign(fixture.source.data, {
      [acceptedKey]: await encrypted(accepted),
      [journalKey]: await encrypted(journal),
    });
    const text = await exportSwapBackup(fixture.source, sourceSecret, password);
    const target = storage();
    assert.equal(await restoreSwapBackup(target, text, password, destinationSecret), 3);
    const envelope = target.data[journalKey];
    const plain = await decryptSeed(
      new Uint8Array(envelope.ciphertext).buffer,
      destinationSecret,
      new Uint8Array(envelope.salt),
      new Uint8Array(envelope.iv),
    );
    assert.deepEqual(JSON.parse(new TextDecoder().decode(plain)), journal);
    plain.fill(0);
    const payments = buildBitcoinSwapFunding(
      agreement,
      123n,
      {
        minFee: 1000n,
        fee: 0n,
        firstValid: 100n,
        lastValid: 1000n,
        genesisHash: Buffer.from(fixture.share.offer.algoGenesisHash, 'base64'),
      },
      100,
      2000n,
    );
    const fundingKey = `leakswapBitcoinFunding:${journal.algoGenesisHash}:${journal.agreementDigest}`;
    const initializationKey = `leakswapBitcoinInitialization:${journal.algoGenesisHash}:${journal.agreementDigest}`;
    let initialization;
    if (asa) {
      const group = buildBitcoinSwapFunding(
        agreement,
        123n,
        {
          minFee: 1000n,
          fee: 0n,
          firstValid: 100n,
          lastValid: 1000n,
          genesisHash: Buffer.from(fixture.share.offer.algoGenesisHash, 'base64'),
        },
        100,
        3000n,
        'initialize',
      );
      initialization = {
        ...journal,
        appId: '123',
        deploymentTxId: transaction.txID(),
        unsigned: group.map((txn) => Buffer.from(txn.toByte()).toString('base64')),
        signed: group.map((txn) => Buffer.from(txn.signTxn(fixture.account.sk)).toString('base64')),
      };
      fixture.source.data[initializationKey] = await encrypted(initialization);
    }
    const fundingJournal = {
      ...journal,
      appId: '123',
      deploymentTxId: transaction.txID(),
      unsigned: payments.map((payment) => Buffer.from(payment.toByte()).toString('base64')),
      signed: payments.map((payment) =>
        Buffer.from(payment.signTxn(fixture.account.sk)).toString('base64'),
      ),
    };
    fixture.source.data[fundingKey] = await encrypted(fundingJournal);
    const fundedBackup = await exportSwapBackup(fixture.source, sourceSecret, password);
    const fundedTarget = storage();
    assert.equal(
      await restoreSwapBackup(fundedTarget, fundedBackup, password, destinationSecret),
      asa ? 5 : 4,
    );
    const restored = fundedTarget.data[fundingKey];
    const fundingPlain = await decryptSeed(
      new Uint8Array(restored.ciphertext).buffer,
      destinationSecret,
      new Uint8Array(restored.salt),
      new Uint8Array(restored.iv),
    );
    assert.deepEqual(JSON.parse(new TextDecoder().decode(fundingPlain)), fundingJournal);
    fundingPlain.fill(0);
    for (const [value, includeDeployment] of [
      [fundingJournal, false],
      [{ ...fundingJournal, appId: '124' }, true],
      [{ ...fundingJournal, deploymentTxId: 'A'.repeat(52) }, true],
      [{ ...fundingJournal, signed: [fundingJournal.signed[1], fundingJournal.signed[0]] }, true],
      [{ ...fundingJournal, origin: 'https://other.invalid' }, true],
    ]) {
      const entries = [
        [fixture.key, fixture.share],
        [acceptedKey, accepted],
        [fundingKey, value],
        ...(includeDeployment ? [[journalKey, journal]] : []),
        ...(asa ? [[initializationKey, initialization]] : []),
      ];
      const file = JSON.stringify({
        format: 'zebgen-swap-backup',
        version: 1,
        kdf: 'PBKDF2-SHA256-600000',
        envelope: await encrypted({ format: 'zebgen-swap-backup', version: 1, entries }, password),
      });
      const rejected = storage();
      await assert.rejects(restoreSwapBackup(rejected, file, password, destinationSecret));
      assert.equal(rejected.writes, 0);
    }
    if (asa)
      for (const altered of [
        null,
        { ...initialization, signed: undefined },
        { ...initialization, appId: '124' },
        { ...initialization, unsigned: fundingJournal.unsigned, signed: fundingJournal.signed },
      ]) {
        const entries = [
          [fixture.key, fixture.share],
          [acceptedKey, accepted],
          [journalKey, journal],
          [fundingKey, fundingJournal],
          ...(altered ? [[initializationKey, altered]] : []),
        ];
        const file = JSON.stringify({
          format: 'zebgen-swap-backup',
          version: 1,
          kdf: 'PBKDF2-SHA256-600000',
          envelope: await encrypted(
            { format: 'zebgen-swap-backup', version: 1, entries },
            password,
          ),
        });
        const rejected = storage();
        await assert.rejects(restoreSwapBackup(rejected, file, password, destinationSecret));
        assert.equal(rejected.writes, 0);
      }
    const forged = algosdk.decodeSignedTransaction(signed);
    forged.sig[0] ^= 1;
    for (const [value, includeAccepted] of [
      [journal, false],
      [{ ...journal, origin: 'https://other.invalid' }, true],
      [{ ...journal, agreementDigest: 'ab'.repeat(32) }, true],
      [{ ...journal, signed: Buffer.from(algosdk.encodeMsgpack(forged)).toString('base64') }, true],
      [{ ...journal, unsigned: 'AA==' }, true],
    ]) {
      const entries = [
        [fixture.key, fixture.share],
        [journalKey, value],
        ...(includeAccepted ? [[acceptedKey, accepted]] : []),
      ];
      const file = JSON.stringify({
        format: 'zebgen-swap-backup',
        version: 1,
        kdf: 'PBKDF2-SHA256-600000',
        envelope: await encrypted({ format: 'zebgen-swap-backup', version: 1, entries }, password),
      });
      const rejected = storage();
      await assert.rejects(restoreSwapBackup(rejected, file, password, destinationSecret));
      assert.equal(rejected.writes, 0);
    }
    privateKey.fill(0);
    fixture.account.sk.fill(0);
    counterparty.sk.fill(0);
  });

test('mixed Monero and BTC backup preserves both private keys and signed BTC context under a new password', async () => {
  const monero = await fixture();
  const bitcoin = await bitcoinFixture();
  Object.assign(monero.source.data, bitcoin.source.data, {
    [bitcoin.handshakeKey]: await encrypted(bitcoin.handshakeRecord),
  });
  const text = await exportSwapBackup(monero.source, sourceSecret, password);
  assert.ok(!text.includes(monero.share.privateSpendKey));
  assert.ok(!text.includes(bitcoin.share.privateKey));
  const target = storage();
  assert.equal(await restoreSwapBackup(target, text, password, destinationSecret), 5);
  for (const [key, expected] of [
    ['leakswapShare:-41', monero.share],
    [bitcoin.key, bitcoin.share],
    [bitcoin.handshakeKey, bitcoin.handshakeRecord],
  ]) {
    const record = target.data[key];
    const bytes = await decryptSeed(
      new Uint8Array(record.ciphertext).buffer,
      destinationSecret,
      new Uint8Array(record.salt),
      new Uint8Array(record.iv),
    );
    assert.deepEqual(JSON.parse(new TextDecoder().decode(bytes)), expected);
    bytes.fill(0);
  }
  assert.equal(target.writes, 1);
});

test('BTC handshake backup rejects missing shares, forged signatures and crossed storage keys before writing', async () => {
  const { key, share, handshakeKey, handshakeRecord } = await bitcoinFixture();
  const target = storage();
  for (const entries of [
    [
      [handshakeKey, handshakeRecord],
      ['leakswapShare:-41', { version: 1 }],
    ],
    [
      [key, share],
      [
        handshakeKey,
        { ...handshakeRecord, offer: { ...handshakeRecord.offer, signature: '00'.repeat(64) } },
      ],
    ],
    [
      [key, share],
      [handshakeKey.replace(':invite', ':accepted'), handshakeRecord],
    ],
    [
      [key, share],
      [handshakeKey, { ...handshakeRecord, origin: 'https://app.leakswap.com' }],
    ],
  ]) {
    const file = JSON.stringify({
      format: 'zebgen-swap-backup',
      version: 1,
      kdf: 'PBKDF2-SHA256-600000',
      envelope: await encrypted({ format: 'zebgen-swap-backup', version: 1, entries }, password),
    });
    await assert.rejects(restoreSwapBackup(target, file, password, destinationSecret));
  }
  assert.equal(target.writes, 0);
});

test('BTC-only backup restores the exact dedicated scalar under a different wallet password', async () => {
  const { key, share, source } = await bitcoinFixture();
  const text = await exportSwapBackup(source, sourceSecret, password);
  assert.ok(!text.includes(share.privateKey));
  const target = storage();
  assert.equal(await restoreSwapBackup(target, text, password, destinationSecret), 1);
  const record = target.data[key];
  const bytes = await decryptSeed(
    new Uint8Array(record.ciphertext).buffer,
    destinationSecret,
    new Uint8Array(record.salt),
    new Uint8Array(record.iv),
  );
  assert.deepEqual(JSON.parse(new TextDecoder().decode(bytes)), share);
  bytes.fill(0);
  await assert.rejects(
    decryptSeed(
      new Uint8Array(record.ciphertext).buffer,
      sourceSecret,
      new Uint8Array(record.salt),
      new Uint8Array(record.iv),
    ),
  );
  assert.equal(target.writes, 1);
});

test('BTC backup rejects invalid scalars, swapped public keys and storage bindings before any restore write', async () => {
  const { key, share } = await bitcoinFixture();
  const target = storage();
  for (const [entryKey, value] of [
    [key, { ...share, privateKey: '00'.repeat(32) }],
    [key, { ...share, privateKey: 'ff'.repeat(32) }],
    [key, { ...share, publicKey: '00'.repeat(64) }],
    [key, { ...share, algoAddress: algosdk.generateAccount().addr.toString() }],
    [key, { ...share, origin: 'https://beta.leakswap.com/path' }],
    [key, { ...share, extra: true }],
    [key.replace(':ali:', ':xin:'), share],
  ]) {
    const file = JSON.stringify({
      format: 'zebgen-swap-backup',
      version: 1,
      kdf: 'PBKDF2-SHA256-600000',
      envelope: await encrypted(
        { format: 'zebgen-swap-backup', version: 1, entries: [[entryKey, value]] },
        password,
      ),
    });
    await assert.rejects(restoreSwapBackup(target, file, password, destinationSecret));
    await assert.rejects(
      exportSwapBackup(storage({ [entryKey]: await encrypted(value) }), sourceSecret, password),
    );
  }
  assert.equal(target.writes, 0);
});

test('encrypted backup restores shares and dependencies under a different wallet password', async () => {
  const { source, share } = await fixture();
  const text = await exportSwapBackup(source, sourceSecret, password);
  assert.ok(!text.includes(share.privateSpendKey));
  assert.ok(!text.includes('never-export-this'));
  const target = storage();
  assert.equal(await restoreSwapBackup(target, text, password, destinationSecret), 3);
  const record = target.data['leakswapShare:-41'];
  const bytes = await decryptSeed(
    new Uint8Array(record.ciphertext).buffer,
    destinationSecret,
    new Uint8Array(record.salt),
    new Uint8Array(record.iv),
  );
  assert.deepEqual(JSON.parse(new TextDecoder().decode(bytes)), share);
  bytes.fill(0);
  await assert.rejects(
    decryptSeed(
      new Uint8Array(record.ciphertext).buffer,
      sourceSecret,
      new Uint8Array(record.salt),
      new Uint8Array(record.iv),
    ),
  );
  assert.equal(target.writes, 1);
  await assert.rejects(
    restoreSwapBackup(target, text, password, destinationSecret),
    /empty swap store/,
  );
  assert.equal(target.writes, 1);
});

test('wrong passwords, corruption and unsupported files never write records', async () => {
  const { source } = await fixture();
  const text = await exportSwapBackup(source, sourceSecret, password);
  const target = storage();
  await assert.rejects(restoreSwapBackup(target, text, 'wrong', destinationSecret));
  const corrupt = JSON.parse(text);
  corrupt.envelope.ciphertext[0] ^= 1;
  await assert.rejects(
    restoreSwapBackup(target, JSON.stringify(corrupt), password, destinationSecret),
  );
  await assert.rejects(restoreSwapBackup(target, '{}', password, destinationSecret), /Unsupported/);
  assert.equal(target.writes, 0);
  await assert.rejects(exportSwapBackup(source, sourceSecret, 'short'), /12 characters/);
  await assert.rejects(exportSwapBackup(source, 'wrong', password));
});

test('restore rejects duplicate, unsupported, oversized and invalid entries before any write', async () => {
  const target = storage();
  const wrap = async (entries) =>
    JSON.stringify({
      format: 'zebgen-swap-backup',
      version: 1,
      kdf: 'PBKDF2-SHA256-600000',
      envelope: await encrypted({ format: 'zebgen-swap-backup', version: 1, entries }, password),
    });
  const share = ['leakswapShare:-41', { version: 1 }];
  for (const entries of [
    [share, share],
    [share, ['networkSettings', { version: 1 }]],
    [share, ['leakswapRecord:bad', null]],
  ]) {
    await assert.rejects(
      restoreSwapBackup(target, await wrap(entries), password, destinationSecret),
    );
  }
  await assert.rejects(
    restoreSwapBackup(target, ' '.repeat(MAX_SWAP_BACKUP_BYTES + 1), password, destinationSecret),
    /too large/,
  );
  assert.equal(target.writes, 0);
});

test('backup preserves unversioned deposit attempts, activity and settlement evidence', async () => {
  const { source } = await fixture();
  const payment = { hash: 'ab'.repeat(32), amountAtomic: '1', feeAtomic: '2', state: 'unknown' };
  source.data['leakSwapDepositAttempt:fixture'] = await encrypted(payment);
  source.data['moneroOutgoingActivity:fixture'] = await encrypted(payment);
  source.data['leakswapSettlementEvidence:fixture'] = await encrypted({
    txId: 'A'.repeat(52),
    confirmedRound: '1',
    transaction: 'AQ==',
  });
  const target = storage();
  assert.equal(
    await restoreSwapBackup(
      target,
      await exportSwapBackup(source, sourceSecret, password),
      password,
      destinationSecret,
    ),
    6,
  );
});
