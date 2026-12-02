import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { withVerifiedAlgod } from './helpers/verifiedAlgod.mjs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { formatAtomic } from '../lib/wallet/formatAtomic.ts';
import algosdk from 'algosdk';
import { ed25519 } from '@noble/curves/ed25519.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { p2wpkh, Transaction } from '@scure/btc-signer';
import * as handshake from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import {
  getSecp256k1PublicKey,
  combineSecp256k1PublicKeys,
  leakySignSecp256k1,
  secp256k1SettlementDigest,
} from 'leakswap-utils/dist/secp256k1.js';
import * as lifecycle from '../lib/bitcoin/swapLifecycle.ts';
import * as transactions from '../lib/bitcoin/transactions.ts';
import * as seedVault from '../lib/wallet/seedVault.ts';
import * as agreementUse from '../lib/wallet/swapAgreementUse.ts';
import { bitcoinNetwork } from '../lib/bitcoin/network.ts';
import { bitcoinSwapSponsor } from '../lib/bitcoin/funding.ts';
import * as funding from '../lib/bitcoin/funding.ts';
import * as deployment from '../lib/bitcoin/deployment.ts';
import * as sharedDeployment from '../lib/swap/deployment.ts';
import { validateBitcoinProviderRequest } from '../lib/bitcoin/provider/requests.ts';

import { exportSwapBackup, restoreSwapBackup } from '../lib/wallet/swapBackup.ts';

const require = createRequire(import.meta.url);
const secret = 'fixture-only-password';
const site = 'http://127.0.0.1:5289';
const hex = (bytes) => Buffer.from(bytes).toString('hex');
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { locks: { request: async (_key, operation) => operation() } },
});

test('Bitcoin settlement rejects unsafe windows and fees before unlocking a share', async () => {
  for (const change of [{ round: 1000n }, { ready: true }, { maxFeeMicroAlgos: '7999' }]) {
    const { state, params, api, agreement } = fixture();
    state.algoAddress = agreement.offer.payload.aliAlgoAddress;
    const request = {
      ...params,
      action: 'refund',
      ...('maxFeeMicroAlgos' in change ? change : {}),
    };
    const prepared = await api.prepareBitcoinLifecycle(request, secret, site);
    const reviewed = await api.reviewBitcoinLifecycle(prepared, secret, site);
    if ('round' in change) state.round = change.round;
    if ('ready' in change) state.ready = change.ready;
    await assert.rejects(
      api.executeBitcoinContractAction(reviewed, secret, site),
      /safety window|fee exceeds/,
    );
    assert.equal(state.shareUnlocks, 0);
    assert.equal(state.algoSignatures, 0);
    assert.equal(state.simulations, 0);
  }
});

test('Bitcoin settlement outside its window is refused at review, before node queries or a share unlock', async () => {
  for (const [action, ready, holder] of [
    ['claim', false, 'xin'],
    ['refund', true, 'ali'],
    ['punish', false, 'ali'],
  ]) {
    const { state, params, api, agreement } = fixture();
    state.ready = ready;
    state.algoAddress =
      holder === 'ali'
        ? agreement.offer.payload.aliAlgoAddress
        : agreement.acceptance.payload.xinAlgoAddress;
    const prepared = await api.prepareBitcoinLifecycle({ ...params, action }, secret, site);
    await assert.rejects(
      api.reviewBitcoinLifecycle(prepared, secret, site),
      /outside the agreed readiness or safety window/,
      action,
    );
    assert.equal(state.shareUnlocks, 0);
    assert.equal(state.algoSignatures, 0);
    assert.equal(state.simulations, 0);
  }
});

test('Bitcoin lifecycle provider accepts only action-scoped identifiers and fee policy', () => {
  const params = {
    agreementDigest: 'ab'.repeat(32),
    appId: '123',
    action: 'deposit',
    feeRate: '2',
    maxFeeMicroAlgos: '10000',
    maxFeeSatoshis: '1000',
  };
  assert.doesNotThrow(() => validateBitcoinProviderRequest('manageBitcoinSwap', params));
  assert.doesNotThrow(() =>
    validateBitcoinProviderRequest('manageBitcoinSwap', {
      ...params,
      feeRate: 'auto',
      maxFeeSatoshis: 'auto',
    }),
  );
  assert.doesNotThrow(() =>
    validateBitcoinProviderRequest('manageBitcoinSwap', {
      ...params,
      action: 'recover',
      retain: true,
    }),
  );
  for (const change of [
    { retain: true },
    { action: 'recover', retain: false },
    { action: 'recover', retain: 'true' },
  ])
    assert.throws(() =>
      validateBitcoinProviderRequest('manageBitcoinSwap', { ...params, ...change }),
    );
  for (const field of [
    'recipient',
    'address',
    'satoshis',
    'amount',
    'transactions',
    'privateKey',
    'origin',
    'endpoint',
  ])
    assert.throws(() =>
      validateBitcoinProviderRequest('manageBitcoinSwap', { ...params, [field]: 'hostile' }),
    );
  for (const change of [
    { appId: 123 },
    { feeRate: 2 },
    { action: 'xmr-btc' },
    { maxFeeSatoshis: '-1' },
    { maxFeeMicroAlgos: '1000001' },
    { appId: '18446744073709551616' },
    { settlementTxId: 'A'.repeat(52) },
  ])
    assert.throws(() =>
      validateBitcoinProviderRequest('manageBitcoinSwap', { ...params, ...change }),
    );
  assert.doesNotThrow(() =>
    validateBitcoinProviderRequest('manageBitcoinSwap', {
      ...params,
      action: 'recover',
      settlementTxId: 'A'.repeat(52),
    }),
  );
});

test('Bitcoin deployment review enforces exact native and ASA creator budgets without signing or querying BTC', async () => {
  for (const asa of [false, true]) {
    const { state, params, agreement, load } = fixture({ asa, fundingMode: true });
    const api = load('deploySwap');
    const request = { agreementDigest: params.agreementDigest, maxFeeMicroAlgos: '8000' };
    state.aliAlgoAmount = 100000n + 8000n + (asa ? 571000n : 385500n);
    const holder = state.algoAddress;
    state.algoAddress = algosdk.generateAccount().addr.toString();
    await assert.rejects(
      api.prepareSwapDeployment(request, secret, site),
      new RegExp(`Only the agreed ${asa ? 'ASA' : 'ALGO'} holder may deploy`),
    );
    state.algoAddress = holder;
    const prepared = await api.prepareSwapDeployment(request, secret, site);
    assert.equal(prepared.reserved, false);
    assert.equal(algosdk.decodeUnsignedTransaction(prepared.unsigned).fee, 8000n);
    assert.equal(prepared.terms.ali, agreement.offer.payload.aliAlgoAddress);
    if (asa)
      await assert.rejects(
        api.deploySwap(prepared, secret, site),
        /ASA\/BTC deployment is not supported/,
      );
    state.aliAlgoAmount--;
    await assert.rejects(
      api.prepareSwapDeployment(request, secret, site),
      /creator minimum balance/,
    );
    await assert.rejects(api.deploySwap(prepared, secret, site), /creator minimum balance/);
    assert.equal(state.algoSignatures, 0);
    assert.equal(state.simulations, 0);
    assert.equal(state.shareUnlocks, 0);
    assert.equal(state.algoBroadcasts.length, 0);
    assert.deepEqual(state.queries, []);
    assert.deepEqual(state.data, {});
  }
});

test('confirmed native and ASA deployment receipts reopen after expiry without reserving another creator balance', async () => {
  for (const asa of [false, true]) {
    const { state, params, agreement, ali, load } = fixture({ asa, fundingMode: true });
    const api = load('deploySwap');
    const request = { agreementDigest: params.agreementDigest, maxFeeMicroAlgos: '8000' };
    const prepared = await api.prepareSwapDeployment(request, secret, site);
    const transaction = algosdk.decodeUnsignedTransaction(prepared.unsigned);
    const record = {
      version: 1,
      agreementDigest: params.agreementDigest,
      algoGenesisHash: agreement.offer.payload.algoGenesisHash,
      algoAddress: ali.addr.toString(),
      origin: site,
      unsigned: Buffer.from(prepared.unsigned).toString('base64'),
      signed: Buffer.from(transaction.signTxn(ali.sk)).toString('base64'),
    };
    const encrypted = await seedVault.encryptSeed(
      new TextEncoder().encode(JSON.stringify(record)),
      secret,
    );
    state.data[`leakswapBitcoinDeployment:${record.algoGenesisHash}:${record.agreementDigest}`] = {
      version: 1,
      ciphertext: Array.from(new Uint8Array(encrypted.encryptedSeed)),
      salt: Array.from(encrypted.salt),
      iv: Array.from(encrypted.iv),
    };
    state.pending.set(transaction.txID(), {
      confirmedRound: transaction.firstValid,
      applicationIndex: 123n,
      txn: { txn: transaction },
    });
    state.round = 5000n;
    state.aliAlgoAmount = 0n;
    state.assetAmount = 0n;
    state.appDeleted = true;
    const reopened = await load('deploySwap').prepareSwapDeployment(request, secret, site);
    assert.equal(reopened.reserved, true);
    assert.equal(hex(reopened.unsigned), hex(prepared.unsigned));
    const receipt = await load('deploySwap').deploySwap(reopened, secret, site);
    assert.equal(receipt.appId, '123');
    assert.equal(receipt.deploymentTxId, transaction.txID());
    assert.equal(state.algoSignatures, 0);
    assert.equal(state.simulations, 0);
    assert.equal(state.algoBroadcasts.length, 0);
  }
});

test('ASA deployment rejects unavailable or changed metadata and holdings before review or submission', async () => {
  for (const change of [
    { assetIndex: 31566704n },
    { assetMissing: true },
    { assetDecimals: 5 },
    { assetDefaultFrozen: true },
    { aliOptedIn: false },
    { assetFrozen: true },
    { assetAmount: 999999n },
  ]) {
    const { state, params, load } = fixture({ asa: true, fundingMode: true });
    const api = load('deploySwap');
    const request = { agreementDigest: params.agreementDigest, maxFeeMicroAlgos: '8000' };
    const prepared = await api.prepareSwapDeployment(request, secret, site);
    Object.assign(state, change);
    await assert.rejects(
      api.prepareSwapDeployment(request, secret, site),
      /ASA parameters or holder balance/,
    );
    await assert.rejects(
      api.deploySwap(prepared, secret, site),
      /ASA parameters or holder balance/,
    );
    assert.equal(state.algoSignatures, 0);
    assert.equal(state.simulations, 0);
    assert.equal(state.shareUnlocks, 0);
    assert.equal(state.algoBroadcasts.length, 0);
    assert.deepEqual(state.data, {});
  }
});

test('Bitcoin deployment rechecks its creator budget after simulation before reserving or signing', async () => {
  const { state, params, load } = fixture({ fundingMode: true });
  const api = load('deploySwap');
  const request = { agreementDigest: params.agreementDigest, maxFeeMicroAlgos: '8000' };
  const prepared = await api.prepareSwapDeployment(request, secret, site);
  state.afterSimulation = () => {
    state.aliAlgoAmount = 100000n;
  };
  await assert.rejects(api.deploySwap(prepared, secret, site), /creator minimum balance/);
  assert.equal(state.simulations, 1);
  assert.equal(state.algoSignatures, 0);
  assert.equal(state.algoBroadcasts.length, 0);
  assert.deepEqual(state.data, {});
});

