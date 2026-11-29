import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import ts from 'typescript';
import { withVerifiedAlgod } from './helpers/verifiedAlgod.mjs';
import algosdk from 'algosdk';
import { ed25519 } from '@noble/curves/ed25519.js';
import * as seedVault from '../lib/wallet/seedVault.ts';
import * as spendKeyValidation from '../lib/wallet/spendKeyValidation.ts';
import * as handshake from 'leakswap-utils/dist/swapHandshake.js';
import * as agreement from 'leakswap-utils/dist/swapAgreement.js';
import * as contexts from '../lib/wallet/combinedAddressContext.ts';
import * as timingPolicy from '../lib/wallet/swapTimingPolicy.ts';
import * as agreementTransactions from '../lib/wallet/swapAgreementTransactions.ts';
import * as swapOrigins from '../lib/provider/swapOrigin.ts';
import { exportSwapBackup, restoreSwapBackup } from '../lib/wallet/swapBackup.ts';
import * as bitcoinHandshake from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import { getSecp256k1PublicKey } from 'leakswap-utils/dist/secp256k1.js';

const require = createRequire(import.meta.url);
const secret = 'test-only-password';
function load(name, modules = {}, globals = {}) {
  const source = readFileSync(new URL(`../lib/wallet/${name}.ts`, import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  const api = {};
  runInNewContext(compiled, {
    exports: api,
    require: withVerifiedAlgod(
      (name) =>
        modules[name] ?? (name === '../provider/swapOrigin.ts' ? swapOrigins : require(name)),
    ),
    crypto,
    Uint8Array,
    Uint32Array,
    TextEncoder,
    TextDecoder,
    URL,
    console,
    ...globals,
  });
  return api;
}

const monero = await import('../lib/monero/wallet/keyMaterial.ts');
const { recoverCombinedWallet } = load('combinedRecovery', { './moneroWallet.ts': monero });

function harness() {
  const data = {};
  let failWrites = false;
  let meta = { activeMoneroKeyId: 1, moneroAddress: 'funding-address' };
  let metaWrites = 0;
  const accounts = [
    algosdk.generateAccount(),
    algosdk.generateAccount(),
    algosdk.generateAccount(),
  ];
  let account = accounts[0];
  let network = 'regtest';
  let genesis = new Uint8Array(32).fill(9);
  const funding = monero.generateMoneroKeyMaterial();
  let currentSecret = secret;
  const encryptedFunding = seedVault.encryptSeed(
    new Uint8Array(Buffer.from(funding.privateSpendKey, 'hex')),
    secret,
  );
  const storage = {
    get: async (key) => structuredClone(key === null ? data : { [key]: data[key] }),
    set: async (items) => {
      if (failWrites) throw new Error('Storage quota exceeded');
      Object.assign(data, structuredClone(items));
    },
  };
  const queues = new Map();
  const navigator = {
    locks: {
      request: (key, action) => {
        const next = (queues.get(key) ?? Promise.resolve()).then(action);
        queues.set(
          key,
          next.catch(() => {}),
        );
        return next;
      },
    },
  };
  const algo = {
    unlockWallet: async () => ({}),
    deriveActiveSeedAlgoAddressAtIndex: async () => ({ algoAddress: account.addr.toString() }),
    signSwapHandshake: async (_secret, message) => {
      assert.ok(
        Object.keys(data).some((key) => key.startsWith('leakswapShare:')),
        'share must persist before signing',
      );
      return Buffer.from(
        ed25519.sign(
          handshake.handshakeSigningBytes(message.kind, message.payload),
          account.sk.slice(0, 32),
        ),
      ).toString('hex');
    },
    signBitcoinSwapHandshake: async (_secret, message) => {
      assert.ok(Object.keys(data).some((key) => key.startsWith('leakswapBitcoinShare:')));
      return Buffer.from(
        ed25519.sign(
          bitcoinHandshake.bitcoinHandshakeSigningBytes(
            message.kind,
            message.payload,
            message.possessionProof,
          ),
          account.sk.slice(0, 32),
        ),
      ).toString('hex');
    },
  };
  const modules = {
    '../bitcoin/wallet/walletVault': {
      listBitcoinWallets: async () => ({ activeWalletId: 1 }),
      loadBitcoinWallet: async () => ({
        id: 1,
        network: 'regtest',
        address: 'owned-bitcoin-address',
      }),
    },
    algosdk: {
      ...algosdk,
      Algodv2: function () {
        return {
          status: () => ({ do: async () => ({ lastRound: 100000n }) }),
          getTransactionParams: () => ({
            do: async () => ({ genesisHash: genesis, genesisID: 'mock' }),
          }),
        };
      },
    },
    'wxt/browser': { browser: { storage: { local: storage } } },
    './algoWallet': algo,
    './walletLock': { authenticateWallet: algo.unlockWallet },
    '../network/networkStore': {
      getNetworkSettings: async () => ({
        algorand: { network: 'localnet', algod: {} },
        monero: { network, networkType: 0 },
      }),
    },
    '../network/chainIdentity': { verifyAlgorandGenesis: () => {} },
    '../provider/base64': { bytesToBase64: (bytes) => Buffer.from(bytes).toString('base64') },
    './seedVault': seedVault,
    './moneroWallet': monero,
    '../monero/wallet/keyMaterial.ts': monero,
    './combinedAddressContext': contexts,
    './db': {
      getWalletMeta: async () => structuredClone(meta),
      setWalletMeta: async (next) => {
        metaWrites++;
        meta = next;
      },
      getAllMoneroKeyRecords: async () => [
        { id: 1, address: funding.address, createdAt: '2026-01-01' },
      ],
      getMoneroKeyRecord: async (id) => {
        assert.equal(id, 1, 'shares must not use the normal wallet table');
        const encrypted =
          currentSecret === secret
            ? await encryptedFunding
            : await seedVault.encryptSeed(
                new Uint8Array(Buffer.from(funding.privateSpendKey, 'hex')),
                currentSecret,
              );
        return {
          encryptedPrivateSpendKey: encrypted.encryptedSeed,
          salt: encrypted.salt,
          iv: encrypted.iv,
        };
      },
    },
    'leakswap-utils/dist/swapHandshake.js': handshake,
    'leakswap-utils/dist/swapAgreement.js': agreement,
    './swapKeyUse': { reserveSwapKey: async () => {} },
    './spendKeyValidation': spendKeyValidation,
    './swapTimingPolicy': timingPolicy,
    './swapAgreementTransactions': agreementTransactions,
    './swapAffordability': { assertSwapAffordability: async () => {} },
    '../monero/restoreHeight': { currentRestoreHeight: async () => 123 },
  };
  const globals = { navigator };
  function reload() {
    modules['./bitcoinSwapShareVault'] = load('bitcoinSwapShareVault', modules, globals);
    modules['./swapShareVault'] = load('swapShareVault', modules, globals);
    const chainVault = load(
      '../monero/wallet/moneroVault',
      {
        ...modules,
        '../../wallet/db': modules['./db'],
        '../../wallet/walletLock': modules['./walletLock'],
        '../../wallet/swapShareVault': modules['./swapShareVault'],
        './keyMaterial.ts': monero,
        '../../wallet/seedVault': seedVault,
        '../../wallet/combinedAddressContext': contexts,
      },
      globals,
    );
    modules['../monero/wallet/moneroVault.ts'] = chainVault;
    modules['./moneroVault'] = load('moneroVault', modules, globals);
    assert.deepEqual(Object.keys(modules['./moneroVault']).sort(), Object.keys(chainVault).sort());
    for (const name of Object.keys(chainVault))
      assert.equal(modules['./moneroVault'][name], chainVault[name]);
    return load('swapHandshakeVault', modules, globals);
  }
  let api = reload();
  return {
    data,
    storage,
    bitcoinShares: () => load('bitcoinSwapShareVault', modules, globals),
    funding,
    accounts,
    modules,
    get api() {
      return api;
    },
    get shares() {
      return modules['./swapShareVault'];
    },
    get wallets() {
      return modules['./moneroVault'];
    },
    get metaWrites() {
      return metaWrites;
    },
    reload: () => {
      api = reload();
    },
    select: (index) => {
      account = accounts[index];
    },
    network: (value) => {
      network = value;
    },
    genesis: (value) => {
      genesis = value;
    },
    failWrites: (value) => {
      failWrites = value;
    },
    password: (value) => {
      currentSecret = value;
    },
  };
}

function bitcoinOffer(current, share, patch = {}) {
  return bitcoinHandshake.canonicalBitcoinOffer({
    chain: 'bitcoin',
    curve: 'secp256k1',
    offerId: '03'.repeat(16),
    createdAt: 100,
    createdRound: 100,
    deadlineUnit: 'round',
    algoGenesisHash: Buffer.alloc(32, 9).toString('base64'),
    bitcoin: {
      network: 'regtest',
      genesisHash: bitcoinHandshake.BITCOIN_GENESIS_HASHES.regtest,
      signetChallenge: '',
    },
    escrow: {
      contract: 'algo-secp256k1',
      amount: '1000000',
      feePolicy: 'algo-0.5%-if-eligible',
      reservePolicy: 'settlement-recipient',
    },
    satoshis: '100000',
    t0: 1000,
    t1: 2000,
    policy: { confirmations: 6, fundingSafetyRounds: 500, claimSafetyRounds: 500 },
    aliAlgoAddress: current.accounts[0].addr.toString(),
    aliPublicKey: Buffer.from(getSecp256k1PublicKey(share)).toString('hex'),
    ...patch,
  });
}

test('BTC dedicated shares persist encrypted, survive reload and isolate both parties without normal wallet writes', async () => {
  const current = harness();
  const ali = new Uint8Array(32);
  ali[31] = 3;
  const xin = new Uint8Array(32);
  xin[31] = 4;
  const offer = bitcoinOffer(current, ali);
  const origin = 'https://beta.leakswap.com';
  const api = current.bitcoinShares();
  const saved = await api.storeBitcoinSwapShare(offer, 'ali', origin, ali, secret);
  assert.equal(saved.publicKey, offer.aliPublicKey);
  assert.equal(Object.keys(saved).sort().join(','), 'offerDigest,publicKey');
  assert.equal(Object.keys(current.data).length, 1);
  assert.ok(Object.keys(current.data)[0].startsWith('leakswapBitcoinShare:'));
  assert.ok(!JSON.stringify(current.data).includes(Buffer.from(ali).toString('hex')));
  assert.deepEqual(
    await current
      .bitcoinShares()
      .unlockBitcoinSwapShare(offer, 'ali', origin, saved.publicKey, secret),
    ali,
  );
  current.select(1);
  const results = await Promise.all([
    api.storeBitcoinSwapShare(offer, 'xin', origin, xin, secret),
    api.storeBitcoinSwapShare(offer, 'xin', origin, ali, secret),
  ]);
  assert.equal(results[0].publicKey, results[1].publicKey);
  assert.deepEqual(
    await api.unlockBitcoinSwapShare(offer, 'xin', origin, results[0].publicKey, secret),
    xin,
  );
  assert.equal(Object.keys(current.data).length, 2);
  assert.equal(current.metaWrites, 0);
});

test('BTC shares reject reuse across offers, crossed origins, identities, genesis, keys and passwords', async () => {
  const current = harness();
  const share = new Uint8Array(32);
  share[31] = 3;
  const offer = bitcoinOffer(current, share);
  const origin = 'https://beta.leakswap.com';
  const api = current.bitcoinShares();
  await api.storeBitcoinSwapShare(offer, 'ali', origin, share, secret);
  const unlock = (site = origin, key = offer.aliPublicKey, password = secret) =>
    api.unlockBitcoinSwapShare(offer, 'ali', site, key, password);
  await assert.rejects(
    api.storeBitcoinSwapShare({ ...offer, offerId: '04'.repeat(16) }, 'ali', origin, share, secret),
    /fresh dedicated/,
  );
  const inverse = new Uint8Array(
    Buffer.from(
      (BigInt('0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141') - 3n)
        .toString(16)
        .padStart(64, '0'),
      'hex',
    ),
  );
  current.select(1);
  await assert.rejects(
    api.storeBitcoinSwapShare(
      { ...offer, offerId: '04'.repeat(16) },
      'xin',
      origin,
      inverse,
      secret,
    ),
    /fresh dedicated/,
  );
  current.select(0);
  await assert.rejects(unlock('https://app.leakswap.com'), /origin/);
  await assert.rejects(unlock(origin, '00'.repeat(64)), /public key/);
  await assert.rejects(unlock(origin, offer.aliPublicKey, 'wrong-password'));
  current.select(1);
  await assert.rejects(unlock(), /identity/);
  current.select(0);
  current.genesis(new Uint8Array(32).fill(10));
  await assert.rejects(unlock(), /network/);
  assert.equal(Object.keys(current.data).length, 1);
});

test('BTC storage failures and malformed encrypted envelopes never return a share', async () => {
  const current = harness();
  const share = new Uint8Array(32);
  share[31] = 3;
  const offer = bitcoinOffer(current, share);
  const origin = 'https://beta.leakswap.com';
  const api = current.bitcoinShares();
  current.failWrites(true);
  await assert.rejects(api.storeBitcoinSwapShare(offer, 'ali', origin, share, secret), /quota/);
  assert.equal(Object.keys(current.data).length, 0);
  current.failWrites(false);
  await api.storeBitcoinSwapShare(offer, 'ali', origin, share, secret);
  const key = Object.keys(current.data)[0];
  const envelope = structuredClone(current.data[key]);
  for (const patch of [{ version: 2 }, { extra: true }, { iv: [0] }, { ciphertext: [256] }]) {
    current.data[key] = { ...envelope, ...patch };
    await assert.rejects(
      api.unlockBitcoinSwapShare(offer, 'ali', origin, offer.aliPublicKey, secret),
      /damaged/,
    );
  }
});

test('BTC custody snapshots a mutable scalar before asynchronous storage and unlocks only the original key', async () => {
  const current = harness();
  const share = new Uint8Array(32);
  share[31] = 3;
  const expected = share.slice();
  const offer = bitcoinOffer(current, share);
  const api = current.bitcoinShares();
  const pending = api.storeBitcoinSwapShare(
    offer,
    'ali',
    'https://beta.leakswap.com',
    share,
    secret,
  );
  share.fill(0);
  const saved = await pending;
  assert.equal(saved.publicKey, offer.aliPublicKey);
  assert.deepEqual(
    await api.unlockBitcoinSwapShare(
      offer,
      'ali',
      'https://beta.leakswap.com',
      saved.publicKey,
      secret,
    ),
    expected,
  );
});

for (const asa of [false, true]) {
  test(`BTC ${asa ? 'ASA' : 'ALGO'} wallet lifecycle persists authenticated invites and exact retry-safe acceptances across reload`, async () => {
    const current = harness();
    current.genesis(
      new Uint8Array(Buffer.from('SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=', 'base64')),
    );
    const share = new Uint8Array(32);
    share[31] = 3;
    const {
      chain,
      curve,
      offerId,
      createdAt,
      createdRound,
      algoGenesisHash,
      aliAlgoAddress,
      aliPublicKey,
      ...terms
    } = bitcoinOffer(current, share);
    terms.t0 = 101000;
    terms.t1 = 102000;
    terms.bitcoin = {
      network: 'signet',
      genesisHash: bitcoinHandshake.BITCOIN_GENESIS_HASHES.signet,
      signetChallenge: bitcoinHandshake.BITCOIN_DEFAULT_SIGNET_CHALLENGE,
    };
    if (asa)
      terms.escrow = {
        contract: 'asa-secp256k1',
        asset: { id: '10458941', amount: '1000001', decimals: 6 },
        feePolicy: 'asa-0.5%-if-eligible',
        reservePolicy: 'return-to-ali',
      };
    const origin = 'https://beta.leakswap.com';
    await assert.rejects(
      current.api.createBitcoinSwapInvite({ ...terms, t0: 100010 }, secret, origin),
      /timing policy/,
    );
    assert.equal(Object.keys(current.data).length, 0);
    const bitcoinWallets = current.modules['../bitcoin/wallet/walletVault'];
    bitcoinWallets.listBitcoinWallets = async () => ({ activeWalletId: null });
    const invite = await current.api.createBitcoinSwapInvite(terms, secret, origin);
    bitcoinHandshake.verifyBitcoinHandshake(invite.offer);
    assert.equal('link' in invite, false);
    const inviteRecords = Object.keys(current.data).sort();
    await assert.rejects(
      current.api.acceptBitcoinSwapInvite(invite.capsule, secret, origin),
      /does not match the active counterparty and network/,
    );
    assert.deepEqual(Object.keys(current.data).sort(), inviteRecords);
    current.select(1);
    const records = Object.keys(current.data).sort();
    await assert.rejects(
      current.api.acceptBitcoinSwapInvite(invite.capsule, secret, origin),
      /BTC holders need a Bitcoin wallet/,
    );
    assert.deepEqual(Object.keys(current.data).sort(), records);
    bitcoinWallets.listBitcoinWallets = async () => ({ activeWalletId: 1 });
    await assert.rejects(
      current.api.acceptBitcoinSwapInvite(invite.capsule, secret, origin),
      /Select a Bitcoin signet wallet/,
    );
    assert.deepEqual(Object.keys(current.data).sort(), records);
    bitcoinWallets.loadBitcoinWallet = async () => ({
      id: 1,
      network: 'signet',
      address: 'owned-bitcoin-address',
    });
    const accepted = await Promise.all([
      current.api.acceptBitcoinSwapInvite(invite.capsule, secret, origin),
      current.api.acceptBitcoinSwapInvite(invite.capsule, secret, origin),
    ]);
    assert.equal(accepted[0].capsule, accepted[1].capsule);
    await assert.rejects(
      current.api.acceptBitcoinSwapInvite(invite.capsule, secret, 'https://app.leakswap.com'),
      /origin/,
    );
    bitcoinHandshake.verifyBitcoinSwapAgreement({
      offer: accepted[0].offer,
      acceptance: accepted[0].acceptance,
    });
    current.reload();
    assert.equal(
      (await current.api.loadAcceptedBitcoinSwap(invite.offerDigest, secret, origin)).acceptance
        .signature,
      accepted[0].acceptance.signature,
    );
    await assert.rejects(
      current.api.loadAcceptedBitcoinSwap(invite.offerDigest, secret, 'https://app.leakswap.com'),
      /origin|context/,
    );
    current.select(2);
    const competing = await current.api.acceptBitcoinSwapInvite(invite.capsule, secret, origin);
    current.select(0);
    const confirmations = await Promise.allSettled([
      current.api.confirmBitcoinSwapAcceptance(accepted[0].capsule, secret, origin),
      current.api.confirmBitcoinSwapAcceptance(competing.capsule, secret, origin),
    ]);
    assert.equal(confirmations[0].status, 'fulfilled');
    assert.equal(confirmations[1].status, 'rejected');
    assert.match(confirmations[1].reason.message, /different accepted counterparty/);
    current.reload();
    bitcoinHandshake.verifyBitcoinSwapAgreement(
      await current.api.loadAcceptedBitcoinSwap(invite.offerDigest, secret, origin),
    );
    current.select(1);
    current.genesis(new Uint8Array(32).fill(10));
    await assert.rejects(
      current.api.loadAcceptedBitcoinSwap(invite.offerDigest, secret, origin),
      /active identity/,
    );
    assert.equal(
      Object.keys(current.data).filter((key) => key.startsWith('leakswapBitcoinShare:')).length,
      3,
    );
    assert.equal(
      Object.keys(current.data).filter((key) => key.startsWith('leakswapShare:')).length,
      0,
    );
    assert.equal(current.metaWrites, 0);
  });
}

test('ASA invite and acceptance preserve authenticated beta terms and dedicated shares', async () => {
  const current = harness();
  current.network('mainnet');
  current.genesis(
    new Uint8Array(Buffer.from('wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=', 'base64')),
  );
  const { algoAmount, ...common } = terms();
  const asa = {
    ...common,
    contract: 'asa',
    asset: { id: '31566704', amount: '123456789', decimals: 6 },
    feePolicy: 'asa-0.5%-if-eligible',
    reservePolicy: 'return-to-ali',
  };
  for (const invalid of [
    { ...asa, feePolicy: 'none' },
    { ...asa, reservePolicy: 'return-to-xin' },
    { ...asa, algoAmount: '1000000' },
    { ...asa, asset: { ...asa.asset, decimals: 5 } },
    { ...asa, asset: { ...asa.asset, id: '10458941' } },
    { ...asa, asset: { ...asa.asset, amount: '0' } },
  ])
    await assert.rejects(current.api.createSwapInvite(invalid, secret, 'https://app.leakswap.com'));
  assert.equal(Object.keys(current.data).length, 0);
  const invite = await current.api.createSwapInvite(asa, secret, 'https://app.leakswap.com');
  assert.equal(invite.offer.payload.contract, 'asa');
  assert.equal('version' in invite.offer.payload, false);
  assert.equal(invite.offer.payload.asset.id, '31566704');
  assert.match(invite.link, /v1\.invite\./);
  current.select(1);
  const accepted = await current.api.acceptSwapInvite(
    invite.link,
    secret,
    undefined,
    'https://app.leakswap.com',
  );
  assert.equal(accepted.acceptance.payload.contract, 'asa');
  assert.equal('version' in accepted.acceptance.payload, false);
  assert.match(accepted.link, /v1\.accept\./);
  await agreement.verifySwapAgreement(
    accepted,
    current.accounts[0].addr.publicKey,
    current.accounts[1].addr.publicKey,
  );
  current.select(0);
  await current.api.confirmSwapAcceptance(accepted.link, secret);
  const saved = await current.api.loadAcceptedSwap(invite.offerDigest, secret);
  assert.equal(saved.offer.payload.asset.amount, '123456789');
  assert.equal(current.metaWrites, 0);
});

const terms = () => {
  const now = 100000;
  return {
    deadlineUnit: 'round',
    algoAmount: '10000000',
    xmrAmount: '1000000000000',
    t0: now + 2500,
    t1: now + 5000,
  };
};

test('wallet refuses unsafe new invites and authenticated counterparty offers before storing a share', async () => {
  const vault = harness();
  const { deadlineUnit, ...legacy } = terms();
  await assert.rejects(vault.api.createSwapInvite(legacy, secret), /Invalid swap invite terms/);
  const now = 100000;
  for (const unsafe of [
    { ...terms(), t0: now + 60 },
    { ...terms(), t1: terms().t0 + 60 },
  ]) {
    await assert.rejects(vault.api.createSwapInvite(unsafe, secret), /60 minutes/);
  }
  assert.equal((await vault.shares.listSwapShares(secret)).length, 0);
  const invite = await vault.api.createSwapInvite(terms(), secret);
  vault.select(1);
  const {
    deadlineUnit: ignoredUnit,
    createdRound: ignoredRound,
    ...legacyOffer
  } = invite.offer.payload;
  legacyOffer.t0 = legacyOffer.createdAt + 7500;
  legacyOffer.t1 = legacyOffer.t0 + 7500;
  const legacyBytes = new TextEncoder().encode(
    JSON.stringify({ domain: 'LeakSwap/Offer/v1', payload: legacyOffer }),
  );
  const legacySigned = {
    kind: 'invite',
    payload: legacyOffer,
    signature: Buffer.from(ed25519.sign(legacyBytes, vault.accounts[0].sk.slice(0, 32))).toString(
      'hex',
    ),
  };
  const body = `v1.invite.${Buffer.from(JSON.stringify(legacySigned)).toString('base64url')}`;
  const checksum = Buffer.from(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body)),
  ).toString('hex');
  await assert.rejects(
    vault.api.acceptSwapInvite(`https://app.leakswap.com/swap#invite=${body}.${checksum}`, secret),
    /Legacy timestamp/,
  );
  for (const [payload, expected] of [
    [{ ...invite.offer.payload, t0: now + 1199 }, /60 minutes.*deposit deadline/],
    [{ ...invite.offer.payload, t1: invite.offer.payload.t0 + 1199 }, /claim window.*60 minutes/],
  ]) {
    const signed = {
      kind: 'invite',
      payload,
      signature: Buffer.from(
        ed25519.sign(
          handshake.handshakeSigningBytes('invite', payload),
          vault.accounts[0].sk.slice(0, 32),
        ),
      ).toString('hex'),
    };
    await assert.rejects(
      vault.api.acceptSwapInvite(
        await handshake.buildHandshakeUrl('https://app.leakswap.com', signed),
        secret,
      ),
      expected,
    );
  }
  assert.equal((await vault.shares.listSwapShares(secret)).length, 1);
});

