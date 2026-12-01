import assert from 'node:assert/strict';
import test from 'node:test';
import algosdk from 'algosdk';
import {
  checkAgreementEscrowPayment,
  checkAgreementSponsorPayment,
  checkAgreementAssetTransfer,
  assertSafeSigningRequest,
  agreementEscrowFunded,
  assertAgreementEscrowFunding,
  agreementSponsorFunding,
} from '../lib/wallet/swapAgreementTransactions.ts';
import { assertAgreementState, assertAgreementFunding } from 'leakswap-utils/dist/swapAgreement.js';
import {
  assertDeploymentTransaction,
  buildSwapDeployment,
  moneroDeployTerms,
} from '../lib/swap/deployment.ts';

const agreement = {
  offer: {
    payload: {
      deadlineUnit: 'round',
      createdRound: 100,
      algoGenesisHash: 'genesis',
      moneroNetwork: 'regtest',
      aliAlgoAddress: 'ali',
      aliPublicSpendKey: 'ali-key',
      t0: 200,
      t1: 300,
      algoAmount: '10000000',
    },
  },
  acceptance: { payload: { xinAlgoAddress: 'xin', xinPublicSpendKey: 'xin-key' } },
};
const state = {
  deadlineUnit: 'round',
  genesisHash: 'genesis',
  moneroNetwork: 'regtest',
  aliAddress: 'ali',
  xinAddress: 'xin',
  aliPublicSpendKey: 'ali-key',
  xinPublicSpendKey: 'xin-key',
  t0: 200,
  t1: 300,
};

test('agreement binds networks, parties, keys and exact round deadlines', () => {
  assert.doesNotThrow(() => assertAgreementState(agreement, state));
  for (const [field, value] of Object.entries(state)) {
    assert.throws(
      () =>
        assertAgreementState(agreement, {
          ...state,
          [field]: typeof value === 'number' ? value + 1 : value + '-changed',
        }),
      /authenticated agreement/,
    );
  }
});

test('agreement state must explicitly match the signed deadline unit', () => {
  const round = {
    ...agreement,
    offer: { payload: { ...agreement.offer.payload, deadlineUnit: 'round', createdRound: 100 } },
  };
  assert.throws(
    () => assertAgreementState(round, { ...state, deadlineUnit: undefined }),
    /authenticated agreement/,
  );
  assert.doesNotThrow(() => assertAgreementState(round, { ...state, deadlineUnit: 'round' }));
  assert.throws(
    () =>
      assertAgreementState(
        {
          ...agreement,
          offer: { payload: { ...agreement.offer.payload, deadlineUnit: undefined } },
        },
        state,
      ),
    /authenticated agreement/,
  );
});

test('agreement requires exact ALGO amount, not a maximum or minimum', () => {
  assert.doesNotThrow(() => assertAgreementFunding(agreement, 10000000n));
  for (const amount of [0n, 9999999n, 10000001n])
    assert.throws(() => assertAgreementFunding(agreement, amount), /authenticated amount/);
});

test('ASA funding binds exact token units independently of ALGO reserves and sponsor funds', () => {
  const ali = algosdk.generateAccount();
  const sponsor = algosdk.generateAccount();
  const bound = {
    ...agreement,
    offer: {
      payload: {
        ...agreement.offer.payload,
        algoAmount: undefined,
        contract: 'asa',
        aliAlgoAddress: ali.addr.toString(),
        asset: { id: '10458941', amount: '123456789', decimals: 6 },
      },
    },
  };
  const suggestedParams = { fee: 1000n, flatFee: true, firstValid: 1n, lastValid: 100n };
  const transfer = (changes = {}) =>
    algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
      sender: ali.addr,
      receiver: algosdk.getApplicationAddress(123n),
      assetIndex: 10458941n,
      amount: 123456789n,
      suggestedParams,
      ...changes,
    });
  assert.doesNotThrow(() => checkAgreementAssetTransfer(transfer(), bound, 123n));
  assert.throws(() => assertSafeSigningRequest([transfer()], [0]), /Only payment/);
  assert.doesNotThrow(() => assertSafeSigningRequest([transfer()], [0], bound));
  for (const changes of [
    { amount: 0n },
    { amount: 123456788n },
    { amount: 123456790n },
    { assetIndex: 31566704n },
    { sender: sponsor.addr },
    { receiver: sponsor.addr },
    { closeRemainderTo: sponsor.addr },
    { assetSender: sponsor.addr },
    { rekeyTo: sponsor.addr },
  ])
    assert.throws(() => checkAgreementAssetTransfer(transfer(changes), bound, 123n));
  for (const changes of [
    { assetIndex: 31566704n },
    { closeRemainderTo: sponsor.addr },
    { assetSender: sponsor.addr },
    { rekeyTo: sponsor.addr },
  ])
    assert.throws(() => assertSafeSigningRequest([transfer(changes)], [0], bound));
  assert.equal(agreementSponsorFunding(bound), 320000n);
  const payment = (receiver, amount) =>
    algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender: ali.addr,
      receiver,
      amount,
      suggestedParams,
    });
  assert.doesNotThrow(() =>
    checkAgreementSponsorPayment(payment(sponsor.addr, 320000n), bound, sponsor.addr.toString()),
  );
  assert.throws(() =>
    checkAgreementSponsorPayment(payment(sponsor.addr, 210000n), bound, sponsor.addr.toString()),
  );
  assert.doesNotThrow(() =>
    checkAgreementEscrowPayment(payment(algosdk.getApplicationAddress(123n), 200000n), bound, 123n),
  );
  assert.throws(() =>
    checkAgreementEscrowPayment(
      payment(algosdk.getApplicationAddress(123n), 123456789n),
      bound,
      123n,
    ),
  );
  const account = {
    amount: 999999999999n,
    assets: [{ assetId: 10458941n, amount: 123456789n, isFrozen: false }],
  };
  assert.doesNotThrow(() => assertAgreementEscrowFunding(account, bound));
  assert.equal(agreementEscrowFunded({ amount: account.amount }, bound), false);
  assert.equal(
    agreementEscrowFunded(
      { ...account, assets: [{ ...account.assets[0], amount: 123456788n }] },
      bound,
    ),
    false,
  );
  assert.equal(
    agreementEscrowFunded(
      { ...account, assets: [{ ...account.assets[0], amount: 123456790n }] },
      bound,
    ),
    true,
  );
  assert.throws(
    () =>
      assertAgreementEscrowFunding(
        { ...account, assets: [{ ...account.assets[0], isFrozen: true }] },
        bound,
      ),
    /frozen/,
  );
});

