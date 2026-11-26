import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { withVerifiedAlgod } from './helpers/verifiedAlgod.mjs';
import algosdk from 'algosdk';
import * as contractActions from '../lib/swap/contractActions.ts';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { leakySign } from '../lib/wallet/leakySign.ts';
import {
  assertSafeSigningRequest,
  checkAgreementTransaction,
  assertAgreementEscrowFunding,
} from '../lib/wallet/swapAgreementTransactions.ts';
import { validateProviderRequest } from '../lib/provider/fundingValidation.ts';
import * as roundTiming from 'leakswap-utils/dist/swapTiming.js';
import {
  artifactApi,
  canonical,
  asaCanonical,
  programs,
} from './helpers/swapAgreementArtifact.mjs';

test('settlement accepts only the authenticated identity and action, not page-selected transaction fields', () => {
  const params = { agreementDigest: 'ab'.repeat(32), appId: '42', action: 'claim' };
  for (const action of ['ready', 'claim', 'refund', 'punish'])
    validateProviderRequest('settleLeakSwap', { ...params, action });
  for (const invalid of [
    null,
    [],
    {},
    { ...params, signatureHex: '00' },
    { ...params, receiver: 'attacker' },
    { ...params, action: 'recover' },
    { ...params, agreementDigest: '' },
    { ...params, appId: '0' },
    { ...params, appId: '01' },
    { ...params, appId: '18446744073709551616' },
  ]) {
    assert.throws(() => validateProviderRequest('settleLeakSwap', invalid));
  }
});