test('beta invite and acceptance links keep the requesting origin without changing signed terms', async () => {
  const vault = harness();
  const origin = 'https://beta.leakswap.com';
  const invite = await vault.api.createSwapInvite(terms(), secret, origin);
  assert.equal(new URL(invite.link).origin, origin);
  vault.select(1);
  const accepted = await vault.api.acceptSwapInvite(invite.link, secret, undefined, origin);
  assert.equal(new URL(accepted.link).origin, origin);
  const retried = await vault.api.acceptSwapInvite(invite.link, secret, undefined, origin);
  assert.equal(new URL(retried.link).origin, origin);
  assert.equal(
    retried.acceptance.payload.xinPublicSpendKey,
    accepted.acceptance.payload.xinPublicSpendKey,
  );
  vault.select(0);
  await vault.api.confirmSwapAcceptance(accepted.link, secret);
  vault.reload();
  assert.equal(
    (await vault.api.loadAcceptedSwap(invite.offerDigest, secret)).offer.payload.offerId,
    invite.offer.payload.offerId,
  );
  await assert.rejects(
    vault.api.createSwapInvite(terms(), secret, 'https://evil.example'),
    /origin/,
  );
});

test('approved invite persists encrypted fresh shares without changing normal wallets or exposing spend keys', async () => {
  const vault = harness();
  const before = await vault.wallets.getMoneroWalletState();
  const first = await vault.api.createSwapInvite(terms(), secret);
  assert.equal(first.offer.payload.deadlineUnit, 'round');
  assert.equal(first.offer.payload.createdRound, 100000);
  const second = await vault.api.createSwapInvite(terms(), secret);
  assert.notEqual(first.offer.payload.aliPublicSpendKey, vault.funding.publicSpendKey);
  assert.notEqual(first.offer.payload.aliPrivateViewKey, vault.funding.privateViewKey);
  assert.notEqual(first.offer.payload.aliPublicSpendKey, second.offer.payload.aliPublicSpendKey);
  assert.deepEqual(await vault.wallets.getMoneroWalletState(), before);
  assert.equal(vault.metaWrites, 0);
  assert.equal(Object.keys(vault.data).filter((key) => key.startsWith('leakswapShare:')).length, 2);
  const inventory = await vault.shares.listSwapShares(secret);
  assert.equal(inventory.length, 2);
  assert.ok(inventory.every((share) => share.walletId < 0));
  assert.ok(!JSON.stringify(inventory).includes('privateSpendKey'));
  assert.ok(!JSON.stringify(first).includes('privateSpendKey'));
  const id = inventory.find((share) => share.digest === first.offerDigest).walletId;
  vault.reload();
  const material = await vault.wallets.unlockMoneroWallet(secret, 0, id);
  assert.equal(material.publicSpendKey, first.offer.payload.aliPublicSpendKey);
  assert.ok(!JSON.stringify(vault.data).includes(material.privateSpendKey));
  assert.equal(vault.metaWrites, 0);
});

