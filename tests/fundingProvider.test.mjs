import assert from 'node:assert/strict';
import test from 'node:test';
import algosdk from 'algosdk';
import bitcoinArtifact from '../lib/bitcoin/contracts/NativeLeakSwap.json' with { type: 'json' };
import { rejectGenericBitcoinDeployment } from '../lib/bitcoin/deployment.ts';

import {
  fundingRestoreHeight,
  validateFundingParams,
  validateProviderRequest,
} from '../lib/provider/fundingValidation.ts';

const params = {
  counterpartyPrivateViewKey: '01'.repeat(32),
  counterpartyPublicSpendKey: '02'.repeat(32),
};

test('connection chain scopes accept supported chains only and reject account overrides', () => {
  for (const value of [
    undefined,
    {},
    { chains: ['algorand', 'bitcoin'] },
    { chains: ['algorand', 'monero'] },
  ])
    assert.doesNotThrow(() => validateProviderRequest('connect', value));
  for (const value of [
    null,
    1,
    'algorand',
    [],
    { chains: [] },
    { chains: ['bitcoin'] },
    { chains: 'bitcoin' },
    { chains: ['algorand', 'ethereum'] },
    { chains: ['algorand', 'algorand'] },
    { chains: ['algorand'], moneroAddress: 'secret' },
    { chains: ['algorand', null] },
  ])
    assert.throws(() => validateProviderRequest('connect', value));
});

test('Bitcoin deployment accepts only a saved agreement digest and an explicit bounded fee', () => {
  const request = { agreementDigest: 'ab'.repeat(32), maxFeeMicroAlgos: '8000' };
  assert.doesNotThrow(() => validateProviderRequest('deployBitcoinSwap', request));
  for (const value of [
    null,
    [],
    {},
    { ...request, approvalProgram: 'AA==' },
    { ...request, origin: 'https://other.invalid' },
    { ...request, agreementDigest: 'wrong' },
    ...['0', '-1', '1.5', '08000', '1000001', 8000].map((maxFeeMicroAlgos) => ({
      ...request,
      maxFeeMicroAlgos,
    })),
  ])
    assert.throws(() => validateProviderRequest('deployBitcoinSwap', value));
});

test('generic Algorand signing cannot bypass the Bitcoin deployment approval and journal', () => {
  const funding = { agreementDigest: 'ab'.repeat(32), maxFeeMicroAlgos: '2000' };
  assert.doesNotThrow(() => validateProviderRequest('fundBitcoinSwap', funding));
  for (const value of [
    null,
    {},
    { ...funding, appId: '123' },
    { ...funding, txns: [] },
    { ...funding, sponsorAddress: algosdk.generateAccount().addr.toString() },
    { ...funding, amount: '1' },
    { ...funding, origin: 'https://other.invalid' },
    ...['0', '-1', '02000', '1000001', 2000].map((maxFeeMicroAlgos) => ({
      ...funding,
      maxFeeMicroAlgos,
    })),
  ])
    assert.throws(() => validateProviderRequest('fundBitcoinSwap', value));
  const sender = algosdk.generateAccount().addr;
  const suggestedParams = {
    fee: 1000n,
    minFee: 1000n,
    flatFee: true,
    firstValid: 100n,
    lastValid: 200n,
    genesisHash: new Uint8Array(32),
  };
  const creation = algosdk.makeApplicationCreateTxnFromObject({
    sender,
    onComplete: algosdk.OnApplicationComplete.NoOpOC,
    approvalProgram: Buffer.from(bitcoinArtifact.approvalProgram, 'base64'),
    clearProgram: Buffer.from(bitcoinArtifact.clearProgram, 'base64'),
    numGlobalInts: 3,
    numGlobalByteSlices: 4,
    numLocalInts: 0,
    numLocalByteSlices: 0,
    suggestedParams,
  });
  const txns = [Buffer.from(creation.toByte()).toString('base64')];
  for (const agreementDigest of [undefined, 'ab'.repeat(32)])
    assert.throws(
      () => rejectGenericBitcoinDeployment({ txns, indexesToSign: [0], agreementDigest }),
      /requires deployBitcoinSwap/,
    );
  const payment = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender,
    receiver: sender,
    amount: 0n,
    suggestedParams,
  });
  assert.doesNotThrow(() =>
    validateProviderRequest('signAlgorandTransactions', {
      txns: [Buffer.from(payment.toByte()).toString('base64')],
      indexesToSign: [0],
    }),
  );
  assert.doesNotThrow(() =>
    rejectGenericBitcoinDeployment({
      txns: [Buffer.from(payment.toByte()).toString('base64')],
      indexesToSign: [0],
    }),
  );
});