test('sponsor funding covers ready and the 8000 pooled claim fee for a zero-balance Xin', () => {
  const ali = algosdk.generateAccount();
  const sponsor = algosdk.generateAccount();
  const bound = {
    ...agreement,
    offer: { payload: { ...agreement.offer.payload, aliAlgoAddress: ali.addr.toString() } },
  };
  const suggestedParams = { fee: 1000n, flatFee: true, firstValid: 1n, lastValid: 100n };
  const payment = (amount, changes = {}) =>
    algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender: ali.addr,
      receiver: sponsor.addr,
      amount,
      suggestedParams,
      ...changes,
    });
  assert.doesNotThrow(() =>
    checkAgreementSponsorPayment(payment(210000n), bound, sponsor.addr.toString()),
  );
  assert.equal(210000n - 102000n - 8000n, 100000n);
  assert.ok(209000n - 102000n - 8000n < 100000n);
  for (const amount of [204000n, 209000n, 209999n, 210001n]) {
    assert.throws(
      () => checkAgreementSponsorPayment(payment(amount), bound, sponsor.addr.toString()),
      /sponsor funding/,
    );
  }
  for (const changes of [{ sender: sponsor.addr }, { receiver: ali.addr }]) {
    assert.throws(
      () => checkAgreementSponsorPayment(payment(210000n, changes), bound, sponsor.addr.toString()),
      /sponsor funding/,
    );
  }
});

test('XMR deployment bytes must preserve agreed keys, accounts, network, asset and deadlines', async () => {
  const ali = algosdk.generateAccount();
  const xin = algosdk.generateAccount();
  const genesisHash = Buffer.from('SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=', 'base64');
  const native = {
    offer: {
      payload: {
        offerId: 'ab'.repeat(16),
        createdAt: 1,
        algoGenesisHash: Buffer.from(genesisHash).toString('base64'),
        moneroNetwork: 'stagenet',
        algoAmount: '10000000',
        xmrAmount: '1000000000000',
        t0: 3000,
        t1: 4500,
        aliAlgoAddress: ali.addr.toString(),
        aliPublicSpendKey: '02'.repeat(32),
        aliPrivateViewKey: '04'.repeat(32),
        deadlineUnit: 'round',
        createdRound: 100,
      },
    },
    acceptance: {
      payload: { xinAlgoAddress: xin.addr.toString(), xinPublicSpendKey: '03'.repeat(32) },
    },
  };
  const { algoAmount, ...common } = native.offer.payload;
  void algoAmount;
  const asa = {
    ...native,
    offer: {
      payload: {
        ...common,
        contract: 'asa',
        asset: { id: '10458941', amount: '123456789', decimals: 6 },
        feePolicy: 'asa-0.5%-if-eligible',
        reservePolicy: 'return-to-ali',
      },
    },
  };
  const params = { minFee: 1000n, fee: 0n, firstValid: 100n, lastValid: 1100n, genesisHash };
  for (const [agreement, other] of [
    [native, asa],
    [asa, native],
  ]) {
    const terms = await moneroDeployTerms(agreement);
    const transaction = buildSwapDeployment(terms, params, 100, 1000n);
    assert.equal(transaction.fee, 1000n);
    assert.equal(transaction.lastValid, 120n);
    assertDeploymentTransaction(transaction, terms, 1000n);
    const otherTerms = await moneroDeployTerms(other);
    assert.throws(() => assertDeploymentTransaction(transaction, otherTerms, 1000n));
    // The last allowed deploy round leaves 1200 rounds before the deposit deadline.
    assert.doesNotThrow(() => buildSwapDeployment(terms, params, 1800, 1000n));
    assert.throws(() => buildSwapDeployment(terms, params, 1801, 1000n), /safety window/);
    for (const mutate of [
      (copy) => (copy.applicationCall.appArgs[1][2] ^= 1),
      (copy) => (copy.applicationCall.accounts[0] = algosdk.generateAccount().addr),
      (copy) => (copy.applicationCall.appArgs[3][2] ^= 1),
      (copy) => (copy.applicationCall.appArgs[4][7] ^= 1),
      (copy) => (copy.applicationCall.appArgs[5][7] ^= 1),
      (copy) => (copy.genesisHash = new Uint8Array(32)),
      (copy) => (copy.applicationCall.approvalProgram[20] ^= 1),
      ...(terms.asset
        ? [
            (copy) => copy.applicationCall.foreignAssets[0]++,
            (copy) => (copy.applicationCall.appArgs[7][7] ^= 1),
          ]
        : []),
    ]) {
      const copy = algosdk.decodeUnsignedTransaction(transaction.toByte());
      mutate(copy);
      assert.throws(() => assertDeploymentTransaction(copy, terms, 1000n));
    }
  }
});