test('portable backup restores an actual accepted agreement and exact random share in a fresh store', async () => {
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { locks: { request: async (_name, action) => action() } },
  });
  const vault = harness();
  const invite = await vault.api.createSwapInvite(terms(), secret);
  vault.select(1);
  const accepted = await vault.api.acceptSwapInvite(invite.link, secret);
  vault.select(0);
  await vault.api.confirmSwapAcceptance(accepted.link, secret);
  const id = await vault.api.resolveSwapWalletId(invite.offerDigest, secret);
  const original = await vault.wallets.unlockMoneroWallet(secret, 0, id);
  const text = await exportSwapBackup(vault.storage, secret, 'external-backup-password');
  const fresh = {};
  await restoreSwapBackup(
    { get: async () => fresh, set: async (items) => Object.assign(fresh, items) },
    text,
    'external-backup-password',
    'new-wallet-password',
  );
  for (const key of Object.keys(vault.data)) delete vault.data[key];
  Object.assign(vault.data, fresh);
  vault.password('new-wallet-password');
  vault.reload();
  assert.equal(await vault.api.resolveSwapWalletId(invite.offerDigest, 'new-wallet-password'), id);
  const restored = await vault.wallets.unlockMoneroWallet('new-wallet-password', 0, id);
  assert.equal(restored.privateSpendKey, original.privateSpendKey);
  assert.equal(restored.publicSpendKey, invite.offer.payload.aliPublicSpendKey);
  assert.equal(
    (await vault.api.loadAcceptedSwap(invite.offerDigest, 'new-wallet-password')).acceptance
      .signature,
    accepted.acceptance.signature,
  );
});