test('Bitcoin deployment approval shows agreement-bound ASA facts and artifact-specific creator reserve', async () => {
  const exports = {};
  const compiled = ts.transpileModule(
    readFileSync(new URL('../entrypoints/popup/DeploymentReview.tsx', import.meta.url), 'utf8'),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    },
  ).outputText;
  runInNewContext(compiled, {
    exports,
    require: (name) =>
      name === '../../lib/wallet/formatAtomic'
        ? { formatAtomic }
        : name === '../../lib/swap/deployment'
          ? sharedDeployment
          : require(name),
  });
  for (const asa of [false, true]) {
    const { params, load } = fixture({ asa, fundingMode: true });
    const request = { agreementDigest: params.agreementDigest, maxFeeMicroAlgos: '8000' };
    const prepared = await load('deploySwap').prepareSwapDeployment(request, secret, site);
    const html = renderToStaticMarkup(
      createElement(exports.default, { params: request, prepared }),
    );
    assert.match(
      html,
      asa
        ? /Creator minimum balance<\/dt><dd>0\.571 ALGO/
        : /Creator minimum balance<\/dt><dd>0\.3855 ALGO/,
    );
    if (asa) {
      assert.match(html, /ASA ID<\/dt><dd>10458941/);
      assert.match(html, /Agreed ASA quantity<\/dt><dd>1 ASA/);
      assert.doesNotMatch(html, /Agreed ALGO amount|native ALGO\/BTC/);
    } else assert.match(html, /Agreed ALGO amount<\/dt><dd>1 ALGO/);
  }
});