function fixture(action = 'claim', legacyDeadlines = false, asa = false) {
  const party = algosdk.generateAccount();
  const other = algosdk.generateAccount();
  const genesisHash = new Uint8Array(32).fill(1);
  const now = 100000;
  const state = {
    action,
    minFee: 1000n,
    balance: 5000000n,
    sponsorBalance: asa ? 218000n : 209000n,
    assets: asa ? [{ assetId: 10458941n, amount: 5000000n, isFrozen: false }] : undefined,
    recipientOptedIn: false,
    recipientFrozen: false,
    recipientBalance: 0n,
    ready: 1n,
    round: legacyDeadlines ? 9000000 : now,
    timestamp: now,
    ...programs(asa ? asaCanonical : canonical),
    t0: now + 3600,
    t1: now + 7200,
    wrongParty: false,
    wrongKey: false,
    wrongNetwork: false,
    verifyFailure: false,
    simulationFailure: false,
    simulationError: false,
    submitError: false,
    journalError: false,
    cancelAfterSimulation: false,
    matureAtomic: '1000000000000',
  };
  const controller = new AbortController();
  let clock = now * 1000;
  class TestDate extends Date {
    static now() {
      return clock;
    }
  }
  const calls = [];
  const errors = [];
  const publicKey = '02'.repeat(32);
  const agreement = {
    offer: {
      payload: {
        deadlineUnit: 'round',
        createdRound: 100,
        aliAlgoAddress: action === 'claim' ? other.addr.toString() : party.addr.toString(),
        aliPublicSpendKey: publicKey,
        aliPrivateViewKey: '03'.repeat(32),
        xmrAmount: '1000000000000',
        moneroRestoreHeight: 7,
        algoGenesisHash: Buffer.from(genesisHash).toString('base64'),
        algoAmount: '5000000',
      },
    },
    acceptance: {
      payload: {
        xinAlgoAddress: action === 'claim' ? party.addr.toString() : other.addr.toString(),
        xinPublicSpendKey: publicKey,
        xinPrivateViewKey: '04'.repeat(32),
      },
    },
  };
  if (asa) {
    delete agreement.offer.payload.algoAmount;
    Object.assign(agreement.offer.payload, {
      contract: 'asa',
      asset: { id: '10458941', amount: '5000000', decimals: 6 },
    });
  }
  if (legacyDeadlines) {
    delete agreement.offer.payload.deadlineUnit;
    delete agreement.offer.payload.createdRound;
  }
  const sponsor = new algosdk.LogicSigAccount(new Uint8Array([6, 129, 1]));
  let group;
  const algod = {
    getTransactionParams: () => ({
      do: async () => ({
        genesisHash: state.wrongNetwork ? new Uint8Array(32) : genesisHash,
        genesisID: 'mock',
        fee: 1000n,
        minFee: state.minFee,
        firstValid: 1n,
        lastValid: 100n,
      }),
    }),
    getApplicationByID: () => ({
      do: async () => ({
        params: {
          globalState: [
            { key: new TextEncoder().encode('aliReady'), value: { uint: state.ready } },
          ],
        },
      }),
    }),
    status: () => ({ do: async () => ({ lastRound: BigInt(state.round) }) }),
    block: (round) => {
      assert.equal(legacyDeadlines, true, 'Round settlement must not read timestamps.');
      assert.equal(round, state.round);
      return {
        do: async () => {
          if (state.blockError) throw new Error('Block unavailable');
          return { block: { header: { timestamp: state.timestamp } } };
        },
      };
    },
    accountInformation: (address) => ({
      do: async () => {
        if (asa && address.toString() === party.addr.toString()) {
          if (state.recipientError) throw state.recipientError;
          return {
            amount: state.recipientBalance,
            minBalance: state.recipientOptedIn ? 200000n : 100000n,
            assets: state.recipientOptedIn
              ? [{ assetId: 10458941n, amount: 0n, isFrozen: state.recipientFrozen }]
              : [],
          };
        }
        return {
          amount:
            address.toString() === sponsor.address().toString()
              ? state.sponsorBalance
              : state.balance,
          assets: state.assets,
        };
      },
    }),
    simulateTransactions: (request) => ({
      do: async () => {
        calls.push('simulate');
        group = request.txnGroups[0].txns;
        if (state.cancelAfterSimulation) controller.abort();
        if (state.expireAfterSimulation) {
          if (legacyDeadlines) state.timestamp = state.t0 + 1;
          else state.round = state.t0 + 1;
        }
        if (state.clockJumpAfterSimulation) clock = 9999999999999;
        if (state.simulationError) throw new Error(state.nodeMessage ?? 'node request rejected');
        return {
          txnGroups: [
            {
              ...(state.simulationFailure
                ? { failureMessage: state.nodeMessage ?? 'rejected', failedAt: [1] }
                : {}),
            },
          ],
        };
      },
    }),
    sendRawTransaction: (blobs) => ({
      do: async () => {
        calls.push('broadcast');
        assert.equal(blobs.length, group.length);
        if (state.submitError) throw new Error('lost response');
      },
    }),
  };
  const settings = {
    algorand: { network: 'localnet', algod: { server: 'local' } },
    monero: { network: 'regtest', networkType: 'stagenet' },
  };
  const api = {};
  const dependencies = {
    algosdk: {
      ...algosdk,
      Algodv2: function () {
        return algod;
      },
      waitForConfirmation: async () => {
        calls.push('confirm');
        return { confirmedRound: 2n };
      },
    },
    '@noble/hashes/utils.js': { bytesToHex, hexToBytes },
    '../network/networkStore': { getNetworkSettings: async () => settings },
    '../network/chainIdentity': { verifyAlgorandGenesis: () => {} },
    '../provider/base64': { bytesToBase64: (bytes) => Buffer.from(bytes).toString('base64') },
    '../provider/fundingValidation': { validateProviderRequest },
    '../provider/connectionApproval': { assertConnectionAccounts: async () => {} },
    './algoWallet': {
      deriveActiveSeedAlgoAddressAtIndex: async () => ({
        algoAddress: (state.wrongParty ? other : party).addr.toString(),
      }),
      signRawTransactions: async (_secret, index, bytes) => {
        calls.push('algo-sign');
        assert.equal(index, 0);
        return bytes.map((bytes) => algosdk.decodeUnsignedTransaction(bytes).signTxn(party.sk));
      },
    },
    './swapHandshakeVault': { resolveSwapWalletId: async () => -1 },
    './moneroVault': {
      unlockMoneroWallet: async () => {
        calls.push('unlock');
        return {
          publicSpendKey: state.wrongKey ? 'bad' : publicKey,
          privateSpendKey: '01' + '00'.repeat(31),
        };
      },
    },
    './moneroWallet': {
      combinePrivateSpendKeys: (a, b) => `${a}+${b}`,
      computeCombinedAddressWithPrivateAndPublic: (...keys) => ({
        combinedPublicSpendKey: `combined:${keys.join(',')}`,
      }),
    },
    '../monero/moneroDaemon': {
      scanMoneroFunding: async (config, publicSpendKey, viewKey, height, control) => {
        calls.push('scan');
        assert.equal(config, settings.monero);
        assert.equal(
          publicSpendKey,
          `combined:${'01' + '00'.repeat(31)},${'03'.repeat(32)},${'04'.repeat(32)},${publicKey},stagenet`,
        );
        assert.equal(viewKey, `${'03'.repeat(32)}+${'04'.repeat(32)}`);
        assert.equal(height, 7);
        assert.equal(control.signal, controller.signal);
        return { matureAtomic: state.matureAtomic };
      },
    },
    './swapRecordVault': {
      verifyAgreementApplication: async () => {
        calls.push('verify');
        if (state.verifyFailure) throw new Error('Wrong application');
        artifactApi.assertAgreementPrograms(
          state.approvalProgram,
          state.clearStateProgram,
          agreement,
        );
        Object.assign(agreement.offer.payload, { t0: state.t0, t1: state.t1 });
        return agreement;
      },
      journalSignedAlgorandTransactions: async () => {
        calls.push('journal');
        if (state.journalError) throw new Error('Storage unavailable');
      },
    },
    './swapAgreementArtifact': { agreementSponsorLogicSig: () => sponsor },
    '../swap/contractActions': contractActions,
    './swapAgreementTransactions': {
      assertSafeSigningRequest,
      checkAgreementTransaction,
      assertAgreementEscrowFunding,
    },
    './leakySign': {
      leakySign: (...args) => {
        calls.push('leaky-sign');
        return leakySign(...args);
      },
    },
    'leakswap-utils/dist/swapTiming.js': roundTiming,
  };
  const code = ts.transpileModule(
    readFileSync(new URL('../lib/wallet/settleLeakSwap.ts', import.meta.url), 'utf8'),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    },
  ).outputText;
  runInNewContext(code, {
    exports: api,
    Uint8Array,
    TextDecoder,
    Date: TestDate,
    console: { error: (...args) => errors.push(args) },
    navigator: { locks: { request: async (_name, action) => action() } },
    require: withVerifiedAlgod((name) => {
      if (!(name in dependencies)) throw new Error(name);
      return dependencies[name];
    }),
  });
  return {
    state,
    calls,
    errors,
    group: () => group,
    run: () =>
      api.settleLeakSwap(
        { agreementDigest: 'ab'.repeat(32), appId: '42', action },
        'secret',
        'https://app.leakswap.com',
        { signal: controller.signal },
      ),
  };
}