test('portable BTC backup restores both owned scalars and an accepted agreement under a new wallet password', async () => {
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { locks: { request: async (_name, action) => action() } },
  });
  const vault = harness();
  const placeholder = new Uint8Array(32);
  placeholder[31] = 3;
  const {
    chain,
    curve,
    offerId,
    createdAt,
    createdRound,
    algoGenesisHash,
    aliAlgoAddress,
    aliPublicKey,
    ...inviteTerms
  } = bitcoinOffer(vault, placeholder);
  inviteTerms.t0 = 101000;
  inviteTerms.t1 = 102000;
  const origin = 'https://beta.leakswap.com';
  const invite = await vault.api.createBitcoinSwapInvite(inviteTerms, secret, origin);
  const ali = await vault
    .bitcoinShares()
    .unlockBitcoinSwapShare(
      invite.offer.payload,
      'ali',
      origin,
      invite.offer.payload.aliPublicKey,
      secret,
    );
  vault.select(1);
  const accepted = await vault.api.acceptBitcoinSwapInvite(invite.capsule, secret, origin);
  const xin = await vault
    .bitcoinShares()
    .unlockBitcoinSwapShare(
      invite.offer.payload,
      'xin',
      origin,
      accepted.acceptance.payload.xinPublicKey,
      secret,
    );
  vault.select(0);
  await vault.api.confirmBitcoinSwapAcceptance(accepted.capsule, secret, origin);
  const text = await exportSwapBackup(vault.storage, secret, 'external-backup-password');
  const fresh = {};
  await restoreSwapBackup(
    { get: async () => fresh, set: async (items) => Object.assign(fresh, items) },
    text,
    'external-backup-password',
    'new-wallet-password',
  );
  for (const key of Object.keys(vault.data)) delete vault.data[key];
  Object.assign(vault.data, fresh);
  vault.password('new-wallet-password');
  vault.reload();
  for (const [index, role, publicKey, expected] of [
    [0, 'ali', invite.offer.payload.aliPublicKey, ali],
    [1, 'xin', accepted.acceptance.payload.xinPublicKey, xin],
  ]) {
    vault.select(index);
    const agreement = await vault.api.loadAcceptedBitcoinSwap(
      invite.offerDigest,
      'new-wallet-password',
      origin,
    );
    bitcoinHandshake.verifyBitcoinSwapAgreement(agreement);
    assert.equal(agreement.acceptance.signature, accepted.acceptance.signature);
    const restored = await vault
      .bitcoinShares()
      .unlockBitcoinSwapShare(invite.offer.payload, role, origin, publicKey, 'new-wallet-password');
    assert.deepEqual(restored, expected);
    restored.fill(0);
    await assert.rejects(
      vault
        .bitcoinShares()
        .unlockBitcoinSwapShare(invite.offer.payload, role, origin, publicKey, secret),
    );
  }
  ali.fill(0);
  xin.fill(0);
});