test('Bitcoin handshake requests are isolated from XMR and reject malformed input before approval', () => {
  const terms = {
    bitcoin: {
      network: 'regtest',
      genesisHash: '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206',
      signetChallenge: '',
    },
    escrow: {
      contract: 'algo-secp256k1',
      amount: '5000000',
      feePolicy: 'algo-0.5%-if-eligible',
      reservePolicy: 'settlement-recipient',
    },
    deadlineUnit: 'round',
    satoshis: '1000000',
    t0: 1000,
    t1: 2000,
    policy: { confirmations: 6, fundingSafetyRounds: 100, claimSafetyRounds: 100 },
  };
  assert.doesNotThrow(() => validateProviderRequest('createBitcoinSwapInvite', terms));
  assert.throws(() => validateProviderRequest('createSwapInvite', terms));
  for (const value of [
    null,
    [],
    {},
    { ...terms, privateKey: 'secret' },
    { ...terms, satoshis: '2100000000000001' },
    { ...terms, t1: terms.t0 },
    { ...terms, policy: { ...terms.policy, confirmations: 0 } },
  ])
    assert.throws(() => validateProviderRequest('createBitcoinSwapInvite', value));
  for (const type of ['acceptBitcoinSwapInvite', 'confirmBitcoinSwapAcceptance'])
    for (const value of [
      null,
      {},
      { capsule: 'bad' },
      { capsule: 'bad', origin: 'https://other.invalid' },
    ])
      assert.throws(() => validateProviderRequest(type, value));
});

test('recovery accepts only saved app identity and an optional transaction reference', () => {
  assert.doesNotThrow(() => validateProviderRequest('recoverLeakSwapMonero', { appId: '42' }));
  assert.doesNotThrow(() =>
    validateProviderRequest('recoverLeakSwapMonero', {
      appId: '42',
      settlementTxId: 'A'.repeat(52),
    }),
  );
  for (const value of [
    null,
    [],
    {},
    { appId: '0' },
    { appId: '42', settlementTxId: 'bad' },
    { appId: '42', privateSpendKey: 'aa' },
  ]) {
    assert.throws(() => validateProviderRequest('recoverLeakSwapMonero', value));
  }
});

test('saving terminal state accepts a transaction reference but rejects malformed references', () => {
  const input = { agreementDigest: 'a'.repeat(64), appId: '42' };
  assert.doesNotThrow(() =>
    validateProviderRequest('saveLeakSwap', { ...input, settlementTxId: 'A'.repeat(52) }),
  );
  for (const settlementTxId of ['', null, 42, 'bad'])
    assert.throws(() => validateProviderRequest('saveLeakSwap', { ...input, settlementTxId }));
});

test('funding requests accept optional wallet and u32 restore heights', () => {
  for (const restoreHeight of [undefined, 0, 1, 0xffffffff]) {
    assert.doesNotThrow(() =>
      validateProviderRequest('scanCombinedMoneroFunding', {
        ...params,
        moneroWalletId: 0,
        restoreHeight,
      }),
    );
  }
});

test('funding requests reject invalid heights before approval or WASM conversion', () => {
  for (const restoreHeight of [-1, 0x100000000, 1.5, NaN, Infinity, '0', null]) {
    assert.throws(() => validateFundingParams({ ...params, restoreHeight }), /u32/);
  }
});

test('funding requests require both 32-byte keys and a valid optional wallet ID', () => {
  for (const value of [
    undefined,
    null,
    [],
    {},
    { ...params, counterpartyPrivateViewKey: 'aa' },
    { ...params, counterpartyPublicSpendKey: 'zz'.repeat(32) },
  ]) {
    assert.throws(() => validateFundingParams(value));
  }
  for (const moneroWalletId of [-1, 1.5, '1', null, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => validateFundingParams({ ...params, moneroWalletId }), /wallet ID/);
  }
});

test('restore height uses explicit input, remembered history, then zero, never a new chain tip', () => {
  assert.equal(fundingRestoreHeight(0, 900), 0);
  assert.equal(fundingRestoreHeight(100, 900), 100);
  assert.equal(fundingRestoreHeight(undefined, 900), 900);
  assert.equal(fundingRestoreHeight(undefined, undefined), 0);
  assert.throws(() => fundingRestoreHeight(undefined, 0x100000000), /u32/);
});

test('provider gate recognizes existing operations and rejects unknown requests', () => {
  for (const type of [
    'connect',
    'getAlgorandAddress',
    'getMoneroShareInfo',
    'computeCombinedMoneroAddress',
    'signAlgorandTransactions',
  ]) {
    assert.doesNotThrow(() => validateProviderRequest(type, {}));
  }
  for (const type of ['scanFunding', 'computeMoneroLeakySignature'])
    assert.throws(() => validateProviderRequest(type, params), /Unsupported/);
});