function fixture({ asa = false, fundingMode = false } = {}) {
  const ali = algosdk.generateAccount();
  const xin = algosdk.generateAccount();
  const aliShare = Uint8Array.from([...new Uint8Array(31), 3]);
  const xinShare = Uint8Array.from([...new Uint8Array(31), 4]);
  const genesis = asa
    ? Uint8Array.from(Buffer.from('SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=', 'base64'))
    : new Uint8Array(32).fill(9);
  const offer = handshake.canonicalBitcoinOffer({
    chain: 'bitcoin',
    curve: 'secp256k1',
    offerId: 'ab'.repeat(16),
    createdAt: 100,
    createdRound: 100,
    deadlineUnit: 'round',
    algoGenesisHash: Buffer.from(genesis).toString('base64'),
    bitcoin: {
      network: asa ? 'signet' : 'regtest',
      genesisHash: asa
        ? handshake.BITCOIN_GENESIS_HASHES.signet
        : handshake.BITCOIN_GENESIS_HASHES.regtest,
      signetChallenge: asa ? handshake.BITCOIN_DEFAULT_SIGNET_CHALLENGE : '',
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
    policy: { confirmations: 6, fundingSafetyRounds: 100, claimSafetyRounds: 100 },
    aliAlgoAddress: ali.addr.toString(),
    aliPublicKey: hex(getSecp256k1PublicKey(aliShare)),
  });
  const sign = (kind, payload, share, account) => {
    const possessionProof = handshake.createBitcoinKeyProof(
      handshake.bitcoinProofContext(kind, payload),
      share,
    );
    return {
      kind,
      payload,
      possessionProof,
      signature: hex(
        ed25519.sign(
          handshake.bitcoinHandshakeSigningBytes(kind, payload, possessionProof),
          account.sk.slice(0, 32),
        ),
      ),
    };
  };
  const agreement = {
    offer: sign('bitcoin-invite', offer, aliShare, ali),
    acceptance: sign(
      'bitcoin-accept',
      {
        chain: 'bitcoin',
        curve: 'secp256k1',
        offerDigest: handshake.bitcoinOfferDigest(offer),
        xinAlgoAddress: xin.addr.toString(),
        xinPublicKey: hex(getSecp256k1PublicKey(xinShare)),
        fundingScript: handshake.bitcoinFundingScript(
          hex(
            combineSecp256k1PublicKeys(
              getSecp256k1PublicKey(aliShare),
              getSecp256k1PublicKey(xinShare),
            ),
          ),
        ),
      },
      xinShare,
      xin,
    ),
  };
  const deposit = lifecycle.bitcoinSwapDeposit(agreement);
  const privateKey = Uint8Array.from([...new Uint8Array(31), 9]);
  const owner = p2wpkh(secp256k1.getPublicKey(privateKey, true), bitcoinNetwork(deposit.network));
  const wallet = {
    id: 1,
    network: deposit.network.network,
    account: 0,
    address: owner.address,
    derivationPath: "m/84'/1'/0'/0/0",
    createdAt: 'fixture',
  };
  const previous = new Transaction();
  previous.addInput({ txid: '12'.repeat(32), index: 0 });
  previous.addOutput({ script: owner.script, amount: 2000000n });
  const source = {
    network: deposit.network,
    address: owner.address,
    height: 200,
    blockHash: '34'.repeat(32),
    outputs: [
      {
        txid: previous.id,
        index: 0,
        amount: 2000000n,
        blockHeight: 100,
        previousTransaction: previous.unsignedTx,
      },
    ],
  };
  const destination = { ...source, address: deposit.address, outputs: [] };
  const params = {
    agreementDigest: handshake.bitcoinOfferDigest(offer),
    appId: '123',
    action: 'deposit',
    maxFeeSatoshis: '1000',
    feeRate: '2',
    maxFeeMicroAlgos: '10000',
  };
  const state = {
    round: 200n,
    ready: false,
    node: 'https://node.invalid',
    algoAddress: fundingMode ? ali.addr.toString() : xin.addr.toString(),
    amount: fundingMode ? 0n : asa ? 200000n : 1000000n,
    reserve: fundingMode ? 0n : 210000n,
    initialized: asa && !fundingMode,
    assetAmount: 1000000n,
    escrowAssetAmount: asa && !fundingMode ? 1000000n : 0n,
    aliOptedIn: true,
    xinOptedIn: true,
    xinFrozen: false,
    aliAlgoAmount: 20000000n,
    xinAlgoAmount: 210000n,
    assetFrozen: false,
    escrowFrozen: false,
    assetDecimals: 6,
    assetDefaultFrozen: false,
    failWrites: false,
    loseResponse: false,
    acceptBroadcast: true,
    settingsChanged: false,
    genesis,
    wallet,
    data: {},
    queries: [],
    broadcasts: [],
    signatures: 0,
    shareUnlocks: 0,
    algoSignatures: 0,
    simulations: 0,
    algoBroadcasts: [],
    pending: new Map(),
    blocks: new Map(),
    history: [],
    historyRounds: new Map(),
    indexerOffline: false,
    appDeleted: false,
    algoLoseResponse: false,
  };
  const browser = {
    storage: {
      local: {
        get: async (key) => structuredClone(key === null ? state.data : { [key]: state.data[key] }),
        set: async (items) => {
          if (state.failWrites) throw new Error('Storage quota');
          Object.assign(state.data, structuredClone(items));
        },
      },
    },
  };
  const client = {
    estimateFeeRate: async () => {
      state.estimateCalls = (state.estimateCalls ?? 0) + 1;
      if (state.failEstimate) throw new Error('Selected backend estimate unavailable');
      return state.estimateRate ?? 2n;
    },
    getSnapshot: async (address) => {
      state.queries.push(address);
      return structuredClone(address === deposit.address ? destination : source);
    },
    broadcast: async (raw) => {
      assert.ok(
        Object.values(state.data).some((entry) => entry.ciphertext),
        'must journal before broadcast',
      );
      state.broadcasts.push(hex(raw));
      const tx = Transaction.fromRaw(raw);
      if (state.acceptBroadcast) {
        const output = tx.getOutput(0);
        if (hex(output.script) === hex(deposit.script))
          destination.outputs = [
            { txid: tx.id, index: 0, amount: output.amount, previousTransaction: raw },
          ];
        else {
          destination.outputs = [];
          source.outputs.push({
            txid: tx.id,
            index: 0,
            amount: output.amount,
            previousTransaction: raw,
          });
        }
      }
      if (state.loseResponse) throw new Error('lost response');
      return tx.id;
    },
  };
  const modules = {
    algosdk: {
      ...algosdk,
      Indexer: function () {
        return {
          searchForTransactions() {
            const query = {
              applicationID: () => query,
              txType: () => query,
              limit: () => query,
              do: async () => {
                if (state.indexerOffline) throw new Error('indexer offline');
                return { transactions: state.history.map((id) => ({ id })) };
              },
            };
            return query;
          },
          lookupTransactionByID: (id) => ({
            do: async () => ({ transaction: { id, confirmedRound: state.historyRounds.get(id) } }),
          }),
        };
      },
      Algodv2: function () {
        return {
          getTransactionParams: () => ({
            do: async () => ({
              genesisHash: state.genesis,
              genesisID: 'localnet',
              minFee: 1000n,
              firstValid: state.round,
              lastValid: state.round + 1000n,
            }),
          }),
          status: () => ({ do: async () => ({ lastRound: state.round }) }),
          getApplicationByID: () => ({
            do: async () => {
              if (state.appDeleted) throw Object.assign(new Error('deleted'), { status: 404 });
              return {
                params: {
                  globalState: [
                    {
                      key: new TextEncoder().encode('initialized'),
                      value: { uint: state.initialized ? 1n : 0n },
                    },
                  ],
                },
              };
            },
          }),
          getAssetByID: (assetId) => ({
            do: async () => ({
              index: state.assetIndex ?? assetId,
              params: state.assetMissing
                ? undefined
                : { decimals: state.assetDecimals, defaultFrozen: state.assetDefaultFrozen },
            }),
          }),
          accountInformation: (address) => ({
            do: async () => ({
              amount:
                String(address) === algosdk.getApplicationAddress(123n).toString()
                  ? state.amount
                  : String(address) === ali.addr.toString()
                    ? state.aliAlgoAmount
                    : String(address) === xin.addr.toString()
                      ? state.xinAlgoAmount
                      : state.reserve,
              minBalance: 100000n,
              assets: !asa
                ? []
                : String(address) === ali.addr.toString() && state.aliOptedIn
                  ? [{ assetId: 10458941n, amount: state.assetAmount, isFrozen: state.assetFrozen }]
                  : String(address) === xin.addr.toString() && state.xinOptedIn
                    ? [{ assetId: 10458941n, amount: 0n, isFrozen: state.xinFrozen }]
                    : String(address) === algosdk.getApplicationAddress(123n).toString() &&
                        state.initialized
                      ? [
                          {
                            assetId: 10458941n,
                            amount: state.escrowAssetAmount,
                            isFrozen: state.escrowFrozen,
                          },
                        ]
                      : [],
            }),
          }),
          simulateTransactions: () => ({
            do: async () => {
              state.simulations++;
              state.afterSimulation?.();
              return { txnGroups: [{ failureMessage: state.simulationFailure }] };
            },
          }),
          pendingTransactionInformation: (txid) => ({
            do: async () => {
              if (!state.pending.has(txid))
                throw Object.assign(new Error('not found'), { status: 404 });
              return state.pending.get(txid);
            },
          }),
          block: (round) => ({
            do: async () => ({
              block: state.blocks.get(round) ?? {
                header: { round, genesisHash: state.genesis, genesisID: 'localnet' },
                payset: [],
              },
            }),
          }),
          sendRawTransaction: (blobs) => ({
            do: async () => {
              assert.ok(Object.values(state.data).some((entry) => entry.ciphertext));
              state.algoBroadcasts.push(blobs.map((blob) => Buffer.from(blob).toString('base64')));
              const signed = blobs.map((blob) => algosdk.decodeSignedTransaction(blob));
              state.round = signed[0].txn.firstValid;
              for (const entry of signed)
                state.pending.set(entry.txn.txID(), { confirmedRound: state.round, txn: entry });
              if (fundingMode) {
                if (signed[1].txn.applicationCall) {
                  state.initialized = true;
                  state.amount = signed[0].txn.payment.amount;
                } else {
                  if (asa) {
                    state.assetAmount -= signed[0].txn.assetTransfer.amount;
                    state.escrowAssetAmount += signed[0].txn.assetTransfer.amount;
                  } else state.amount = signed[0].txn.payment.amount;
                  state.reserve = signed[1].txn.payment.amount;
                }
              } else if (
                signed.at(-1).txn.applicationCall.onComplete ===
                algosdk.OnApplicationComplete.DeleteApplicationOC
              )
                state.appDeleted = true;
              else state.ready = true;
              if (state.algoLoseResponse) throw new Error('lost Algorand response');
              return { txid: signed.at(-1).txn.txID() };
            },
          }),
        };
      },
    },
    'wxt/browser': { browser },
    '../../network/networkStore': {
      getNetworkSettings: async () => ({
        algorand: {
          network: 'localnet',
          algod: { server: state.settingsChanged ? 'changed' : 'same' },
          indexer: {},
        },
      }),
    },
    '../../network/chainIdentity': { verifyAlgorandGenesis: () => {} },
    '../../provider/connectionApproval': {
      assertConnectionAccounts: async (origin) => assert.equal(origin, site),
    },
    '../../provider/swapOrigin': { swapOrigin: (origin) => origin },
    '../../provider/base64': {
      bytesToBase64: (bytes) => Buffer.from(bytes).toString('base64'),
      base64ToBytes: (value) => new Uint8Array(Buffer.from(value, 'base64')),
    },
    '../../algorand/wallet/algoWallet': {
      deriveActiveSeedAlgoAddressAtIndex: async () => ({ algoAddress: state.algoAddress }),
      signRawTransactions: async (_secret, _index, unsigned) => {
        state.algoSignatures++;
        return unsigned.map((value) =>
          algosdk
            .decodeUnsignedTransaction(value)
            .signTxn(state.algoAddress === ali.addr.toString() ? ali.sk : xin.sk),
        );
      },
    },
    '../../wallet/bitcoinSwapShareVault': {
      unlockBitcoinSwapShare: async (_offer, role) => {
        state.shareUnlocks++;
        return (role === 'ali' ? aliShare : xinShare).slice();
      },
    },
    '../../wallet/swapHandshakeVault': {
      hasBitcoinAgreement: async () => true,
      loadAcceptedBitcoinSwap: async () => agreement,
    },
    '../../wallet/seedVault': seedVault,
    '../../wallet/swapAgreementUse': agreementUse,
    '../deployment': {
      ...deployment,
      assertBitcoinSwapApplication: () => {
        if (state.appMismatch) throw new Error('Application does not match the agreement.');
        return state.ready;
      },
    },
    '../funding': funding,
    '../swapLifecycle': lifecycle,
    '../transactions': transactions,
    '../core/client': {},
    '../core/connection': {},
    '../../swap/deploySwap': {
      loadConfirmedDeployment: async () => {
        const algod = new modules.algosdk.Algodv2();
        return {
          appId: 123n,
          deploymentTxId: 'A'.repeat(52),
          agreement,
          terms: sharedDeployment.bitcoinDeployTerms(agreement),
          site,
          settings: JSON.stringify(
            await modules['../../network/networkStore'].getNetworkSettings(),
          ),
          algod,
          suggested: await algod.getTransactionParams().do(),
        };
      },
    },
    '../networkConnection': {
      getBitcoinBackend: async () => 'esplora',
      getBitcoinEndpoint: async () => state.node,
      hasBitcoinHostPermission: async () => true,
      createBitcoinClient: () => client,
    },
    './walletClient': {
      createBitcoinWalletClient: async () => client,
      resolveBitcoinBackend: async () => ({ backend: 'esplora', endpoint: state.node }),
    },
    './walletVault': {
      listBitcoinWallets: async () => ({ activeWalletId: state.wallet.id }),
      loadBitcoinWallet: async () => state.wallet,
      withBitcoinWalletSigningKey: async (_id, _secret, operation) => {
        state.signatures++;
        const key = privateKey.slice();
        try {
          return await operation(state.wallet, key);
        } finally {
          key.fill(0);
        }
      },
    },
  };
  const lockQueue = new Map();
  const locks = {
    request(key, operation) {
      const previous = lockQueue.get(key) ?? Promise.resolve();
      const result = previous.catch(() => {}).then(operation);
      lockQueue.set(key, result);
      return result.finally(() => {
        if (lockQueue.get(key) === result) lockQueue.delete(key);
      });
    },
  };
  const load = (module = 'swapLifecycle') => {
    const exports = {};
    // Shared swap modules live one directory above lib/bitcoin/wallet.
    const shared = module === 'deploySwap';
    const resolve = (name) =>
      shared && name === './deployment'
        ? sharedDeployment
        : (modules[shared ? name.replace(/^\.\.\//, '../../') : name] ?? require(name));
    const compiled = ts.transpileModule(
      readFileSync(
        new URL(
          shared ? '../lib/swap/deploySwap.ts' : `../lib/bitcoin/wallet/${module}.ts`,
          import.meta.url,
        ),
        'utf8',
      ),
      {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          esModuleInterop: true,
        },
      },
    ).outputText;
    runInNewContext(compiled, {
      exports,
      require: withVerifiedAlgod(resolve, { prefix: shared ? '../' : '../../' }),
      Uint8Array,
      TextEncoder,
      TextDecoder,
      AbortSignal,
      Map,
      console: { error() {} },
      navigator: { locks },
    });
    return exports;
  };
  return {
    api: load(),
    load,
    loadFunding: () => load('fundSwap'),
    state,
    params,
    agreement,
    deposit,
    destination,
    source,
    aliShare,
    xinShare,
    ali,
    xin,
  };
}

test('ASA initialization and funding survive lost responses, restart and expiry without a second deposit', async () => {
  const { state, params, loadFunding } = fixture({ asa: true, fundingMode: true });
  const request = { agreementDigest: params.agreementDigest, maxFeeMicroAlgos: '3000' };
  const api = loadFunding();
  const initialization = await api.prepareBitcoinSwapFunding(request, secret, site);
  assert.equal(initialization.phase, 'initialize');
  assert.equal(Object.keys(state.data).length, 0);
  state.algoLoseResponse = true;
  await assert.rejects(api.fundBitcoinSwap(initialization, secret, site), /uncertain/);
  assert.equal(state.algoSignatures, 1);
  assert.equal(state.algoBroadcasts.length, 1);
  assert.equal(state.initialized, true);
  assert.equal(state.escrowAssetAmount, 0n);
  assert.ok(
    Object.keys(state.data).some((key) => key.startsWith('leakswapBitcoinInitialization:')),
  );
  state.round += 30n;
  const restarted = loadFunding();
  const recoveredInitialization = await restarted.fundBitcoinSwap(initialization, secret, site);
  assert.equal(recoveredInitialization.phase, 'initialize');
  assert.equal(state.algoSignatures, 1);
  assert.equal(state.algoBroadcasts.length, 1);
  const payment = await restarted.prepareBitcoinSwapFunding(
    { ...request, maxFeeMicroAlgos: '2000' },
    secret,
    site,
  );
  assert.equal(payment.phase, 'fund');
  await assert.rejects(restarted.fundBitcoinSwap(payment, secret, site), /uncertain/);
  assert.equal(state.escrowAssetAmount, 1000000n);
  assert.equal(state.assetAmount, 0n);
  assert.equal(state.reserve, 210000n);
  assert.equal(state.algoSignatures, 2);
  assert.equal(state.algoBroadcasts.length, 2);
  state.round += 30n;
  const resumed = await loadFunding().prepareBitcoinSwapFunding(payment.params, secret, site);
  assert.deepEqual(Array.from(resumed.unsigned, hex), Array.from(payment.unsigned, hex));
  assert.equal((await loadFunding().fundBitcoinSwap(resumed, secret, site)).phase, 'fund');
  assert.equal(state.algoSignatures, 2);
  assert.equal(state.algoBroadcasts.length, 2);
  assert.equal(state.shareUnlocks, 0);
  assert.equal(state.queries.length, 0);
});

test('Bitcoin deployment and funding simulation rejections never sign, reserve or broadcast', async () => {
  const { state, params, load, loadFunding } = fixture({ fundingMode: true });
  state.simulationFailure = 'fixture rejects';
  const deploy = load('deploySwap');
  const deployment = await deploy.prepareSwapDeployment(
    { agreementDigest: params.agreementDigest, maxFeeMicroAlgos: '8000' },
    secret,
    site,
  );
  await assert.rejects(
    deploy.deploySwap(deployment, secret, site),
    /deployment simulation rejected: fixture rejects/,
  );
  const funding = loadFunding();
  const payment = await funding.prepareBitcoinSwapFunding(
    { agreementDigest: params.agreementDigest, maxFeeMicroAlgos: '2000' },
    secret,
    site,
  );
  await assert.rejects(
    funding.fundBitcoinSwap(payment, secret, site),
    /funding simulation rejected: fixture rejects/,
  );
  assert.equal(state.simulations, 2);
  assert.equal(state.algoSignatures, 0);
  assert.equal(state.algoBroadcasts.length, 0);
  assert.deepEqual(state.data, {});
});

test('native funding survives a lost response, restart and expiry without a second deposit', async () => {
  const { state, params, loadFunding } = fixture({ fundingMode: true });
  const request = { agreementDigest: params.agreementDigest, maxFeeMicroAlgos: '2000' };
  const payment = await loadFunding().prepareBitcoinSwapFunding(request, secret, site);
  assert.equal(payment.phase, 'fund');
  state.algoLoseResponse = true;
  await assert.rejects(loadFunding().fundBitcoinSwap(payment, secret, site), /uncertain/);
  state.round += 30n;
  const resumed = await loadFunding().prepareBitcoinSwapFunding(request, secret, site);
  assert.deepEqual(Array.from(resumed.unsigned, hex), Array.from(payment.unsigned, hex));
  assert.equal((await loadFunding().fundBitcoinSwap(resumed, secret, site)).phase, 'fund');
  assert.equal(state.algoSignatures, 1);
  assert.equal(state.algoBroadcasts.length, 1);
  assert.equal(state.shareUnlocks, 0);
});

test('ASA funding approval distinguishes initialization reserve from the asset deposit and reports exact ALGO debit', async () => {
  const { params, loadFunding } = fixture({ asa: true, fundingMode: true });
  const request = { agreementDigest: params.agreementDigest, maxFeeMicroAlgos: '3000' };
  const api = loadFunding();
  const exports = {};
  const compiled = ts.transpileModule(
    readFileSync(
      new URL('../entrypoints/popup/bitcoin/BitcoinFundingReview.tsx', import.meta.url),
      'utf8',
    ),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    },
  ).outputText;
  runInNewContext(compiled, {
    exports,
    require: (name) =>
      name === '../../../lib/wallet/formatAtomic' ? { formatAtomic } : require(name),
  });
  const initialization = await api.prepareBitcoinSwapFunding(request, secret, site);
  const render = (prepared) =>
    renderToStaticMarkup(createElement(exports.default, { params: request, prepared }));
  const first = render(initialization);
  assert.match(first, /ASA escrow initialization/);
  assert.match(first, /Escrow opt-in reserve<\/dt><dd>0\.2 ALGO/);
  assert.match(first, /Total ALGO debit<\/dt><dd>0\.203 ALGO/);
  assert.doesNotMatch(first, /Fee sponsor address/);
  await api.fundBitcoinSwap(initialization, secret, site);
  const second = render(await api.prepareBitcoinSwapFunding(request, secret, site));
  assert.match(second, /ASA ID<\/dt><dd>10458941/);
  assert.match(second, /Agreed ASA quantity<\/dt><dd>1 ASA/);
  assert.match(second, /Sponsor reserve<\/dt><dd>0\.21 ALGO/);
  assert.match(second, /Total ALGO debit<\/dt><dd>0\.212 ALGO/);
  assert.doesNotMatch(second, /Escrow opt-in reserve/);
});

test('ASA funding rejects missing or partial initialization evidence and cannot replace expired reservations', async () => {
  for (const change of ['missing', 'partial', 'unconfirmed']) {
    const { state, params, loadFunding } = fixture({ asa: true, fundingMode: true });
    const request = { agreementDigest: params.agreementDigest, maxFeeMicroAlgos: '3000' };
    const api = loadFunding();
    const prepared = await api.prepareBitcoinSwapFunding(request, secret, site);
    await api.fundBitcoinSwap(prepared, secret, site);
    if (change === 'missing') {
      delete state.data[
        Object.keys(state.data).find((key) => key.startsWith('leakswapBitcoinInitialization:'))
      ];
      await assert.rejects(
        loadFunding().prepareBitcoinSwapFunding(request, secret, site),
        /initialization|holding changed/,
      );
    } else if (change === 'partial') {
      state.pending.delete(algosdk.decodeUnsignedTransaction(prepared.unsigned[1]).txID());
      await assert.rejects(
        loadFunding().prepareBitcoinSwapFunding(request, secret, site),
        /confirmation/,
      );
    } else {
      state.pending.clear();
      state.round += 30n;
      const reserved = await loadFunding().prepareBitcoinSwapFunding(request, secret, site);
      assert.equal(reserved.phase, 'initialize');
      assert.deepEqual(Array.from(reserved.unsigned, hex), Array.from(prepared.unsigned, hex));
      await assert.rejects(loadFunding().fundBitcoinSwap(reserved, secret, site), /expired/);
    }
    assert.equal(state.algoSignatures, 1);
    assert.equal(state.algoBroadcasts.length, 1);
    assert.equal(state.escrowAssetAmount, 0n);
  }
});

test('ASA metadata, holdings and storage are rechecked before either funding phase signs or broadcasts', async () => {
  for (const phase of ['initialize', 'fund'])
    for (const change of [
      'frozen',
      'insufficient',
      'decimals',
      'defaultFrozen',
      'storage',
      'network',
      'escrowFrozen',
    ]) {
      if (phase === 'initialize' && change === 'escrowFrozen') continue;
      const { state, params, loadFunding } = fixture({ asa: true, fundingMode: true });
      const request = { agreementDigest: params.agreementDigest, maxFeeMicroAlgos: '3000' };
      const api = loadFunding();
      if (phase === 'fund')
        await api.fundBitcoinSwap(
          await api.prepareBitcoinSwapFunding(request, secret, site),
          secret,
          site,
        );
      const reviewed = await api.prepareBitcoinSwapFunding(request, secret, site);
      const signedBefore = state.algoSignatures;
      const sentBefore = state.algoBroadcasts.length;
      if (change === 'frozen') state.assetFrozen = true;
      if (change === 'insufficient') state.assetAmount = 999999n;
      if (change === 'decimals') state.assetDecimals = 5;
      if (change === 'defaultFrozen') state.assetDefaultFrozen = true;
      if (change === 'storage') state.failWrites = true;
      if (change === 'network') state.settingsChanged = true;
      if (change === 'escrowFrozen') state.escrowFrozen = true;
      await assert.rejects(
        api.fundBitcoinSwap(reviewed, secret, site),
        /frozen|unavailable|quota|changed|holding/,
      );
      assert.equal(state.algoSignatures, signedBefore);
      assert.equal(state.algoBroadcasts.length, sentBefore);
      assert.equal(state.escrowAssetAmount, 0n);
    }
});

test('ASA terminal groups bind the correct ABI, asset, pooled opt-in and recovery share', () => {
  const { agreement, state, aliShare, xinShare } = fixture({ asa: true });
  const suggested = {
    genesisHash: state.genesis,
    genesisID: 'testnet-v1.0',
    minFee: 1000n,
    firstValid: 200n,
    lastValid: 3000n,
  };
  const digest = secp256k1SettlementDigest(algosdk.getApplicationAddress(123n).publicKey);
  for (const optIn of [false, true])
    for (const action of ['claim', 'refund', 'punish']) {
      const signature =
        action === 'punish'
          ? undefined
          : leakySignSecp256k1(digest, action === 'claim' ? xinShare : aliShare);
      const txns = lifecycle.buildBitcoinContractAction(
        agreement,
        123n,
        action,
        suggested,
        action === 'punish' ? 2000n : 200n,
        action === 'claim',
        10000n,
        signature,
        optIn,
      );
      assert.equal(txns.length, optIn ? 3 : 2);
      const call = txns.at(-1);
      assert.equal(
        txns[0].sender.toString(),
        bitcoinSwapSponsor(123n, agreement).address().toString(),
      );
      assert.equal(call.fee, (action === 'claim' ? 9000n : 8000n) + (optIn ? 1000n : 0n));
      assert.deepEqual(call.applicationCall.foreignAssets, [10458941n]);
      assert.deepEqual(
        call.applicationCall.appArgs[0],
        algosdk.ABIMethod.fromSignature(
          {
            claim: 'leakyClaim(byte[])void',
            refund: 'leakyRefund(byte[])void',
            punish: 'punishRefund()void',
          }[action],
        ).getSelector(),
      );
      if (optIn) {
        assert.equal(txns[1].assetTransfer.assetIndex, 10458941n);
        assert.equal(txns[1].assetTransfer.amount, 0n);
        assert.equal(txns[1].fee, 0n);
        assert.equal(txns[1].sender.toString(), txns[1].assetTransfer.receiver.toString());
      }
      if (action === 'punish') {
        assert.equal(call.applicationCall.appArgs.length, 1);
        assert.throws(
          () =>
            lifecycle.extractBitcoinRecoveryShare(
              agreement,
              123n,
              'ali',
              call,
              call.firstValid,
              call.txID(),
            ),
          /Punish reveals no/,
        );
      } else {
        assert.equal(
          hex(
            lifecycle.extractBitcoinRecoveryShare(
              agreement,
              123n,
              action === 'claim' ? 'ali' : 'xin',
              call,
              call.firstValid,
              call.txID(),
            ),
          ),
          hex(action === 'claim' ? xinShare : aliShare),
        );
        const wrongMethod = algosdk.decodeUnsignedTransaction(call.toByte());
        wrongMethod.applicationCall.appArgs[0] = algosdk.ABIMethod.fromSignature(
          action === 'claim' ? 'leakyClaim(byte[],pay)void' : 'leakyRefund(byte[],pay)void',
        ).getSelector();
        assert.throws(
          () =>
            lifecycle.extractBitcoinRecoveryShare(
              agreement,
              123n,
              action === 'claim' ? 'ali' : 'xin',
              wrongMethod,
              wrongMethod.firstValid,
              wrongMethod.txID(),
            ),
          /confirmed counterparty/,
        );
      }
      if (optIn)
        assert.throws(
          () =>
            lifecycle.buildBitcoinContractAction(
              agreement,
              123n,
              action,
              suggested,
              action === 'punish' ? 2000n : 200n,
              action === 'claim',
              8999n,
              signature,
              optIn,
            ),
          /fee exceeds/,
        );
    }
});

test('ASA saved terminal groups authenticate the opt-in and final app call independently', () => {
  const { agreement, state, aliShare, xinShare, ali, xin } = fixture({ asa: true });
  const suggested = {
    genesisHash: state.genesis,
    genesisID: 'testnet-v1.0',
    minFee: 1000n,
    firstValid: 200n,
    lastValid: 3000n,
  };
  const digest = secp256k1SettlementDigest(algosdk.getApplicationAddress(123n).publicKey);
  for (const optIn of [false, true])
    for (const action of ['claim', 'refund', 'punish']) {
      const round = action === 'punish' ? 2000n : 200n;
      const signature =
        action === 'punish'
          ? undefined
          : leakySignSecp256k1(digest, action === 'claim' ? xinShare : aliShare);
      const txns = lifecycle.buildBitcoinContractAction(
        agreement,
        123n,
        action,
        suggested,
        round,
        action === 'claim',
        10000n,
        signature,
        optIn,
      );
      const record = {
        ready: action === 'claim',
        round: String(round),
        unsigned: txns.map((txn) => Buffer.from(txn.toByte()).toString('base64')),
        signed: txns.map((txn, index) =>
          Buffer.from(
            index === 0
              ? algosdk.signLogicSigTransactionObject(txn, bitcoinSwapSponsor(123n, agreement)).blob
              : txn.signTxn(action === 'claim' ? xin.sk : ali.sk),
          ).toString('base64'),
        ),
      };
      assert.equal(
        lifecycle.assertBitcoinContractRecord(record, agreement, 123n, action).length,
        txns.length,
      );
      for (let index = 0; index < txns.length; index++) {
        const altered = structuredClone(record);
        const signed = algosdk.decodeSignedTransaction(
          Buffer.from(altered.signed[index], 'base64'),
        );
        if (index === 0) signed.lsig.logic[0] ^= 1;
        else signed.sig[0] ^= 1;
        altered.signed[index] = Buffer.from(algosdk.encodeMsgpack(signed)).toString('base64');
        assert.throws(() =>
          lifecycle.assertBitcoinContractRecord(altered, agreement, 123n, action),
        );
      }
      if (optIn) {
        const altered = structuredClone(record);
        const txn = algosdk.decodeUnsignedTransaction(Buffer.from(altered.unsigned[1], 'base64'));
        txn.assetTransfer.amount = 1n;
        altered.unsigned[1] = Buffer.from(txn.toByte()).toString('base64');
        assert.throws(() =>
          lifecycle.assertBitcoinContractRecord(altered, agreement, 123n, action),
        );
      }
    }
});

test('ASA runtime Ready, claim, refund and punish use exact groups and reuse lost terminal receipts after deletion', async () => {
  for (const optIn of [false, true])
    for (const scenario of [
      { action: 'ready', round: 200n, ready: false },
      { action: 'claim', round: 200n, ready: true },
      { action: 'claim', round: 1001n, ready: false },
      { action: 'refund', round: 200n, ready: false },
      { action: 'punish', round: 2000n, ready: true },
      { action: 'punish', round: 2000n, ready: false },
    ]) {
      const { api, load, state, params, agreement, destination, deposit } = fixture({ asa: true });
      const { action } = scenario;
      state.round = scenario.round;
      state.ready = scenario.ready;
      state.algoAddress =
        action === 'claim'
          ? agreement.acceptance.payload.xinAlgoAddress
          : agreement.offer.payload.aliAlgoAddress;
      if (action === 'claim') state.xinOptedIn = !optIn;
      else state.aliOptedIn = !optIn;
      if (action === 'ready' || action === 'claim') {
        const funded = new Transaction();
        funded.addInput({ txid: '23'.repeat(32), index: 0 });
        funded.addOutput({ script: deposit.script, amount: 100000n });
        destination.outputs = [
          {
            txid: funded.id,
            index: 0,
            amount: 100000n,
            blockHeight: 100,
            previousTransaction: funded.unsignedTx,
          },
        ];
      }
      const request = { ...params, action };
      const reviewed = await api.reviewBitcoinLifecycle(
        await api.prepareBitcoinLifecycle(request, secret, site),
        secret,
        site,
      );
      assert.equal(state.shareUnlocks, 0);
      assert.equal(state.algoSignatures, 0);
      assert.equal(state.simulations, 0);
      assert.equal(reviewed.recipientOptIn, optIn && action !== 'ready');
      state.algoLoseResponse = true;
      await assert.rejects(api.executeBitcoinContractAction(reviewed, secret, site), /uncertain/);
      const revealing = action === 'claim' || action === 'refund';
      assert.equal(state.shareUnlocks, revealing ? 1 : 0);
      assert.equal(state.algoSignatures, 1);
      assert.equal(state.algoBroadcasts.length, 1);
      const group = state.algoBroadcasts[0].map(
        (value) => algosdk.decodeSignedTransaction(Buffer.from(value, 'base64')).txn,
      );
      assert.equal(group.length, optIn && action !== 'ready' ? 3 : 2);
      if (action !== 'ready') assert.equal(state.appDeleted, true);
      if (action === 'refund' || action === 'punish') assert.equal(state.queries.length, 0);
      state.round = 2500n;
      const restarted = load();
      const resumed = await restarted.reviewBitcoinLifecycle(
        await restarted.prepareBitcoinLifecycle(request, secret, site),
        secret,
        site,
      );
      const receipt = await restarted.executeBitcoinContractAction(resumed, secret, site);
      assert.equal(receipt.txId, group.at(-1).txID());
      assert.equal(state.shareUnlocks, revealing ? 1 : 0);
      assert.equal(state.algoSignatures, 1);
      assert.equal(state.algoBroadcasts.length, 1);
    }
});

test('ASA claim treasury and optional opt-in fees fail closed one microALGO below their exact limits', async () => {
  for (const optIn of [false, true]) {
    const { state, params, api, deposit, destination } = fixture({ asa: true });
    const funded = new Transaction();
    funded.addInput({ txid: '23'.repeat(32), index: 0 });
    funded.addOutput({ script: deposit.script, amount: 100000n });
    destination.outputs = [
      {
        txid: funded.id,
        index: 0,
        amount: 100000n,
        blockHeight: 100,
        previousTransaction: funded.unsignedTx,
      },
    ];
    state.ready = true;
    state.xinOptedIn = !optIn;
    const request = { ...params, action: 'claim', maxFeeMicroAlgos: optIn ? '9999' : '8999' };
    const prepared = await api.prepareBitcoinLifecycle(request, secret, site);
    const reviewed = await api.reviewBitcoinLifecycle(prepared, secret, site);
    await assert.rejects(api.executeBitcoinContractAction(reviewed, secret, site), /fee exceeds/);
    assert.equal(state.shareUnlocks, 0);
    assert.equal(state.algoSignatures, 0);
    assert.equal(state.simulations, 0);
    assert.equal(state.algoBroadcasts.length, 0);
    assert.deepEqual(state.data, {});
  }
});

test('ASA terminal holdings, metadata, opt-in and fees are rechecked before any share unlock or signing', async () => {
  for (const change of [
    'escrowFrozen',
    'recipientFrozen',
    'metadata',
    'initialization',
    'optIn',
    'balance',
    'fee',
  ]) {
    const { api, state, params, agreement } = fixture({ asa: true });
    state.algoAddress = agreement.offer.payload.aliAlgoAddress;
    state.aliOptedIn = change !== 'fee';
    const request = {
      ...params,
      action: 'refund',
      maxFeeMicroAlgos: change === 'fee' ? '8999' : '10000',
    };
    const reviewed = await api.reviewBitcoinLifecycle(
      await api.prepareBitcoinLifecycle(request, secret, site),
      secret,
      site,
    );
    if (change === 'escrowFrozen') state.escrowFrozen = true;
    if (change === 'recipientFrozen') state.assetFrozen = true;
    if (change === 'metadata') state.assetDecimals = 5;
    if (change === 'initialization') state.initialized = false;
    if (change === 'optIn') state.aliOptedIn = false;
    if (change === 'balance') {
      state.aliAlgoAmount = 0n;
      state.reserve = 102000n;
    }
    await assert.rejects(
      api.executeBitcoinContractAction(reviewed, secret, site),
      /ASA|fee exceeds/,
    );
    assert.equal(state.shareUnlocks, 0);
    assert.equal(state.algoSignatures, 0);
    assert.equal(state.simulations, 0);
    assert.equal(state.algoBroadcasts.length, 0);
  }
});

test('ASA settlement approval names the asset, actual holding, reserve return and opt-in without preapproving disclosure', async () => {
  const { api, state, params, agreement } = fixture({ asa: true });
  state.algoAddress = agreement.offer.payload.aliAlgoAddress;
  state.aliOptedIn = false;
  const request = { ...params, action: 'refund' };
  const prepared = await api.prepareBitcoinLifecycle(request, secret, site);
  const reviewed = await api.reviewBitcoinLifecycle(prepared, secret, site);
  const exports = {};
  const compiled = ts.transpileModule(
    readFileSync(
      new URL('../entrypoints/popup/bitcoin/BitcoinLifecycleReview.tsx', import.meta.url),
      'utf8',
    ),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    },
  ).outputText;
  runInNewContext(compiled, {
    exports,
    require: (name) =>
      name === '../../../lib/wallet/formatAtomic' ? { formatAtomic } : require(name),
  });
  const html = renderToStaticMarkup(
    createElement(exports.default, {
      params: request,
      prepared,
      reviewed,
      revealingApproved: false,
      onRevealingApproval() {},
      disabled: false,
    }),
  );
  assert.equal(exports.bitcoinActionLabel('refund', prepared), 'Leaky refund ASA');
  assert.match(html, /ASA ID<\/dt><dd>10458941/);
  assert.match(html, /Current escrow holding<\/dt><dd>1 ASA/);
  assert.match(html, /0\.005 ASA only if the treasury holding is eligible/);
  assert.ok(
    html.includes(
      `ALGO reserve recipient</dt><dd class="address">${agreement.offer.payload.aliAlgoAddress}`,
    ),
  );
  assert.match(html, /additional minimum balance 0\.1 ALGO/);
  assert.match(html, /id="bitcoin-revealing-approval"/);
  assert.doesNotMatch(html, /checked=""|Unsupported ASA/);
  assert.equal(state.shareUnlocks, 0);
  assert.equal(state.algoSignatures, 0);
});

test('native Bitcoin actions enforce method, sponsor, deadlines, fee ceiling and app-bound revealing signatures', () => {
  const { agreement, state, aliShare, xinShare } = fixture();
  const suggested = {
    genesisHash: state.genesis,
    genesisID: 'localnet',
    minFee: 1000n,
    firstValid: 200n,
    lastValid: 3000n,
  };
  const digest = secp256k1SettlementDigest(algosdk.getApplicationAddress(123n).publicKey);
  const signatures = {
    claim: leakySignSecp256k1(digest, xinShare),
    refund: leakySignSecp256k1(digest, aliShare),
  };
  for (const [action, round, ready] of [
    ['ready', 200n, false],
    ['claim', 200n, true],
    ['claim', 1001n, false],
    ['refund', 200n, false],
    ['punish', 2000n, false],
    ['punish', 2000n, true],
  ]) {
    const txns = lifecycle.buildBitcoinContractAction(
      agreement,
      123n,
      action,
      suggested,
      round,
      ready,
      10000n,
      signatures[action],
    );
    assert.equal(txns.length, 2);
    assert.equal(
      txns[0].sender.toString(),
      bitcoinSwapSponsor(123n, agreement).address().toString(),
    );
    assert.equal(txns[0].fee, 0n);
    assert.equal(txns[1].fee, action === 'ready' ? 2000n : 8000n);
    assert.equal(
      txns[1].applicationCall.onComplete,
      action === 'ready'
        ? algosdk.OnApplicationComplete.NoOpOC
        : algosdk.OnApplicationComplete.DeleteApplicationOC,
    );
    assert.equal(
      txns[1].applicationCall.appArgs.length,
      action === 'claim' || action === 'refund' ? 2 : 1,
    );
    assert.ok(txns[0].lastValid - txns[0].firstValid <= 19n);
    if (action === 'ready') assert.equal(txns[0].payment.amount, 102000n);
    else assert.equal(txns[0].payment.closeRemainderTo.toString(), txns[1].sender.toString());
  }
  for (const [action, round, ready] of [
    ['ready', 900n, false],
    ['ready', 200n, true],
    ['claim', 200n, false],
    ['claim', 1900n, true],
    ['refund', 200n, true],
    ['refund', 1000n, false],
    ['punish', 1999n, true],
  ])
    assert.throws(
      () =>
        lifecycle.buildBitcoinContractAction(
          agreement,
          123n,
          action,
          suggested,
          round,
          ready,
          10000n,
          signatures[action],
        ),
      /safety window/,
    );
  assert.throws(
    () =>
      lifecycle.buildBitcoinContractAction(
        agreement,
        123n,
        'claim',
        suggested,
        200n,
        true,
        10000n,
        signatures.refund,
      ),
    /signature/,
  );
  assert.throws(
    () =>
      lifecycle.buildBitcoinContractAction(
        agreement,
        124n,
        'claim',
        suggested,
        200n,
        true,
        10000n,
        signatures.claim,
      ),
    /signature/,
  );
  assert.throws(
    () =>
      lifecycle.buildBitcoinContractAction(
        agreement,
        123n,
        'punish',
        suggested,
        2000n,
        true,
        10000n,
        signatures.claim,
      ),
    /signature/,
  );
  assert.throws(
    () =>
      lifecycle.buildBitcoinContractAction(agreement, 123n, 'ready', suggested, 200n, false, 1000n),
    /fee/,
  );
  for (const [action, role, key, ready] of [
    ['claim', 'ali', xinShare, true],
    ['refund', 'xin', aliShare, false],
  ]) {
    const txns = lifecycle.buildBitcoinContractAction(
      agreement,
      123n,
      action,
      suggested,
      200n,
      ready,
      10000n,
      signatures[action],
    );
    const call = algosdk.decodeUnsignedTransaction(txns[1].toByte());
    const recovered = lifecycle.extractBitcoinRecoveryShare(
      agreement,
      123n,
      role,
      call,
      201n,
      call.txID(),
    );
    assert.deepEqual(recovered, key);
    recovered.fill(0);
    const control = {
      round: '201',
      transaction: hex(call.toByte()),
      txId: call.txID(),
    };
    assert.doesNotThrow(() =>
      lifecycle.assertBitcoinRecoveredControl(control, agreement, 123n, role),
    );
    assert.throws(() =>
      lifecycle.assertBitcoinRecoveredControl({ ...control, round: '0' }, agreement, 123n, role),
    );
    assert.throws(() => lifecycle.assertBitcoinRecoveredControl(control, agreement, 124n, role));
    assert.throws(() =>
      lifecycle.assertBitcoinRecoveredControl(
        control,
        agreement,
        123n,
        role === 'ali' ? 'xin' : 'ali',
      ),
    );
    assert.throws(
      () => lifecycle.extractBitcoinRecoveryShare(agreement, 123n, role, call, 0n, call.txID()),
      /confirmed/,
    );
    assert.throws(
      () => lifecycle.extractBitcoinRecoveryShare(agreement, 124n, role, call, 201n, call.txID()),
      /confirmed/,
    );
    assert.throws(
      () =>
        lifecycle.extractBitcoinRecoveryShare(
          agreement,
          123n,
          role === 'ali' ? 'xin' : 'ali',
          call,
          201n,
          call.txID(),
        ),
      /own-share/,
    );
  }
  const punish = lifecycle.buildBitcoinContractAction(
    agreement,
    123n,
    'punish',
    suggested,
    2000n,
    false,
    10000n,
  )[1];
  assert.throws(
    () =>
      lifecycle.extractBitcoinRecoveryShare(agreement, 123n, 'xin', punish, 2001n, punish.txID()),
    /no Bitcoin recovery share/,
  );
  const deposit = lifecycle.bitcoinSwapDeposit(agreement);
  const funded = new Transaction();
  funded.addInput({ txid: '23'.repeat(32), index: 0 });
  funded.addOutput({ script: deposit.script, amount: 100000n });
  const snapshot = {
    network: deposit.network,
    address: deposit.address,
    height: 200,
    blockHash: '45'.repeat(32),
    outputs: [
      {
        txid: funded.id,
        index: 0,
        amount: 100000n,
        blockHeight: 100,
        previousTransaction: funded.unsignedTx,
      },
    ],
  };
  const recovery = lifecycle.prepareBitcoinRecoveryPayment(
    agreement,
    snapshot,
    state.wallet.address,
    2n,
    1000n,
  );
  assert.equal(recovery.change, 0n);
  assert.equal(recovery.recipient, state.wallet.address);
  assert.equal(recovery.amount + recovery.fee, 100000n);
  assert.throws(
    () =>
      lifecycle.prepareBitcoinRecoveryPayment(
        agreement,
        { ...snapshot, outputs: [] },
        state.wallet.address,
        2n,
        1000n,
      ),
    /mature unspent/,
  );
});

test('confirmed ALGO/ASA counterparty settlements recover BTC locally and resume a lost sweep response without re-signing', async () => {
  for (const asa of [false, true])
    for (const role of ['ali', 'xin']) {
      const { api, load, state, params, agreement, destination, deposit, aliShare, xinShare } =
        fixture({ asa });
      if (role === 'xin') {
        const funding = await api.reviewBitcoinLifecycle(
          await api.prepareBitcoinLifecycle(params, secret, site),
          secret,
          site,
        );
        await api.executeBitcoinDeposit(funding, secret, site);
        destination.outputs[0].blockHeight = 100;
      } else {
        state.algoAddress = agreement.offer.payload.aliAlgoAddress;
        await api.saveBitcoinSwapApplication(params.agreementDigest, '123', secret, site);
        const funded = new Transaction();
        funded.addInput({ txid: '23'.repeat(32), index: 0 });
        funded.addOutput({ script: deposit.script, amount: 100000n });
        destination.outputs = [
          {
            txid: funded.id,
            index: 0,
            amount: 100000n,
            blockHeight: 100,
            previousTransaction: funded.unsignedTx,
          },
        ];
      }
      const action = role === 'ali' ? 'claim' : 'refund';
      const signature = leakySignSecp256k1(
        secp256k1SettlementDigest(algosdk.getApplicationAddress(123n).publicKey),
        role === 'ali' ? xinShare : aliShare,
      );
      const transaction = lifecycle.buildBitcoinContractAction(
        agreement,
        123n,
        action,
        {
          genesisHash: state.genesis,
          genesisID: 'localnet',
          minFee: 1000n,
          firstValid: 200n,
          lastValid: 3000n,
        },
        200n,
        role === 'ali',
        10000n,
        signature,
      )[1];
      state.pending.set(transaction.txID(), { confirmedRound: 201n, txn: { txn: transaction } });
      state.blocks.set(201n, {
        header: { round: 201n, genesisHash: state.genesis, genesisID: 'localnet' },
        payset: [{ signedTxn: { signedTxn: { txn: transaction } } }],
      });
      state.appDeleted = true;
      state.round = 201n;
      const inspectionState = () =>
        structuredClone({
          data: state.data,
          queries: state.queries,
          broadcasts: state.broadcasts,
          signatures: state.signatures,
          algoSignatures: state.algoSignatures,
          shareUnlocks: state.shareUnlocks,
        });
      const beforeInspection = inspectionState();
      const inspection = await api.reviewBitcoinLifecycle(
        await api.prepareBitcoinLifecycle(
          { ...params, action: 'inspect', settlementTxId: transaction.txID() },
          secret,
          site,
        ),
        secret,
        site,
      );
      assert.equal(inspection.payment, null);
      assert.equal(inspection.evidence, null);
      assert.equal(inspection.prepared.wallet, null);
      const inspected = await api.executeBitcoinLifecycle(inspection, secret, site);
      assert.equal(inspected.action, 'inspect');
      assert.equal(inspected.settlement.kind, action);
      assert.equal(inspected.settlement.txId, transaction.txID());
      assert.equal(inspected.settlement.confirmedRound, '201');
      assert.deepEqual(inspectionState(), beforeInspection);
      const settlementBlock = state.blocks.get(201n);
      const settlementPending = state.pending.get(transaction.txID());
      state.pending.delete(transaction.txID());
      state.historyRounds.set(transaction.txID(), 201n);
      state.blocks.set(201n, { ...settlementBlock, payset: [] });
      await assert.rejects(
        api.executeBitcoinLifecycle(inspection, secret, site),
        /not found in its reported block/,
      );
      state.blocks.set(201n, settlementBlock);
      state.pending.set(transaction.txID(), settlementPending);
      assert.deepEqual(inspectionState(), beforeInspection);
      const request = { ...params, action: 'recover', settlementTxId: transaction.txID() };
      const retain = { ...request, retain: true };
      const retainedReview = await api.reviewBitcoinLifecycle(
        await api.prepareBitcoinLifecycle(retain, secret, site),
        secret,
        site,
      );
      assert.equal(retainedReview.payment, null);
      assert.equal(retainedReview.prepared.wallet, null);
      assert.equal(state.shareUnlocks, 0);
      const broadcastsBeforeControl = state.broadcasts.length;
      const originalHeight = destination.outputs[0].blockHeight;
      destination.outputs[0].blockHeight = undefined;
      await assert.rejects(
        api.executeBitcoinRecovery(retainedReview, secret, site),
        /no longer confirmed/,
      );
      assert.equal(state.shareUnlocks, 0);
      destination.outputs[0].blockHeight = originalHeight;
      const [controlled, competingControl] = await Promise.all([
        api.executeBitcoinRecovery(retainedReview, secret, site),
        load().executeBitcoinRecovery(retainedReview, secret, site),
      ]);
      assert.equal(competingControl.retained, true);
      assert.equal(controlled.retained, true);
      assert.equal(controlled.status, 'confirmed');
      assert.equal(controlled.amount, agreement.offer.payload.satoshis);
      assert.equal(state.broadcasts.length, broadcastsBeforeControl);
      assert.equal(destination.outputs.length, 1);
      assert.equal(state.shareUnlocks, 1);
      const afterControlRestart = load();
      const sealedAgreement = await seedVault.encryptSeed(
        new TextEncoder().encode(JSON.stringify({ version: 1, origin: site, ...agreement })),
        secret,
      );
      state.data[
        `leakswapBitcoinHandshake:${agreement.offer.payload.algoGenesisHash}:${state.algoAddress}:${params.agreementDigest}:${role === 'ali' ? 'accepted' : 'accept'}`
      ] = {
        version: 1,
        ciphertext: [...new Uint8Array(sealedAgreement.encryptedSeed)],
        salt: [...sealedAgreement.salt],
        iv: [...sealedAgreement.iv],
      };
      const inventory = load('swapInventory');
      const beforeInventory = structuredClone(state.data);
      const queriesBeforeInventory = state.queries.length;
      const [retainedRow] = await inventory.listSavedBitcoinSwaps(secret);
      assert.equal(retainedRow.state, 'retained');
      assert.equal(retainedRow.address, destination.address);
      assert.equal(retainedRow.appId, params.appId);
      assert.equal(retainedRow.role, role);
      assert.equal(retainedRow.settlementTxId, transaction.txID());
      assert.deepEqual(
        JSON.parse(JSON.stringify(retainedRow.agreement)),
        JSON.parse(JSON.stringify(agreement)),
      );
      assert.equal(retainedRow.settlement.kind, role === 'ali' ? 'claim' : 'refund');
      assert.equal(retainedRow.settlement.txId, transaction.txID());
      assert.match(retainedRow.settlement.confirmedRound, /^[1-9][0-9]*$/);
      const { agreement: publicAgreement, ...publicInventory } = retainedRow;
      assert.doesNotMatch(JSON.stringify(publicAgreement), /private|ciphertext|psbt/);
      assert.doesNotMatch(JSON.stringify(publicInventory), /private|signature|ciphertext|psbt/);
      assert.equal(state.shareUnlocks, 1);
      assert.equal(state.queries.length, queriesBeforeInventory);
      assert.deepEqual(state.data, beforeInventory);
      const inventoryJournalKey = Object.keys(state.data).find((key) =>
        key.startsWith('leakswapBitcoinLifecycle:'),
      );
      delete state.data[inventoryJournalKey];
      assert.equal((await inventory.listSavedBitcoinSwaps(secret))[0].state, 'accepted');
      assert.equal((await inventory.listSavedBitcoinSwaps(secret))[0].appId, null);
      state.data[inventoryJournalKey] = { ...beforeInventory[inventoryJournalKey], iv: [] };
      await assert.rejects(inventory.listSavedBitcoinSwaps(secret), /Invalid encrypted Bitcoin/);
      state.data[inventoryJournalKey] = beforeInventory[inventoryJournalKey];
      const resumedControl = await afterControlRestart.reviewBitcoinLifecycle(
        await afterControlRestart.prepareBitcoinLifecycle(retain, secret, site),
        secret,
        site,
      );
      assert.equal(
        (await afterControlRestart.executeBitcoinRecovery(resumedControl, secret, site)).retained,
        true,
      );
      assert.equal(state.shareUnlocks, 1);
      assert.equal(state.broadcasts.length, broadcastsBeforeControl);
      await assert.rejects(
        afterControlRestart.prepareBitcoinLifecycle(
          { ...params, action: role === 'ali' ? 'refund' : 'claim' },
          secret,
          site,
        ),
        /Revealing your share is forbidden/,
      );
      const previousUnlocks = state.shareUnlocks;
      const reviewed = await api.reviewBitcoinLifecycle(
        await api.prepareBitcoinLifecycle(request, secret, site),
        secret,
        site,
      );
      assert.equal(state.shareUnlocks, previousUnlocks);
      assert.equal(reviewed.payment.recipient, state.wallet.address);
      assert.equal(reviewed.payment.change, 0n);
      state.loseResponse = true;
      await assert.rejects(
        api.executeBitcoinRecovery(reviewed, secret, site),
        /recovery outcome is uncertain/,
      );
      assert.equal(state.shareUnlocks, previousUnlocks + 1);
      const sends = state.broadcasts.length;
      const restarted = load();
      const resumed = await restarted.reviewBitcoinLifecycle(
        await restarted.prepareBitcoinLifecycle(request, secret, site),
        secret,
        site,
      );
      const receipt = await restarted.executeBitcoinRecovery(resumed, secret, site);
      assert.equal(receipt.action, 'recover');
      assert.equal(receipt.status, 'pending');
      assert.equal(state.broadcasts.length, sends);
      assert.equal(state.shareUnlocks, previousUnlocks + 1);
      assert.doesNotMatch(JSON.stringify(receipt), /private|share|psbt/);
      const transferRow = (await load('swapInventory').listSavedBitcoinSwaps(secret))[0];
      assert.equal(transferRow.state, 'transfer-saved');
      assert.equal(transferRow.transferTxId, receipt.txid);
      assert.equal(transferRow.settlementTxId, transaction.txID());
      assert.equal(transferRow.settlement.txId, transaction.txID());
      assert.equal(transferRow.settlement.confirmedRound, '201');
      assert.doesNotMatch(
        JSON.stringify(transferRow).replace(/"signature":"[0-9a-f]+"/g, ''),
        /private|ciphertext|psbt|signed/,
      );
      const sealed = async (value, password = secret) => {
        const encrypted = await seedVault.encryptSeed(
          new TextEncoder().encode(JSON.stringify(value)),
          password,
        );
        return {
          version: 1,
          ciphertext: [...new Uint8Array(encrypted.encryptedSeed)],
          salt: [...encrypted.salt],
          iv: [...encrypted.iv],
        };
      };
      const ownPublicKey =
        role === 'ali'
          ? agreement.offer.payload.aliPublicKey
          : agreement.acceptance.payload.xinPublicKey;
      const backupData = {
        ...structuredClone(state.data),
        [`leakswapBitcoinShare:${params.agreementDigest}:${role}:${state.algoAddress}`]:
          await sealed({
            version: 1,
            role,
            offer: agreement.offer.payload,
            algoAddress: state.algoAddress,
            origin: site,
            publicKey: ownPublicKey,
            privateKey: hex(role === 'ali' ? aliShare : xinShare),
          }),
        [`leakswapBitcoinHandshake:${agreement.offer.payload.algoGenesisHash}:${state.algoAddress}:${params.agreementDigest}:${role === 'ali' ? 'accepted' : 'accept'}`]:
          await sealed({ version: 1, origin: site, ...agreement }),
      };
      const storage = (data) => ({
        data,
        writes: 0,
        get: async (key) => structuredClone(key === null ? data : { [key]: data[key] }),
        async set(items) {
          this.writes++;
          Object.assign(data, structuredClone(items));
        },
      });
      const backup = await exportSwapBackup(storage(backupData), secret, 'backup-only-password');
      const target = storage({});
      assert.equal(
        await restoreSwapBackup(target, backup, 'backup-only-password', 'new-fixture-password'),
        3,
      );
      const journalKey = Object.keys(target.data).find((key) =>
        key.startsWith('leakswapBitcoinLifecycle:'),
      );
      const envelope = target.data[journalKey];
      const plaintext = await seedVault.decryptSeed(
        new Uint8Array(envelope.ciphertext).buffer,
        'new-fixture-password',
        new Uint8Array(envelope.salt),
        new Uint8Array(envelope.iv),
      );
      const journal = JSON.parse(new TextDecoder().decode(plaintext));
      plaintext.fill(0);
      assert.equal(journal.recovery.signed, state.broadcasts.at(-1));
      const liveData = state.data;
      const unlocksBeforeRestore = state.shareUnlocks;
      const signaturesBeforeRestore = state.signatures;
      state.data = target.data;
      const freshApi = load();
      const restoredReview = await freshApi.reviewBitcoinLifecycle(
        await freshApi.prepareBitcoinLifecycle(request, 'new-fixture-password', site),
        'new-fixture-password',
        site,
      );
      const restoredReceipt = await freshApi.executeBitcoinRecovery(
        restoredReview,
        'new-fixture-password',
        site,
      );
      assert.equal(restoredReceipt.txid, receipt.txid);
      assert.equal(state.shareUnlocks, unlocksBeforeRestore);
      assert.equal(state.signatures, signaturesBeforeRestore);
      assert.equal(state.broadcasts.length, sends);
      state.data = liveData;
      const retainedJournal = { ...journal };
      delete retainedJournal.recovery;
      const oldBackup = await exportSwapBackup(
        storage({ ...backupData, [journalKey]: await sealed(retainedJournal) }),
        secret,
        'backup-only-password',
      );
      await assert.rejects(
        restoreSwapBackup(target, oldBackup, 'backup-only-password', 'new-fixture-password'),
        /empty swap store/,
      );
      const staleTarget = storage({});
      await restoreSwapBackup(
        staleTarget,
        oldBackup,
        'backup-only-password',
        'new-fixture-password',
      );
      state.data = staleTarget.data;
      const staleApi = load();
      assert.equal(
        (await load('swapInventory').listSavedBitcoinSwaps('new-fixture-password'))[0].state,
        'retained',
      );
      await assert.rejects(
        staleApi.reviewBitcoinLifecycle(
          await staleApi.prepareBitcoinLifecycle(retain, 'new-fixture-password', site),
          'new-fixture-password',
          site,
        ),
        /confirmed, unspent Bitcoin deposit/,
      );
      await assert.rejects(
        staleApi.prepareBitcoinLifecycle(
          { ...params, action: role === 'ali' ? 'refund' : 'claim' },
          'new-fixture-password',
          site,
        ),
        /Revealing your share is forbidden/,
      );
      assert.equal(state.shareUnlocks, unlocksBeforeRestore);
      assert.equal(state.signatures, signaturesBeforeRestore);
      assert.equal(state.broadcasts.length, sends);
      state.data = liveData;
      const signatureHex = hex(
        Transaction.fromRaw(Buffer.from(journal.recovery.signed, 'hex')).getInput(0)
          .finalScriptWitness[0],
      );
      const badSignature = Buffer.from(signatureHex, 'hex');
      badSignature[10] ^= 1;
      journal.recovery.signed = journal.recovery.signed.replace(signatureHex, hex(badSignature));
      const entries = [];
      for (const [key, encrypted] of Object.entries(backupData)) {
        if (key === journalKey) {
          entries.push([key, journal]);
          continue;
        }
        const plain = await seedVault.decryptSeed(
          new Uint8Array(encrypted.ciphertext).buffer,
          secret,
          new Uint8Array(encrypted.salt),
          new Uint8Array(encrypted.iv),
        );
        entries.push([key, JSON.parse(new TextDecoder().decode(plain))]);
        plain.fill(0);
      }
      const hostile = JSON.stringify({
        format: 'zebgen-swap-backup',
        version: 1,
        kdf: 'PBKDF2-SHA256-600000',
        envelope: await sealed(
          { format: 'zebgen-swap-backup', version: 1, entries },
          'backup-only-password',
        ),
      });
      const rejected = storage({});
      await assert.rejects(
        restoreSwapBackup(rejected, hostile, 'backup-only-password', 'new-fixture-password'),
      );
      assert.equal(rejected.writes, 0);
    }
});

test('saveLeakSwap binds one verified Bitcoin application per agreement and party', async () => {
  const { api, state, params, agreement } = fixture();
  const save = (appId = '123') =>
    api.saveBitcoinSwapApplication(params.agreementDigest, appId, secret, site);
  const journals = () =>
    Object.keys(state.data).filter((key) => key.startsWith('leakswapBitcoinLifecycle:'));
  state.amount = 0n;
  await assert.rejects(save(), /not correctly funded/);
  state.amount = 1000000n;
  state.appMismatch = true;
  await assert.rejects(save(), /does not match/);
  assert.deepEqual(journals(), []);
  state.appMismatch = false;
  await save();
  const [key] = journals();
  const envelope = state.data[key];
  assert.deepEqual(await seedVault.openRecord(envelope, secret, 'journal'), {
    version: 1,
    agreementDigest: params.agreementDigest,
    algoGenesisHash: agreement.offer.payload.algoGenesisHash,
    algoAddress: state.algoAddress,
    origin: site,
    appId: '123',
  });
  await save();
  assert.equal(state.data[key], envelope);
  await assert.rejects(save('124'), /another application/);
  assert.equal(state.data[key], envelope);
  await api.prepareBitcoinLifecycle(params, secret, site);
  state.algoAddress = agreement.offer.payload.aliAlgoAddress;
  state.amount = 0n;
  state.appMismatch = true;
  await assert.rejects(save(), /does not match/);
  state.appMismatch = false;
  await save();
  assert.equal(journals().length, 2);
});

test('Bitcoin inspection needs only the saved app binding and discovers the settlement from history or LocalNet blocks', async () => {
  for (const indexerOffline of [false, true]) {
    const { api, state, params, agreement, xinShare, ali } = fixture();
    state.algoAddress = agreement.offer.payload.aliAlgoAddress;
    const suggestedParams = {
      genesisHash: state.genesis,
      genesisID: 'localnet',
      minFee: 1000n,
      fee: 1000n,
      firstValid: 150n,
      lastValid: 3000n,
    };
    const noise = algosdk.makeApplicationNoOpTxnFromObject({
      sender: ali.addr,
      appIndex: 123n,
      suggestedParams,
    });
    const claim = lifecycle.buildBitcoinContractAction(
      agreement,
      123n,
      'claim',
      { ...suggestedParams, firstValid: 200n },
      200n,
      true,
      10000n,
      leakySignSecp256k1(
        secp256k1SettlementDigest(algosdk.getApplicationAddress(123n).publicKey),
        xinShare,
      ),
    )[1];
    for (const [round, transaction] of [
      [150n, noise],
      [201n, claim],
    ]) {
      state.pending.set(transaction.txID(), { confirmedRound: round, txn: { txn: transaction } });
      state.blocks.set(round, {
        header: { round, genesisHash: state.genesis, genesisID: 'localnet' },
        payset: [{ signedTxn: { signedTxn: { txn: transaction } } }],
      });
    }
    Object.assign(state, { round: 201n, indexerOffline, history: [noise.txID()] });
    const inspect = async () =>
      api.executeBitcoinLifecycle(
        await api.reviewBitcoinLifecycle(
          await api.prepareBitcoinLifecycle({ ...params, action: 'inspect' }, secret, site),
          secret,
          site,
        ),
        secret,
        site,
      );
    await assert.rejects(inspect(), /Original verified app context is unavailable/);
    await api.saveBitcoinSwapApplication(params.agreementDigest, '123', secret, site);
    state.appDeleted = true;
    if (!indexerOffline) await assert.rejects(inspect(), /No confirmed settlement found/);
    state.history.push(claim.txID());
    const { settlement } = await inspect();
    assert.deepEqual(
      { ...settlement },
      { kind: 'claim', txId: claim.txID(), confirmedRound: '201' },
    );
    assert.equal(state.shareUnlocks, 0);
  }
});

test('competing deposit approvals serialize across popup modules and sign/broadcast only once', async () => {
  const { api, load, state, params } = fixture();
  const otherPopup = load();
  const reviews = await Promise.all(
    [api, otherPopup].map(async (popup) =>
      popup.reviewBitcoinLifecycle(
        await popup.prepareBitcoinLifecycle(params, secret, site),
        secret,
        site,
      ),
    ),
  );
  const accessesAfterReview = state.signatures;
  const results = await Promise.all([
    api.executeBitcoinDeposit(reviews[0], secret, site),
    otherPopup.executeBitcoinDeposit(reviews[1], secret, site),
  ]);
  assert.equal(results[0].txid, results[1].txid);
  assert.equal(state.signatures - accessesAfterReview, 1);
  assert.equal(state.broadcasts.length, 1);
  assert.equal(state.shareUnlocks, 0);
});

test('Ready rechecks mature unspent BTC after review and blocks a reorg before signing', async () => {
  for (const reorg of [true, false]) {
    const { api, state, params, agreement, destination, deposit } = fixture();
    state.algoAddress = agreement.offer.payload.aliAlgoAddress;
    const funded = new Transaction();
    funded.addInput({ txid: '23'.repeat(32), index: 0 });
    funded.addOutput({ script: deposit.script, amount: 100000n });
    destination.outputs = [
      {
        txid: funded.id,
        index: 0,
        amount: 100000n,
        blockHeight: 100,
        previousTransaction: funded.unsignedTx,
      },
    ];
    const prepared = await api.prepareBitcoinLifecycle(
      { ...params, action: 'ready' },
      secret,
      site,
    );
    const reviewed = await api.reviewBitcoinLifecycle(prepared, secret, site);
    assert.equal(state.algoSignatures, 0);
    assert.equal(state.shareUnlocks, 0);
    if (reorg) destination.outputs[0].blockHeight = undefined;
    if (reorg) {
      await assert.rejects(
        api.executeBitcoinContractAction(reviewed, secret, site),
        /reorged|funding changed/,
      );
      assert.equal(state.algoSignatures, 0);
      assert.equal(state.simulations, 0);
    } else {
      const receipt = await api.executeBitcoinContractAction(reviewed, secret, site);
      assert.equal(receipt.action, 'ready');
      assert.equal(state.ready, true);
      assert.equal(state.shareUnlocks, 0);
      assert.equal(state.algoBroadcasts.length, 1);
    }
  }
});

test('refund approval is the first revealing boundary and a lost confirmed result resumes after app deletion', async () => {
  const { api, load, state, params, agreement } = fixture();
  state.algoAddress = agreement.offer.payload.aliAlgoAddress;
  const request = { ...params, action: 'refund' };
  const prepared = await api.prepareBitcoinLifecycle(request, secret, site);
  const reviewed = await api.reviewBitcoinLifecycle(prepared, secret, site);
  assert.equal(state.shareUnlocks, 0);
  assert.equal(state.simulations, 0);
  assert.deepEqual(state.queries, []);
  state.algoLoseResponse = true;
  await assert.rejects(
    api.executeBitcoinContractAction(reviewed, secret, site),
    /outcome is uncertain/,
  );
  assert.equal(state.shareUnlocks, 1);
  assert.equal(state.simulations, 1);
  assert.equal(state.algoBroadcasts.length, 1);
  assert.equal(state.appDeleted, true);
  state.round = 2500n;
  const restarted = load();
  const resumed = await restarted.reviewBitcoinLifecycle(
    await restarted.prepareBitcoinLifecycle(request, secret, site),
    secret,
    site,
  );
  const receipt = await restarted.executeBitcoinContractAction(resumed, secret, site);
  assert.equal(receipt.action, 'refund');
  assert.equal(state.shareUnlocks, 1);
  assert.equal(state.algoSignatures, 1);
  assert.equal(state.algoBroadcasts.length, 1);
});

test('punish refunds ALGO without unlocking any Bitcoin swap share or querying BTC addresses', async () => {
  const { api, state, params, agreement } = fixture();
  state.algoAddress = agreement.offer.payload.aliAlgoAddress;
  state.round = 2000n;
  const request = { ...params, action: 'punish' };
  const reviewed = await api.reviewBitcoinLifecycle(
    await api.prepareBitcoinLifecycle(request, secret, site),
    secret,
    site,
  );
  const receipt = await api.executeBitcoinContractAction(reviewed, secret, site);
  assert.equal(receipt.action, 'punish');
  assert.equal(state.shareUnlocks, 0);
  assert.deepEqual(state.queries, []);
  const call = algosdk.decodeSignedTransaction(Buffer.from(state.algoBroadcasts[0][1], 'base64'))
    .txn.applicationCall;
  assert.equal(call.appArgs.length, 1);
});

test('automatic BTC fees query only after consent, enforce a wallet cap and never fall back', async () => {
  const { api, state, params } = fixture();
  const automatic = { ...params, feeRate: 'auto', maxFeeSatoshis: 'auto' };
  const prepared = await api.prepareBitcoinLifecycle(automatic, secret, site);
  assert.equal(state.queries.length, 0);
  assert.equal(state.estimateCalls, undefined);
  const reviewed = await api.reviewBitcoinLifecycle(prepared, secret, site);
  assert.equal(state.estimateCalls, 1);
  assert.equal(reviewed.payment.feeRate, 2n);
  assert.equal(reviewed.payment.maxFee, 1000n);
  assert.equal(state.broadcasts.length, 0);
  state.failEstimate = true;
  await assert.rejects(
    api.reviewBitcoinLifecycle(prepared, secret, site),
    /no fee estimate.*no other server was queried/,
  );
  assert.equal(state.estimateCalls, 2);
  assert.equal(state.broadcasts.length, 0);
  state.failEstimate = false;
  state.estimateRate = 10000n;
  await assert.rejects(
    api.reviewBitcoinLifecycle(prepared, secret, site),
    /fee exceeds|funds|balance/i,
  );
  assert.equal(state.broadcasts.length, 0);
  await api.executeBitcoinDeposit(reviewed, secret, site);
  assert.equal(state.broadcasts.length, 1);
});

test('Bitcoin node consent preparation performs no BTC address queries or writes', async () => {
  const { api, state, params, deposit } = fixture();
  const prepared = await api.prepareBitcoinLifecycle(params, secret, site);
  assert.equal(prepared.depositAddress, deposit.address);
  assert.deepEqual(state.queries, []);
  assert.deepEqual(state.data, {});
  state.amount--;
  await assert.rejects(api.prepareBitcoinLifecycle(params, secret, site), /not correctly funded/);
  state.amount++;
  state.wallet = { ...state.wallet, network: 'signet' };
  await assert.rejects(
    api.prepareBitcoinLifecycle(params, secret, site),
    /ordinary Bitcoin wallet/,
  );
});

test('BTC deposit persists signed bytes before broadcast and recovers a lost response after restart and expiry', async () => {
  const harness = fixture();
  const { api, state, params, deposit } = harness;
  const prepared = await api.prepareBitcoinLifecycle(params, secret, site);
  const reviewed = await api.reviewBitcoinLifecycle(prepared, secret, site);
  assert.equal(reviewed.payment.recipient, deposit.address);
  state.loseResponse = true;
  await assert.rejects(api.executeBitcoinDeposit(reviewed, secret, site), /outcome is uncertain/);
  assert.equal(state.broadcasts.length, 1);
  assert.doesNotMatch(JSON.stringify(state.data), /privateKey|psbt|satoshis/);
  state.round = 1100n;
  const restarted = harness.load();
  const resumed = await restarted.prepareBitcoinLifecycle(params, secret, site);
  const retry = await restarted.reviewBitcoinLifecycle(resumed, secret, site);
  const receipt = await restarted.executeBitcoinDeposit(retry, secret, site);
  assert.equal(receipt.status, 'pending');
  assert.equal(receipt.txid, Transaction.fromRaw(Buffer.from(state.broadcasts[0], 'hex')).id);
  assert.equal(state.broadcasts.length, 1);
});

test('BTC storage failure, stale inputs and changed nodes prevent any broadcast', async () => {
  for (const failure of ['storage', 'spent', 'settings', 'endpoint']) {
    const { api, state, params, source } = fixture();
    const prepared = await api.prepareBitcoinLifecycle(params, secret, site);
    const reviewed = await api.reviewBitcoinLifecycle(prepared, secret, site);
    if (failure === 'storage') state.failWrites = true;
    if (failure === 'spent') source.outputs = [];
    if (failure === 'settings') state.settingsChanged = true;
    if (failure === 'endpoint') state.node = 'https://different.invalid';
    await assert.rejects(api.executeBitcoinDeposit(reviewed, secret, site));
    assert.equal(state.broadcasts.length, 0);
  }
});

test('uncertain BTC broadcast can only retry identical saved bytes and cannot replace spent inputs', async () => {
  const { api, state, params, source } = fixture();
  state.loseResponse = true;
  state.acceptBroadcast = false;
  const reviewed = await api.reviewBitcoinLifecycle(
    await api.prepareBitcoinLifecycle(params, secret, site),
    secret,
    site,
  );
  await assert.rejects(api.executeBitcoinDeposit(reviewed, secret, site), /uncertain/);
  state.loseResponse = false;
  const resumed = await api.reviewBitcoinLifecycle(
    await api.prepareBitcoinLifecycle(params, secret, site),
    secret,
    site,
  );
  await api.executeBitcoinDeposit(resumed, secret, site);
  assert.equal(state.broadcasts.length, 2);
  assert.equal(state.broadcasts[0], state.broadcasts[1]);
  source.outputs = [];
  await assert.rejects(api.executeBitcoinDeposit(resumed, secret, site), /spent|reorged|mature/);
  assert.equal(state.broadcasts.length, 2);
});