for (const action of ['claim', 'refund'])
  for (const optedIn of [false, true])
    test(`ASA ${action} constructs the exact ${optedIn ? 'two' : 'three'}-transaction sponsored group`, async () => {
      const current = fixture(action, false, true);
      current.state.recipientOptedIn = optedIn;
      if (action === 'refund') {
        current.state.ready = 0n;
        current.state.assets[0].amount = 0n;
      }
      const result = await current.run();
      const group = current.group();
      assert.equal(group.length, optedIn ? 2 : 3);
      const call = group.at(-1).txn;
      assert.equal(result.txId, call.txID());
      assert.equal(call.fee, 12000n);
      assert.equal(
        bytesToHex(call.applicationCall.appArgs[0]),
        bytesToHex(
          algosdk.ABIMethod.fromSignature(
            action === 'claim' ? 'leakyClaim(byte[])void' : 'leakyRefund(byte[])void',
          ).getSelector(),
        ),
      );
      assert.deepEqual(Array.from(call.applicationCall.foreignAssets), [10458941n]);
      assert.equal(group[0].txn.payment.closeRemainderTo.toString(), call.sender.toString());
      if (!optedIn) {
        assert.equal(group[1].txn.assetTransfer.assetIndex, 10458941n);
        assert.equal(group[1].txn.assetTransfer.amount, 0n);
        assert.equal(group[1].txn.assetTransfer.receiver.toString(), call.sender.toString());
        assert.equal(group[1].txn.fee, 0n);
      }
      assert.ok(current.calls.indexOf('simulate') < current.calls.indexOf('algo-sign'));
    });

for (const deposited of [0n, 1n, 4999999n, 5000000n, 10000000n]) {
  for (const optedIn of [false, true]) {
    test(`ASA leaky refund accepts available funding ${deposited} without requiring the committed quantity; opt-in=${optedIn}`, async () => {
      const current = fixture('refund', false, true);
      current.state.ready = 0n;
      current.state.recipientOptedIn = optedIn;
      current.state.assets[0].amount = deposited;
      await current.run();
      assert.equal(current.calls.filter((call) => call === 'broadcast').length, 1);
      assert.equal(current.group().length, optedIn ? 2 : 3);
      assert.ok(current.calls.indexOf('simulate') < current.calls.indexOf('algo-sign'));
    });
  }
}