test('accept retries and concurrent accepts reuse the persisted share, then confirm and reload resolve exact shares', async () => {
  const vault = harness();
  const invite = await vault.api.createSwapInvite(terms(), secret);
  vault.select(1);
  const accepted = await vault.api.acceptSwapInvite(invite.link, secret);
  vault.reload();
  const retry = await vault.api.acceptSwapInvite(invite.link, secret);
  const concurrent = await Promise.all([
    vault.api.acceptSwapInvite(invite.link, secret),
    vault.api.acceptSwapInvite(invite.link, secret),
  ]);
  assert.equal(JSON.stringify(retry.acceptance), JSON.stringify(accepted.acceptance));
  for (const result of concurrent)
    assert.equal(JSON.stringify(result.acceptance), JSON.stringify(accepted.acceptance));
  assert.equal((await vault.shares.listSwapShares(secret)).length, 2);
  const xinId = await vault.api.resolveSwapWalletId(invite.offerDigest, secret);
  assert.ok(xinId < 0);
  assert.equal(
    (await vault.wallets.unlockMoneroWallet(secret, 0, xinId)).publicSpendKey,
    accepted.acceptance.payload.xinPublicSpendKey,
  );
  await assert.rejects(vault.api.resolveSwapWalletId(invite.offerDigest, secret, 1), /conflicts/);
  await assert.rejects(
    vault.api.resolveSwapWalletId(undefined, secret, xinId),
    /digest is required/,
  );
  vault.select(0);
  await vault.api.confirmSwapAcceptance(accepted.link, secret);
  vault.reload();
  const aliId = await vault.api.resolveSwapWalletId(invite.offerDigest, secret);
  assert.notEqual(aliId, xinId);
  const owner = await vault.wallets.unlockMoneroWallet(secret, 0, aliId);
  const combined = monero.computeCombinedAddressWithPrivateAndPublic(
    owner.privateSpendKey,
    owner.privateViewKey,
    accepted.acceptance.payload.xinPrivateViewKey,
    accepted.acceptance.payload.xinPublicSpendKey,
    0,
  );
  const context = {
    version: 1,
    walletId: aliId,
    network: 'regtest',
    combinedAddress: combined.combinedAddress,
    counterpartyPrivateViewKey: accepted.acceptance.payload.xinPrivateViewKey,
    counterpartyPublicSpendKey: accepted.acceptance.payload.xinPublicSpendKey,
    restoreHeight: 123,
  };
  await vault.wallets.saveMoneroCombinedContext(context, secret);
  const saved = await vault.wallets.loadMoneroCombinedContext(context, secret);
  const ownContexts = await vault.wallets.listMoneroCombinedContexts(1, 'regtest', secret);
  assert.equal(ownContexts.length, 1);
  vault.select(1);
  const xinMaterial = await vault.wallets.unlockMoneroWallet(secret, 0, xinId);
  assert.equal(
    recoverCombinedWallet(owner, xinMaterial.privateSpendKey, saved, 0).address,
    combined.combinedAddress,
  );
  assert.equal(vault.metaWrites, 0);
});