test('swap persistence provider rejects malformed identities before approval', () => {
  const saved = { agreementDigest: 'a'.repeat(64) };
  for (const chain of ['XMR', 'BTC'])
    assert.doesNotThrow(() => validateProviderRequest('listSavedSwaps', { chain }));
  for (const input of [
    undefined,
    null,
    [],
    {},
    { chain: 'ETH' },
    { chain: 'BTC', origin: 'https://hostile' },
    { chain: 'BTC', algoAddress: 'other' },
  ])
    assert.throws(() => validateProviderRequest('listSavedSwaps', input), /saved swap request/);
  assert.doesNotThrow(() => validateProviderRequest('saveLeakSwap', { ...saved, appId: '123' }));
  for (const agreementDigest of [undefined, 'a'.repeat(63)])
    assert.throws(
      () => validateProviderRequest('saveLeakSwap', { ...saved, appId: '123', agreementDigest }),
      /agreement digest/,
    );
  for (const appId of [undefined, 123, '', '0', '-1', '1.5', '18446744073709551616']) {
    assert.throws(() => validateProviderRequest('saveLeakSwap', { ...saved, appId }), /identity/);
  }
  assert.throws(
    () =>
      validateProviderRequest('saveLeakSwap', {
        ...saved,
        appId: '123',
        combinedAddress: '4'.repeat(95),
      }),
    /identity/,
  );
});

test('handshake provider accepts only structured terms and link-only responses', () => {
  const terms = {
    deadlineUnit: 'round',
    algoAmount: '10000000',
    xmrAmount: '1000000000000',
    t0: 200,
    t1: 300,
  };
  assert.doesNotThrow(() => validateProviderRequest('createSwapInvite', terms));
  const { deadlineUnit, ...legacy } = terms;
  assert.throws(
    () => validateProviderRequest('createSwapInvite', legacy),
    /Invalid swap invite terms/,
  );
  assert.throws(() => validateProviderRequest('createSwapInvite', { ...terms, createdRound: 100 }));
  for (const input of [
    null,
    'TX',
    [],
    { ...terms, bytes: 'TX' },
    { ...terms, domain: 'MX' },
    { ...terms, t0: -1 },
    { ...terms, t1: Number.MAX_SAFE_INTEGER },
    { ...terms, algoAmount: '1e7' },
  ]) {
    assert.throws(() => validateProviderRequest('createSwapInvite', input));
  }
  for (const type of ['acceptSwapInvite', 'confirmSwapAcceptance']) {
    assert.doesNotThrow(() =>
      validateProviderRequest(type, { link: 'https://app.leakswap.com/swap#invite=example' }),
    );
    for (const input of [null, {}, { link: 'url', bytes: 'TX' }, { link: 'x'.repeat(12513) }]) {
      assert.throws(() => validateProviderRequest(type, input));
    }
  }
});

test('ASA invitation provider accepts Testnet USDC terms without weakening strict field checks', () => {
  const terms = {
    contract: 'asa',
    asset: { id: '10458941', amount: '1000000', decimals: 6 },
    feePolicy: 'asa-0.5%-if-eligible',
    reservePolicy: 'return-to-ali',
    deadlineUnit: 'round',
    xmrAmount: '1000000000',
    t0: 70007300,
    t1: 70014500,
  };
  assert.doesNotThrow(() => validateProviderRequest('createSwapInvite', terms));
  for (const changes of [
    { algoAmount: '1000000' },
    { contract: 'other' },
    { feePolicy: 'none' },
    { reservePolicy: 'keep' },
    { asset: null },
    { asset: [] },
    { asset: { ...terms.asset, id: '0' } },
    { asset: { ...terms.asset, id: '18446744073709551616' } },
    { asset: { ...terms.asset, amount: '0' } },
    { asset: { ...terms.asset, amount: '18446744073709551616' } },
    { asset: { ...terms.asset, decimals: 8 } },
    { asset: { ...terms.asset, extra: true } },
    { xmrAmount: '0' },
    { t1: terms.t0 },
    { t0: 1.5 },
    { createdRound: 70000000 },
  ]) {
    assert.throws(() => validateProviderRequest('createSwapInvite', { ...terms, ...changes }));
  }
});

test('every share operation rejects malformed agreement digests before approval', () => {
  for (const type of [
    'getMoneroShareInfo',
    'computeCombinedMoneroAddress',
    'scanCombinedMoneroFunding',
  ]) {
    assert.doesNotThrow(() =>
      validateProviderRequest(type, { ...params, agreementDigest: 'ab'.repeat(32) }),
    );
    for (const agreementDigest of ['', 'AB'.repeat(32), 'aa', null, 1]) {
      assert.throws(
        () => validateProviderRequest(type, { ...params, agreementDigest }),
        /agreement digest/,
      );
    }
  }
});