for (const [name, change] of [
  ['frozen escrow', { assets: [{ assetId: 10458941n, amount: 1n, isFrozen: true }] }],
  ['missing escrow holding', { assets: [] }],
  ['frozen recipient', { recipientOptedIn: true, recipientFrozen: true }],
  ['underfunded sponsor', { sponsorBalance: 211999n }],
  ['unsupported minimum fee', { minFee: 2000n }],
]) {
  test(`ASA leaky refund rejects ${name} before disclosing or signing a key`, async () => {
    const current = fixture('refund', false, true);
    current.state.ready = 0n;
    Object.assign(current.state, change);
    await assert.rejects(current.run());
    assert.equal(current.calls.includes('leaky-sign'), false);
    assert.equal(current.calls.includes('algo-sign'), false);
    assert.equal(current.calls.includes('broadcast'), false);
  });
}

for (const [name, change] of [
  ['missing escrow holding', { assets: [] }],
  ['wrong escrow asset', { assets: [{ assetId: 31566704n, amount: 5000000n, isFrozen: false }] }],
  ['short token balance', { assets: [{ assetId: 10458941n, amount: 4999999n, isFrozen: false }] }],
  ['frozen escrow', { assets: [{ assetId: 10458941n, amount: 5000000n, isFrozen: true }] }],
  ['frozen recipient', { recipientOptedIn: true, recipientFrozen: true }],
  ['fresh recipient sponsor shortfall', { sponsorBalance: 211999n }],
  ['recipient RPC failure', { recipientError: new Error('recipient RPC failed') }],
  ['unsafe dynamic fee', { minFee: 2000n }],
])
  test(`ASA settlement rejects ${name} before revealing a key`, async () => {
    const current = fixture('claim', false, true);
    Object.assign(current.state, change);
    await assert.rejects(current.run());
    assert.equal(current.calls.includes('leaky-sign'), false);
    assert.equal(current.calls.includes('simulate'), false);
  });

for (const action of ['claim', 'refund'])
  for (const recipientOptedIn of [false, true])
    for (const recipientBalance of [0n, 100000n, 200000n])
      for (const minFee of [1000n, 1500n])
        test(`ASA ${action}: opt-in=${recipientOptedIn}, recipient=${recipientBalance}, minimum fee=${minFee} enforces the exact sponsor boundary`, async () => {
          const current = fixture(action, false, true);
          Object.assign(current.state, { recipientOptedIn, recipientBalance, minFee });
          if (action === 'refund') current.state.ready = 0n;
          const required = 200000n - recipientBalance + 12n * minFee;
          current.state.sponsorBalance = required - 1n;
          await assert.rejects(current.run(), /underfunded by 1 microALGO/);
          assert.equal(current.calls.includes('leaky-sign'), false);
          assert.equal(current.calls.includes('algo-sign'), false);
          assert.equal(current.calls.includes('broadcast'), false);
          current.state.sponsorBalance = required;
          await current.run();
          assert.equal(current.group().length, recipientOptedIn ? 2 : 3);
          assert.equal(current.group().at(-1).txn.fee, 12n * minFee);
          assert.equal(current.calls.filter((call) => call === 'broadcast').length, 1);
        });

for (const [action, ready, position, allowed] of [
  ['claim', 0n, 'before-t0', false],
  ['claim', 0n, 'at-t0', false],
  ['claim', 0n, 'after-t0', true],
  ['claim', 0n, 'before-t1', true],
  ['claim', 0n, 'at-t1', false],
  ['claim', 1n, 'before-t0', true],
  ['claim', 1n, 'at-t0', true],
  ['claim', 1n, 'after-t0', true],
  ['claim', 1n, 'before-t1', true],
  ['claim', 1n, 'at-t1', false],
  ['refund', 0n, 'before-t0', true],
  ['refund', 0n, 'at-t0', true],
  ['refund', 0n, 'after-t0', false],
  ['refund', 0n, 'before-t1', false],
  ['refund', 0n, 'at-t1', false],
  ['refund', 1n, 'before-t0', false],
  ['refund', 1n, 'at-t0', false],
  ['refund', 1n, 'after-t0', false],
  ['refund', 1n, 'before-t1', false],
  ['refund', 1n, 'at-t1', false],
])
  test(`ASA ${action}: ready=${ready} at ${position} is ${allowed ? 'allowed' : 'blocked'}`, async () => {
    const current = fixture(action, false, true);
    current.state.ready = ready;
    current.state.round = {
      'before-t0': current.state.t0 - 1,
      'at-t0': current.state.t0,
      'after-t0': current.state.t0 + 1,
      'before-t1': current.state.t1 - 1,
      'at-t1': current.state.t1,
    }[position];
    if (allowed) {
      await current.run();
      assert.equal(current.calls.includes('broadcast'), true);
    } else {
      await assert.rejects(current.run(), /readiness or deadline|Settlement deadline passed/);
      assert.equal(current.calls.includes('leaky-sign'), false);
      assert.equal(current.calls.includes('broadcast'), false);
    }
  });