test('share unlock rejects other accounts, networks, genesis and passwords; no wrong-account contexts appear', async () => {
  const vault = harness();
  await vault.api.createSwapInvite(terms(), secret);
  const [share] = await vault.shares.listSwapShares(secret);
  vault.select(2);
  await assert.rejects(
    vault.wallets.unlockMoneroWallet(secret, 0, share.walletId),
    /identity and networks/,
  );
  assert.equal((await vault.shares.listCurrentSwapShares(secret)).length, 0);
  vault.select(0);
  vault.network('mainnet');
  await assert.rejects(
    vault.wallets.unlockMoneroWallet(secret, 0, share.walletId),
    /identity and networks/,
  );
  vault.network('regtest');
  vault.genesis(new Uint8Array(32).fill(8));
  await assert.rejects(
    vault.wallets.unlockMoneroWallet(secret, 0, share.walletId),
    /identity and networks/,
  );
  await assert.rejects(vault.shares.unlockSwapShare(share.walletId, 'wrong-password'));
  assert.equal(vault.metaWrites, 0);
});

test('storage failure prevents returning an invite or acceptance link', async () => {
  const vault = harness();
  vault.failWrites(true);
  await assert.rejects(vault.api.createSwapInvite(terms(), secret), /quota/);
  vault.failWrites(false);
  const invite = await vault.api.createSwapInvite(terms(), secret);
  vault.select(1);
  vault.failWrites(true);
  await assert.rejects(vault.api.acceptSwapInvite(invite.link, secret), /quota/);
  vault.failWrites(false);
  assert.equal((await vault.shares.listSwapShares(secret)).length, 1);
});