test('ASA cancellation after simulation prevents signing all owned transactions', async () => {
  const current = fixture('claim', false, true);
  current.state.cancelAfterSimulation = true;
  await assert.rejects(current.run(), /cancelled/);
  assert.equal(current.group().length, 3);
  assert.equal(current.calls.includes('algo-sign'), false);
  assert.equal(current.calls.includes('broadcast'), false);
});

for (const action of ['claim', 'refund'])
  test(`wallet owns ${action} construction, signing and broadcast; returns only receipt`, async () => {
    const current = fixture(action);
    if (action === 'refund') current.state.ready = 0n;
    const result = await current.run();
    assert.deepEqual(Object.keys(result).sort(), ['confirmedRound', 'txId']);
    assert.equal(result.confirmedRound, '2');
    assert.deepEqual(current.calls, [
      'verify',
      'unlock',
      'leaky-sign',
      'journal',
      'simulate',
      'algo-sign',
      'broadcast',
      'confirm',
    ]);
    const [sponsor, call] = current.group();
    assert.ok(sponsor.lsig);
    assert.equal(call.sig, undefined);
    assert.equal(
      call.txn.applicationCall.onComplete,
      algosdk.OnApplicationComplete.DeleteApplicationOC,
    );
    assert.equal(call.txn.fee, action === 'claim' ? 8000n : 7000n);
    assert.equal(result.txId, call.txn.txID());
  });

for (const [name, change] of [
  ['wrong party', { wrongParty: true }],
  ['wrong application', { verifyFailure: true }],
  ['wrong key', { wrongKey: true }],
  ['wrong network', { wrongNetwork: true }],
  ['escrow shortfall', { balance: 4999999n }],
  ['sponsor shortfall', { sponsorBalance: 106999n }],
  ['not ready', { ready: 0n }],
  ['final deadline', { t1: 1 }],
])
  test(`local preflight rejects ${name} before generating a revealing signature`, async () => {
    const current = fixture();
    Object.assign(current.state, change);
    await assert.rejects(current.run());
    assert.equal(current.calls.includes('leaky-sign'), false);
    assert.equal(current.calls.includes('simulate'), false);
    assert.equal(current.calls.includes('broadcast'), false);
  });

for (const field of ['simulationFailure', 'simulationError'])
  test(`${field} surfaces node reason while blocking Algorand signing and broadcast`, async () => {
    const current = fixture();
    current.state[field] = true;
    await assert.rejects(
      current.run(),
      (error) =>
        /revealing signature/.test(error.message) &&
        (field === 'simulationFailure'
          ? /Node: rejected.*Failure path \(zero-based\): 1/.test(error.message)
          : /Node: node request rejected/.test(error.message)),
    );
    assert.equal(current.calls.includes('algo-sign'), false);
    assert.equal(current.calls.includes('broadcast'), false);
    assert.equal(current.errors.length, 1);
    const [label, details, exception] = current.errors[0];
    assert.equal(details.txId, current.group()[1].txn.txID());
    assert.equal(details.appId, '42');
    assert.equal(details.action, 'claim');
    if (field === 'simulationFailure') {
      assert.equal(label, 'Settlement simulation rejected');
      assert.equal(details.failureMessage, 'rejected');
      assert.deepEqual(Array.from(details.failedAt), [1]);
      assert.equal(exception, undefined);
    } else {
      assert.equal(label, 'Settlement simulation request failed');
      assert.match(exception.stack, /node request rejected/);
    }
    assert.equal(
      JSON.stringify(current.errors).includes(
        Buffer.from(current.group()[1].txn.applicationCall.appArgs[1]).toString('hex'),
      ),
      false,
    );
  });

for (const field of ['simulationFailure', 'simulationError'])
  test(`${field} redacts encoded payloads and bounds displayed node text`, async () => {
    const current = fixture();
    current.state[field] = true;
    const hexPayload = 'ab'.repeat(64);
    const base64Payload = Buffer.alloc(128, 1).toString('base64');
    current.state.nodeMessage = `assert failed pc=975\n${hexPayload} ${base64Payload} ${'node detail '.repeat(200)}`;
    await assert.rejects(current.run(), (error) => {
      assert.match(error.message, /Node: assert failed pc=975/);
      assert.match(error.message, /\[redacted data\]/);
      assert.equal(error.message.includes(hexPayload), false);
      assert.equal(error.message.includes(base64Payload), false);
      assert.equal(error.message.includes('\n'), false);
      assert.ok(error.message.length < 1600);
      assert.match(error.message, /Reference: [A-Z2-7]{52}/);
      return true;
    });
    assert.equal(current.calls.includes('algo-sign'), false);
    assert.equal(current.calls.includes('broadcast'), false);
  });

test('claim fee is eight times the node minimum transaction fee', async () => {
  const current = fixture();
  current.state.minFee = 2000n;
  await current.run();
  assert.equal(current.group()[1].txn.fee, 16000n);
  assert.equal(current.group()[0].txn.fee, 0n);
});

test('dynamic claim fee increases the required sponsor reserve', async () => {
  const current = fixture();
  current.state.minFee = 2000n;
  current.state.sponsorBalance = 108000n;
  await assert.rejects(current.run(), /underfunded by 8000 microALGO/);
  assert.equal(current.calls.includes('leaky-sign'), false);
});

for (const minFee of [undefined, 0n, -1n, 1000])
  test(`invalid node minimum fee ${minFee} fails before disclosure`, async () => {
    const current = fixture();
    current.state.minFee = minFee;
    await assert.rejects(current.run(), /minimum transaction fee is unavailable/);
    assert.equal(current.calls.includes('leaky-sign'), false);
  });

test('dynamic claim fee cannot bypass the signing fee safety ceiling', async () => {
  const current = fixture();
  current.state.minFee = 3000n;
  await assert.rejects(current.run(), /unusually high fee/);
  assert.equal(current.calls.includes('leaky-sign'), false);
});

test('legacy sponsor balance requires an explicit 1000 microALGO top-up before key disclosure', async () => {
  const current = fixture();
  current.state.sponsorBalance = 107000n;
  await assert.rejects(
    current.run(),
    /underfunded by 1000 microALGO.*Top up sponsor.*No swap key was disclosed/,
  );
  assert.equal(current.calls.includes('leaky-sign'), false);
  assert.equal(current.calls.includes('simulate'), false);
});

test('claim accepts an exactly funded 108000 microALGO sponsor', async () => {
  const current = fixture();
  current.state.sponsorBalance = 108000n;
  assert.equal((await current.run()).confirmedRound, '2');
});

test('node transaction dumps are excluded from the displayed rejection', async () => {
  const current = fixture();
  current.state.simulationFailure = true;
  current.state.nodeMessage =
    'group fee 0.0A too small (needs 1mA more) []transactions.SignedTxnWithAD{private dump}';
  await assert.rejects(
    current.run(),
    (error) =>
      /needs 1mA more/.test(error.message) && !/private dump|SignedTxnWithAD/.test(error.message),
  );
});

test('storage failure blocks simulation and broadcasting', async () => {
  const current = fixture();
  current.state.journalError = true;
  await assert.rejects(current.run(), /Storage unavailable/);
  assert.equal(current.calls.includes('simulate'), false);
  assert.equal(current.calls.includes('broadcast'), false);
});

test('uncertain relay returns a transaction reference, never signed bytes or signature', async () => {
  const current = fixture();
  current.state.submitError = true;
  await assert.rejects(
    current.run(),
    /confirmation is uncertain\. Node: lost response.*[A-Z2-7]{52}/,
  );
  assert.equal(current.errors[0][0], 'Settlement submission or confirmation failed');
  assert.match(current.errors[0][2].stack, /lost response/);
});

test('closing approval during simulation prevents signing and broadcast', async () => {
  const current = fixture();
  current.state.cancelAfterSimulation = true;
  await assert.rejects(current.run(), /Settlement cancelled/);
  assert.equal(current.calls.includes('algo-sign'), false);
  assert.equal(current.calls.includes('broadcast'), false);
});

for (const change of [{ ready: 1n }, { ready: 0n, t0: 99999 }])
  test('refund preflight rejects readiness or expiry before key disclosure', async () => {
    const current = fixture('refund');
    Object.assign(current.state, change);
    await assert.rejects(current.run(), /readiness or deadline|deadline passed during approval/);
    assert.equal(current.calls.includes('leaky-sign'), false);
  });

test('unsolicited escrow dust does not prevent wallet-owned settlement', async () => {
  const current = fixture();
  current.state.balance++;
  assert.equal((await current.run()).confirmedRound, '2');
});

test('refund deadline crossing during simulation prevents signing and broadcast', async () => {
  const current = fixture('refund');
  current.state.ready = 0n;
  current.state.expireAfterSimulation = true;
  await assert.rejects(current.run(), /deadline passed during approval/);
  assert.equal(current.calls.includes('algo-sign'), false);
  assert.equal(current.calls.includes('broadcast'), false);
});