test('agreement loading cannot access a normal wallet instead of a dedicated share', async () => {
  const vault = harness();
  const offerPayload = handshake.canonicalOffer({
    ...terms(),
    createdRound: 100000,
    offerId: '12'.repeat(16),
    createdAt: Math.floor(Date.now() / 1000),
    algoGenesisHash: Buffer.from(new Uint8Array(32).fill(9)).toString('base64'),
    moneroNetwork: 'regtest',
    aliAlgoAddress: vault.accounts[0].addr.toString(),
    aliPublicSpendKey: vault.funding.publicSpendKey,
    aliPrivateViewKey: vault.funding.privateViewKey,
  });
  const offer = {
    kind: 'invite',
    payload: offerPayload,
    signature: Buffer.from(
      ed25519.sign(
        handshake.handshakeSigningBytes('invite', offerPayload),
        vault.accounts[0].sk.slice(0, 32),
      ),
    ).toString('hex'),
  };
  const digest = await handshake.offerDigest(offerPayload);
  const other = monero.generateMoneroKeyMaterial();
  const acceptPayload = {
    offerDigest: digest,
    xinAlgoAddress: vault.accounts[1].addr.toString(),
    xinPublicSpendKey: other.publicSpendKey,
    xinPrivateViewKey: other.privateViewKey,
  };
  const acceptance = {
    kind: 'accept',
    payload: acceptPayload,
    signature: Buffer.from(
      ed25519.sign(
        handshake.handshakeSigningBytes('accept', acceptPayload),
        vault.accounts[1].sk.slice(0, 32),
      ),
    ).toString('hex'),
  };
  const plaintext = new TextEncoder().encode(
    JSON.stringify({ version: 1, walletId: 1, offer, acceptance }),
  );
  const encrypted = await seedVault.encryptSeed(plaintext, secret);
  await vault.storage.set({
    [`leakswapHandshake:${offerPayload.algoGenesisHash}:${offerPayload.aliAlgoAddress}:${offerPayload.offerId}:accepted`]:
      {
        version: 1,
        ciphertext: Array.from(new Uint8Array(encrypted.encryptedSeed)),
        salt: Array.from(encrypted.salt),
        iv: Array.from(encrypted.iv),
      },
  });
  await assert.rejects(vault.api.resolveSwapWalletId(digest, secret), /Swap share is unavailable/);
  await assert.rejects(vault.api.loadAcceptedSwap(digest, secret), /Swap share is unavailable/);
  await assert.rejects(
    vault.api.resolveSwapWalletId(undefined, secret, 1),
    /agreement digest is required/,
  );
  assert.equal((await vault.shares.listSwapShares(secret)).length, 0);
  assert.equal(vault.metaWrites, 0);
});

test('share inventory has no receive/send presentation and approval discloses isolated share storage', () => {
  const panel = readFileSync(
    new URL('../entrypoints/popup/LeakSwapPanel.tsx', import.meta.url),
    'utf8',
  );
  const inventory = panel.slice(panel.indexOf('aria-label="LeakSwap key shares"'));
  assert.match(inventory, /Offer digest/);
  assert.doesNotMatch(inventory, /Receive|Send|QRCode|privateSpendKey|privateViewKey/);
  const popup = readFileSync(
    new URL('../entrypoints/popup/ExternalRequestApp.tsx', import.meta.url),
    'utf8',
  ).replace(/\s+/g, ' ');
  assert.match(popup, /creates and stores an encrypted, dedicated LeakSwap key share/);
  assert.match(popup, /normal wallet's private view key and all private spend keys stay private/);
});