test('a wall clock jump during simulation cannot expire a round-based refund', async () => {
  const current = fixture('refund');
  current.state.ready = 0n;
  current.state.clockJumpAfterSimulation = true;
  assert.equal((await current.run()).confirmedRound, '2');
});

for (const action of ['claim', 'refund'])
  test(`legacy timestamp ${action} is rejected before disclosure`, async () => {
    const current = fixture(action, true);
    if (action === 'refund') {
      current.state.ready = 0n;
      current.state.timestamp = current.state.t0;
    }
    current.state.clockJumpAfterSimulation = true;
    await assert.rejects(current.run(), /Legacy timestamp/);
    assert.deepEqual(current.calls, ['verify']);
  });

test('legacy claim after t0 is still unsupported', async () => {
  const current = fixture('claim', true);
  current.state.ready = 0n;
  current.state.timestamp = current.state.t0 + 1;
  await assert.rejects(current.run(), /Legacy timestamp/);
});

for (const [name, action, change] of [
  [
    'premature claim at t0',
    'claim',
    (state) => {
      state.ready = 0n;
      state.timestamp = state.t0;
    },
  ],
  [
    'expired claim at t1',
    'claim',
    (state) => {
      state.timestamp = state.t1;
    },
  ],
  [
    'expired refund after t0',
    'refund',
    (state) => {
      state.ready = 0n;
      state.timestamp = state.t0 + 1;
    },
  ],
  ['ready refund', 'refund', () => {}],
  [
    'unavailable timestamp',
    'claim',
    (state) => {
      state.timestamp = undefined;
    },
  ],
  [
    'invalid timestamp',
    'claim',
    (state) => {
      state.timestamp = NaN;
    },
  ],
  [
    'unavailable block',
    'claim',
    (state) => {
      state.blockError = true;
    },
  ],
  [
    'round programs with timestamp offer',
    'claim',
    (state) => Object.assign(state, programs(canonical)),
  ],
  [
    'modified approval',
    'claim',
    (state) => {
      state.approvalProgram[0] ^= 1;
    },
  ],
  [
    'modified clear',
    'claim',
    (state) => {
      state.clearStateProgram[0] ^= 1;
    },
  ],
])
  test(`legacy ${name} fails before leakySign`, async () => {
    const current = fixture(action, true);
    change(current.state);
    await assert.rejects(current.run());
    assert.equal(current.calls.includes('leaky-sign'), false);
    assert.equal(current.calls.includes('simulate'), false);
    assert.equal(current.calls.includes('algo-sign'), false);
  });

test('unsupported programs with round metadata fail before leakySign', async () => {
  const current = fixture();
  current.state.approvalProgram[0] ^= 1;
  await assert.rejects(current.run(), /supported LeakSwap protocol/);
  assert.equal(current.calls.includes('leaky-sign'), false);
});

test('legacy refund is rejected before simulation', async () => {
  const current = fixture('refund', true);
  current.state.ready = 0n;
  current.state.expireAfterSimulation = true;
  await assert.rejects(current.run(), /Legacy timestamp/);
  assert.equal(current.calls.includes('simulate'), false);
  assert.equal(current.calls.includes('algo-sign'), false);
  assert.equal(current.calls.includes('broadcast'), false);
});

const selector = (signature) =>
  bytesToHex(algosdk.ABIMethod.fromSignature(signature).getSelector());

for (const asa of [false, true])
  test(`${asa ? 'ASA' : 'native'} Ready verifies mature Monero funding and pays the exact sponsor reserve`, async () => {
    const current = fixture('ready', false, asa);
    current.state.ready = 0n;
    const result = await current.run();
    assert.deepEqual(current.calls, [
      'verify',
      'unlock',
      'scan',
      'journal',
      'simulate',
      'algo-sign',
      'broadcast',
      'confirm',
    ]);
    const [payment, call] = current.group();
    assert.equal(current.group().length, 2);
    assert.ok(payment.lsig);
    assert.equal(payment.txn.fee, 0n);
    assert.equal(payment.txn.payment.amount, 102000n);
    assert.equal(payment.txn.payment.closeRemainderTo, undefined);
    assert.equal(payment.txn.payment.receiver.toString(), call.txn.sender.toString());
    assert.equal(call.txn.fee, 2000n);
    assert.equal(call.txn.applicationCall.onComplete, algosdk.OnApplicationComplete.NoOpOC);
    assert.equal(bytesToHex(call.txn.applicationCall.appArgs[0]), selector('setReady(pay)void'));
    assert.equal(call.txn.applicationCall.appArgs.length, 1);
    assert.deepEqual(call.txn.applicationCall.accounts, []);
    assert.deepEqual(Array.from(call.txn.applicationCall.foreignAssets), asa ? [10458941n] : []);
    assert.equal(result.txId, call.txn.txID());
  });

for (const [name, change, pattern] of [
  ['already ready', { ready: 1n }, /readiness or deadline/],
  ['after t0', { round: 103601 }, /deadline passed/],
  ['partial Monero funding', { matureAtomic: '999999999999' }, /below the authenticated amount/],
  ['escrow shortfall', { balance: 4999999n }, /./],
  ['wrong Monero share', { wrongKey: true }, /does not match the agreement/],
  ['non-Ali wallet', { wrongParty: true }, /agreed settlement party/],
  ['sponsor below reserve', { sponsorBalance: 201999n }, /underfunded by 1 microALGO/],
])
  test(`Ready rejects ${name} before signing anything`, async () => {
    const current = fixture('ready');
    Object.assign(current.state, { ready: 0n, ...change });
    await assert.rejects(current.run(), pattern);
    for (const call of ['leaky-sign', 'journal', 'simulate', 'algo-sign', 'broadcast'])
      assert.equal(current.calls.includes(call), false);
  });

test('Ready rechecks t0 after the Monero scan', async () => {
  const current = fixture('ready');
  current.state.ready = 0n;
  current.state.matureAtomic = '1000000000000';
  const scan = current.calls.push.bind(current.calls);
  current.calls.push = (call) => {
    if (call === 'scan') current.state.round = current.state.t0 + 1;
    return scan(call);
  };
  await assert.rejects(current.run(), /deadline passed during approval\.$/);
  assert.equal(current.calls.includes('algo-sign'), false);
});

for (const [asa, optedIn] of [
  [false, true],
  [true, true],
  [true, false],
])
  test(`${asa ? 'ASA' : 'native'} punish refund${asa ? ` (opt-in=${optedIn})` : ''} never unlocks or discloses a swap key share`, async () => {
    const current = fixture('punish', false, asa);
    Object.assign(current.state, { round: current.state.t1, recipientOptedIn: optedIn });
    const result = await current.run();
    assert.deepEqual(current.calls, [
      'verify',
      'journal',
      'simulate',
      'algo-sign',
      'broadcast',
      'confirm',
    ]);
    const group = current.group();
    const call = group.at(-1).txn;
    assert.equal(group.length, asa && !optedIn ? 3 : 2);
    assert.equal(group[0].txn.payment.amount, 0n);
    assert.equal(group[0].txn.payment.closeRemainderTo.toString(), call.sender.toString());
    assert.equal(call.fee, asa ? 12000n : 5000n);
    assert.equal(
      call.applicationCall.onComplete,
      algosdk.OnApplicationComplete.DeleteApplicationOC,
    );
    assert.deepEqual(
      call.applicationCall.appArgs.map((arg) => bytesToHex(arg)),
      [selector(asa ? 'punishRefund()void' : 'punishRefund(pay)void')],
    );
    assert.deepEqual(
      Array.from(call.applicationCall.accounts, String),
      asa ? [contractActions.SWAP_TREASURY] : [],
    );
    assert.deepEqual(Array.from(call.applicationCall.foreignAssets), asa ? [10458941n] : []);
    if (asa && !optedIn) assert.equal(group[1].txn.assetTransfer.amount, 0n);
    assert.equal(result.txId, call.txID());
  });

for (const [position, allowed] of [
  ['before-t1', false],
  ['at-t1', true],
  ['after-t1', true],
])
  test(`punish refund at ${position} is ${allowed ? 'allowed' : 'blocked'}`, async () => {
    const current = fixture('punish');
    current.state.round = {
      'before-t1': current.state.t1 - 1,
      'at-t1': current.state.t1,
      'after-t1': current.state.t1 + 1,
    }[position];
    if (allowed) assert.equal((await current.run()).confirmedRound, '2');
    else {
      await assert.rejects(current.run(), /before the final deadline/);
      assert.deepEqual(current.calls, ['verify']);
    }
  });

test('punish refund failures never claim a key was disclosed', async () => {
  const current = fixture('punish');
  Object.assign(current.state, { round: current.state.t1, simulationFailure: true, balance: 1n });
  await assert.rejects(
    current.run(),
    (error) => !/revealing|disclosed to the node/.test(error.message),
  );
  assert.equal(current.calls.includes('unlock'), false);
  assert.equal(current.calls.includes('algo-sign'), false);
});
