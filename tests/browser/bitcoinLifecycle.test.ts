import { describe, expect, test, vi } from 'vitest';
import { createElement } from 'react';
import algosdk from 'algosdk';
import { Transaction } from '@scure/btc-signer';
import { hex } from '@scure/base';
import { browser } from 'wxt/browser';
import {
  combineSecp256k1PrivateKeys,
  leakySignSecp256k1,
  secp256k1SettlementDigest,
} from 'leakswap-utils/dist/secp256k1.js';
import * as lifecycle from '../../lib/bitcoin/swapLifecycle';
import {
  executeBitcoinContractAction,
  executeBitcoinDeposit,
  executeBitcoinLifecycle,
  executeBitcoinRecovery,
  prepareBitcoinLifecycle,
  reviewBitcoinLifecycle,
  saveBitcoinSwapApplication,
  type BitcoinLifecycleParams,
} from '../../lib/bitcoin/wallet/swapLifecycle';
import { deploySwap, prepareSwapDeployment } from '../../lib/swap/deploySwap';
import { fundBitcoinSwap, prepareBitcoinSwapFunding } from '../../lib/bitcoin/wallet/fundSwap';
import { listSavedBitcoinSwaps } from '../../lib/bitcoin/wallet/swapInventory';
import { bitcoinSwapSponsor } from '../../lib/bitcoin/funding';
import { validateBitcoinProviderRequest } from '../../lib/bitcoin/provider/requests';
import { signRawTransactions } from '../../lib/algorand/wallet/algoWallet';
import {
  importBitcoinWallet,
  withBitcoinWalletSigningKey,
} from '../../lib/bitcoin/wallet/walletVault';
import { generateBitcoinMnemonic } from '../../lib/bitcoin/wallet/keyMaterial';
import { saveBitcoinEndpoint } from '../../lib/bitcoin/networkConnection';
import { exportSwapBackup, restoreSwapBackup } from '../../lib/wallet/swapBackup';
import { openRecord, sealRecord } from '../../lib/wallet/seedVault';
import DeploymentReview from '../../entrypoints/popup/DeploymentReview';
import BitcoinFundingReview from '../../entrypoints/popup/bitcoin/BitcoinFundingReview';
import BitcoinLifecycleReview, {
  bitcoinActionLabel,
} from '../../entrypoints/popup/bitcoin/BitcoinLifecycleReview';
import { ASA_ID, SATOSHIS, bitcoinSwap, pageDeploys } from './support/bitcoinSwap';
import { extensionFaults, storageArea } from './support/extension';
import { render } from './support/render';
import { SECRET, SITE, changeNetworkSettings } from './support/zebgen';

// Several tests replay many agreements, each with production-cost key derivation.
vi.setConfig({ testTimeout: 300_000 });

type Swap = Awaited<ReturnType<typeof bitcoinSwap>>;
type Action = BitcoinLifecycleParams['action'];

const calls = (fn: unknown) => vi.mocked(fn as () => void).mock.calls.length;
// Uses of a party's own swap share: a revealing signature or a recovered-key combination.
const shareUses = () => calls(leakySignSecp256k1) + calls(combineSecp256k1PrivateKeys);
const algoSignatures = () => calls(signRawTransactions);
const btcSignatures = () => calls(withBitcoinWalletSigningKey);
const stored = () => browser.storage.local.get(null);
const app = (swap: Swap) => swap.algod.applications.get(swap.appId)!;
const holding = (swap: Swap, address: string) => swap.algod.holding(address, ASA_ID);
const keys = async (prefix: string) =>
  Object.keys(await stored()).filter((key) => key.startsWith(prefix));
const request = (swap: Swap, action: Action, change: Partial<BitcoinLifecycleParams> = {}) => ({
  ...swap.params,
  action,
  ...change,
});
const review = async (params: BitcoinLifecycleParams) =>
  reviewBitcoinLifecycle(await prepareBitcoinLifecycle(params, SECRET, SITE), SECRET, SITE);
const suggested = (swap: Swap): algosdk.SuggestedParams => ({
  genesisHash: algosdk.base64ToBytes(swap.algod.genesisHash),
  genesisID: swap.algod.genesisId,
  minFee: 1000n,
  fee: 0n,
  firstValid: 200n,
  lastValid: 3000n,
});
// Recovery receipts are a union; tests read the fields of the variant they expect.
type Receipt = { retained?: boolean; amount?: string; status?: string; txid?: string | null };
const settlementSignature = (swap: Swap, share: Uint8Array) =>
  leakySignSecp256k1(
    secp256k1SettlementDigest(algosdk.getApplicationAddress(swap.appId).publicKey),
    share,
  );
// Someone paid the agreed BTC to the swap address and it has matured.
const depositConfirmed = (swap: Swap) => swap.btc.fund(swap.deposit.address, SATOSHIS);

function expectNoKeyUse(swap: Swap) {
  expect(shareUses()).toBe(0);
  expect(algoSignatures()).toBe(0);
  expect(swap.algod.simulations).toBe(0);
}

// The counterparty settles through its own Zebgen: Xin claims after Ready, Ali refunds before it.
async function counterpartySettles(swap: Swap, action: 'claim' | 'refund') {
  const back = swap.active;
  if (action === 'claim') app(swap).globals.aliReady = 1n;
  await swap.become(action === 'claim' ? 'xin' : 'ali');
  await executeBitcoinContractAction(await review(request(swap, action)), SECRET, SITE);
  await swap.become(back);
  vi.clearAllMocks();
  const transaction = swap.algod.submissions.at(-1)!.at(-1)!.txn;
  const txId = transaction.txID();
  return { transaction, txId, round: swap.algod.confirmed.get(txId)!.round };
}

describe('Bitcoin lifecycle requests', () => {
  test('the provider accepts only action-scoped identifiers and fee policy', () => {
    const params = {
      agreementDigest: 'ab'.repeat(32),
      appId: '123',
      action: 'deposit',
      feeRate: '2',
      maxFeeMicroAlgos: '10000',
      maxFeeSatoshis: '1000',
    };
    const valid = (value: object) => validateBitcoinProviderRequest('manageBitcoinSwap', value);
    for (const change of [
      {},
      { feeRate: 'auto', maxFeeSatoshis: 'auto' },
      { action: 'recover', retain: true },
      { action: 'recover', settlementTxId: 'A'.repeat(52) },
    ])
      expect(() => valid({ ...params, ...change })).not.toThrow();
    const fields = ['recipient', 'address', 'satoshis', 'amount', 'transactions', 'privateKey'];
    for (const change of [
      { retain: true },
      { action: 'recover', retain: false },
      { action: 'recover', retain: 'true' },
      ...[...fields, 'origin', 'endpoint'].map((field) => ({ [field]: 'hostile' })),
      { appId: 123 },
      { feeRate: 2 },
      { action: 'xmr-btc' },
      { maxFeeSatoshis: '-1' },
      { maxFeeMicroAlgos: '1000001' },
      { appId: '18446744073709551616' },
      { settlementTxId: 'A'.repeat(52) },
    ])
      expect(() => valid({ ...params, ...change })).toThrow();
  });

  test('settlement rejects unsafe windows and fees before unlocking a share', async () => {
    for (const change of ['deadline', 'ready', 'fee']) {
      const swap = await bitcoinSwap();
      await swap.become('ali');
      const reviewed = await review(
        request(swap, 'refund', change === 'fee' ? { maxFeeMicroAlgos: '7999' } : {}),
      );
      if (change === 'deadline') swap.algod.round = 1000;
      if (change === 'ready') app(swap).globals.aliReady = 1n;
      await expect(executeBitcoinContractAction(reviewed, SECRET, SITE), change).rejects.toThrow(
        /safety window|fee exceeds/,
      );
      expectNoKeyUse(swap);
    }
  });

  test('settlement outside its window is refused at review, before node queries or a share unlock', async () => {
    for (const [action, ready, holder] of [
      ['claim', false, 'xin'],
      ['refund', true, 'ali'],
      ['punish', false, 'ali'],
    ] as const) {
      const swap = await bitcoinSwap();
      if (ready) app(swap).globals.aliReady = 1n;
      await swap.become(holder);
      await expect(review(request(swap, action)), action).rejects.toThrow(
        /outside the agreed readiness or safety window/,
      );
      expectNoKeyUse(swap);
    }
  });
});

describe('Bitcoin escrow deployment', () => {
  const deployment = (swap: Swap) => ({ agreementDigest: swap.digest, maxFeeMicroAlgos: '8000' });

  test('review enforces exact native and ASA creator budgets without signing or querying BTC', async () => {
    for (const asa of [false, true]) {
      const swap = await bitcoinSwap({ asa, stage: 'accepted' });
      const before = await stored();
      const ali = swap.algod.account(swap.ali.algoAddress);
      ali.amount = 100_000n + 8000n + (asa ? 571_000n : 385_500n);
      await swap.become('xin');
      await expect(prepareSwapDeployment(deployment(swap), SECRET, SITE)).rejects.toThrow(
        new RegExp(`Only the agreed ${asa ? 'ASA' : 'ALGO'} holder may deploy`),
      );
      await swap.become('ali');
      const prepared = await prepareSwapDeployment(deployment(swap), SECRET, SITE);
      expect(prepared.reserved).toBe(false);
      expect(algosdk.decodeUnsignedTransaction(prepared.unsigned).fee).toBe(8000n);
      expect(prepared.terms.ali).toBe(swap.ali.algoAddress);
      if (asa)
        await expect(deploySwap(prepared, SECRET, SITE)).rejects.toThrow(
          /ASA\/BTC deployment is not supported/,
        );
      ali.amount--;
      await expect(prepareSwapDeployment(deployment(swap), SECRET, SITE)).rejects.toThrow(
        /creator minimum balance/,
      );
      await expect(deploySwap(prepared, SECRET, SITE)).rejects.toThrow(/creator minimum balance/);
      expectNoKeyUse(swap);
      expect(swap.algod.submissions).toEqual([]);
      expect(swap.btc.addressQueries).toEqual([]);
      expect(await stored()).toEqual(before);
    }
  });

  test('confirmed native and ASA receipts reopen after expiry without reserving another creator balance', async () => {
    for (const asa of [false, true]) {
      const swap = await bitcoinSwap({ asa, stage: 'accepted' });
      const prepared = await prepareSwapDeployment(deployment(swap), SECRET, SITE);
      const transaction = await pageDeploys(prepared, swap.algod);
      vi.clearAllMocks();
      Object.assign(swap.algod.account(swap.ali.algoAddress), { amount: 0n, assets: [] });
      swap.algod.round = 5000;
      swap.algod.applications.clear();
      const reopened = await prepareSwapDeployment(deployment(swap), SECRET, SITE);
      expect(reopened.reserved).toBe(true);
      expect(hex.encode(reopened.unsigned)).toBe(hex.encode(prepared.unsigned));
      const receipt = await deploySwap(reopened, SECRET, SITE);
      expect(receipt.appId).toBe(String(swap.algod.nextAppId - 1n));
      expect(receipt.deploymentTxId).toBe(transaction.txID());
      expectNoKeyUse(swap);
      expect(swap.algod.submissions).toHaveLength(1);
    }
  });

  test('ASA deployment rejects unavailable or changed metadata and holdings before review or submission', async () => {
    const changes: Record<string, (swap: Swap) => unknown> = {
      'another asset': (swap) =>
        (swap.algod.intercept = (path) =>
          path === `/v2/assets/${ASA_ID}`
            ? { index: 31566704, params: { creator: swap.escrow, decimals: 6, total: 1 } }
            : undefined),
      'missing asset': (swap) => swap.algod.assets.delete(ASA_ID),
      decimals: (swap) => (swap.algod.assets.get(ASA_ID)!.decimals = 5),
      'default frozen': (swap) => (swap.algod.assets.get(ASA_ID)!.defaultFrozen = true),
      'not opted in': (swap) => (swap.algod.account(swap.ali.algoAddress).assets = []),
      frozen: (swap) => (holding(swap, swap.ali.algoAddress)!.frozen = true),
      insufficient: (swap) => (holding(swap, swap.ali.algoAddress)!.amount = 999_999n),
    };
    for (const [name, change] of Object.entries(changes)) {
      const swap = await bitcoinSwap({ asa: true, stage: 'accepted' });
      const before = await stored();
      const prepared = await prepareSwapDeployment(deployment(swap), SECRET, SITE);
      change(swap);
      const refused = /ASA parameters or holder balance|asset does not exist/;
      await expect(prepareSwapDeployment(deployment(swap), SECRET, SITE), name).rejects.toThrow(
        refused,
      );
      await expect(deploySwap(prepared, SECRET, SITE), name).rejects.toThrow(refused);
      expectNoKeyUse(swap);
      expect(swap.algod.submissions).toEqual([]);
      expect(await stored()).toEqual(before);
    }
  });

  test('deployment rechecks its creator budget after simulation before reserving or signing', async () => {
    const swap = await bitcoinSwap({ stage: 'accepted' });
    const before = await stored();
    const prepared = await prepareSwapDeployment(deployment(swap), SECRET, SITE);
    swap.algod.afterSimulation = () => {
      swap.algod.account(swap.ali.algoAddress).amount = 100_000n;
    };
    await expect(deploySwap(prepared, SECRET, SITE)).rejects.toThrow(/creator minimum balance/);
    expect(swap.algod.simulations).toBe(1);
    expect(algoSignatures()).toBe(0);
    expect(swap.algod.submissions).toEqual([]);
    expect(await stored()).toEqual(before);
  });

  test('deployment and funding simulation rejections never sign, reserve or broadcast', async () => {
    const accepted = await bitcoinSwap({ stage: 'accepted' });
    accepted.algod.simulationFailure = 'fixture rejects';
    const beforeDeploy = await stored();
    await expect(
      deploySwap(await prepareSwapDeployment(deployment(accepted), SECRET, SITE), SECRET, SITE),
    ).rejects.toThrow(/deployment simulation rejected: fixture rejects/);
    expect(await stored()).toEqual(beforeDeploy);
    const deployed = await bitcoinSwap({ stage: 'deployed' });
    deployed.algod.simulationFailure = 'fixture rejects';
    const beforeFunding = await stored();
    const funding = { agreementDigest: deployed.digest, maxFeeMicroAlgos: '2000' };
    await expect(
      fundBitcoinSwap(await prepareBitcoinSwapFunding(funding, SECRET, SITE), SECRET, SITE),
    ).rejects.toThrow(/funding simulation rejected: fixture rejects/);
    expect(await stored()).toEqual(beforeFunding);
    for (const swap of [accepted, deployed]) {
      expect(swap.algod.simulations).toBe(1);
      expect(swap.algod.submissions).toEqual([]);
    }
    expect(algoSignatures()).toBe(0);
  });

  test('approval shows agreement-bound ASA facts and artifact-specific creator reserve', async () => {
    for (const asa of [false, true]) {
      const swap = await bitcoinSwap({ asa, stage: 'accepted' });
      const params = deployment(swap);
      const prepared = await prepareSwapDeployment(params, SECRET, SITE);
      const html = (await render(createElement(DeploymentReview, { params, prepared }))).innerHTML;
      expect(html).toMatch(
        asa
          ? /Creator minimum balance<\/dt><dd>0\.571 ALGO/
          : /Creator minimum balance<\/dt><dd>0\.3855 ALGO/,
      );
      if (asa) {
        expect(html).toMatch(/ASA ID<\/dt><dd>10458941/);
        expect(html).toMatch(/Agreed ASA quantity<\/dt><dd>1 ASA/);
        expect(html).not.toMatch(/Agreed ALGO amount|native ALGO\/BTC/);
      } else expect(html).toMatch(/Agreed ALGO amount<\/dt><dd>1 ALGO/);
    }
  });
});

describe('Bitcoin escrow funding', () => {
  const funding = (swap: Swap, maxFeeMicroAlgos: string) => ({
    agreementDigest: swap.digest,
    maxFeeMicroAlgos,
  });
  const prepare = (swap: Swap, fee: string) =>
    prepareBitcoinSwapFunding(funding(swap, fee), SECRET, SITE);
  const fund = (prepared: Awaited<ReturnType<typeof prepare>>) =>
    fundBitcoinSwap(prepared, SECRET, SITE);
  const escrowHolding = (swap: Swap) => holding(swap, swap.escrow)?.amount ?? 0n;

  test('ASA initialization and funding survive lost responses, restart and expiry without a second deposit', async () => {
    const swap = await bitcoinSwap({ asa: true, stage: 'deployed' });
    const initialization = await prepare(swap, '3000');
    expect(initialization.phase).toBe('initialize');
    expect(await keys('leakswapBitcoinInitialization:')).toEqual([]);
    swap.algod.loseNextResponse = true;
    await expect(fund(initialization)).rejects.toThrow(/uncertain/);
    expect(algoSignatures()).toBe(1);
    expect(swap.algod.submissions).toHaveLength(1);
    expect(app(swap).globals.initialized).toBe(1n);
    expect(escrowHolding(swap)).toBe(0n);
    expect(await keys('leakswapBitcoinInitialization:')).toHaveLength(1);
    swap.algod.round += 30;
    expect((await fund(initialization)).phase).toBe('initialize');
    expect(algoSignatures()).toBe(1);
    expect(swap.algod.submissions).toHaveLength(1);
    const payment = await prepare(swap, '2000');
    expect(payment.phase).toBe('fund');
    swap.algod.loseNextResponse = true;
    await expect(fund(payment)).rejects.toThrow(/uncertain/);
    expect(escrowHolding(swap)).toBe(1_000_000n);
    expect(holding(swap, swap.ali.algoAddress)!.amount).toBe(0n);
    expect(swap.algod.account(swap.sponsor).amount).toBe(210_000n);
    expect(algoSignatures()).toBe(2);
    expect(swap.algod.submissions).toHaveLength(2);
    swap.algod.round += 30;
    const resumed = await prepareBitcoinSwapFunding(payment.params, SECRET, SITE);
    expect(resumed.unsigned.map(hex.encode)).toEqual(payment.unsigned.map(hex.encode));
    expect((await fund(resumed)).phase).toBe('fund');
    expect(algoSignatures()).toBe(2);
    expect(swap.algod.submissions).toHaveLength(2);
    expect(shareUses()).toBe(0);
    expect(swap.btc.addressQueries).toEqual([]);
  });

  test('native funding survives a lost response, restart and expiry without a second deposit', async () => {
    const swap = await bitcoinSwap({ stage: 'deployed' });
    const payment = await prepare(swap, '2000');
    expect(payment.phase).toBe('fund');
    swap.algod.loseNextResponse = true;
    await expect(fund(payment)).rejects.toThrow(/uncertain/);
    swap.algod.round += 30;
    const resumed = await prepare(swap, '2000');
    expect(resumed.unsigned.map(hex.encode)).toEqual(payment.unsigned.map(hex.encode));
    expect((await fund(resumed)).phase).toBe('fund');
    expect(algoSignatures()).toBe(1);
    expect(swap.algod.submissions).toHaveLength(1);
    expect(shareUses()).toBe(0);
  });

  test('ASA approval distinguishes initialization reserve from the asset deposit and reports exact ALGO debit', async () => {
    const swap = await bitcoinSwap({ asa: true, stage: 'deployed' });
    const show = async (prepared: Awaited<ReturnType<typeof prepare>>) =>
      (
        await render(
          createElement(BitcoinFundingReview, { params: funding(swap, '3000'), prepared }),
        )
      ).innerHTML;
    const initialization = await prepare(swap, '3000');
    const first = await show(initialization);
    expect(first).toMatch(/ASA escrow initialization/);
    expect(first).toMatch(/Escrow opt-in reserve<\/dt><dd>0\.2 ALGO/);
    expect(first).toMatch(/Total ALGO debit<\/dt><dd>0\.203 ALGO/);
    expect(first).not.toMatch(/Fee sponsor address/);
    await fund(initialization);
    const second = await show(await prepare(swap, '3000'));
    expect(second).toMatch(/ASA ID<\/dt><dd>10458941/);
    expect(second).toMatch(/Agreed ASA quantity<\/dt><dd>1 ASA/);
    expect(second).toMatch(/Sponsor reserve<\/dt><dd>0\.21 ALGO/);
    expect(second).toMatch(/Total ALGO debit<\/dt><dd>0\.212 ALGO/);
    expect(second).not.toMatch(/Escrow opt-in reserve/);
  });

  test('ASA funding rejects missing or partial initialization evidence and cannot replace expired reservations', async () => {
    for (const change of ['missing', 'partial', 'unconfirmed']) {
      const swap = await bitcoinSwap({ asa: true, stage: 'deployed' });
      const prepared = await prepare(swap, '3000');
      await fund(prepared);
      if (change === 'missing') {
        await browser.storage.local.remove(await keys('leakswapBitcoinInitialization:'));
        await expect(prepare(swap, '3000')).rejects.toThrow(/initialization|holding changed/);
      } else if (change === 'partial') {
        const second = algosdk.decodeUnsignedTransaction(prepared.unsigned[1]).txID();
        swap.algod.confirmed.delete(second);
        await expect(prepare(swap, '3000')).rejects.toThrow(/confirmation/);
      } else {
        // The pending pool forgot the group: the reservation stands but may not be sent again.
        for (const unsigned of prepared.unsigned)
          swap.algod.confirmed.delete(algosdk.decodeUnsignedTransaction(unsigned).txID());
        swap.algod.round += 30;
        const reserved = await prepare(swap, '3000');
        expect(reserved.phase).toBe('initialize');
        expect(reserved.unsigned.map(hex.encode)).toEqual(prepared.unsigned.map(hex.encode));
        await expect(fund(reserved)).rejects.toThrow(/expired/);
      }
      expect(algoSignatures()).toBe(1);
      expect(swap.algod.submissions).toHaveLength(1);
      expect(escrowHolding(swap)).toBe(0n);
    }
  });

  test('ASA metadata, holdings and storage are rechecked before either funding phase signs or broadcasts', async () => {
    const changes: Record<string, (swap: Swap) => unknown> = {
      frozen: (swap) => (holding(swap, swap.ali.algoAddress)!.frozen = true),
      insufficient: (swap) => (holding(swap, swap.ali.algoAddress)!.amount = 999_999n),
      decimals: (swap) => (swap.algod.assets.get(ASA_ID)!.decimals = 5),
      defaultFrozen: (swap) => (swap.algod.assets.get(ASA_ID)!.defaultFrozen = true),
      storage: () => (extensionFaults.failWrites = true),
      network: () => changeNetworkSettings(),
      escrowFrozen: (swap) => (holding(swap, swap.escrow)!.frozen = true),
    };
    for (const phase of ['initialize', 'fund'])
      for (const [name, change] of Object.entries(changes)) {
        if (phase === 'initialize' && name === 'escrowFrozen') continue;
        const swap = await bitcoinSwap({ asa: true, stage: 'deployed' });
        if (phase === 'fund') await fund(await prepare(swap, '3000'));
        const reviewed = await prepare(swap, '3000');
        const signed = algoSignatures();
        const sent = swap.algod.submissions.length;
        await change(swap);
        await expect(fund(reviewed), `${phase} ${name}`).rejects.toThrow(
          /frozen|unavailable|quota|changed|holding/,
        );
        expect(algoSignatures()).toBe(signed);
        expect(swap.algod.submissions).toHaveLength(sent);
        expect(escrowHolding(swap)).toBe(0n);
      }
  });
});

describe('Bitcoin escrow settlement groups', () => {
  test('ASA terminal groups bind the correct ABI, asset, pooled opt-in and recovery share', async () => {
    const swap = await bitcoinSwap({ asa: true });
    const { agreement, appId, shares } = swap;
    for (const optIn of [false, true])
      for (const action of ['claim', 'refund', 'punish'] as const) {
        const signature =
          action === 'punish'
            ? undefined
            : settlementSignature(swap, action === 'claim' ? shares.xin : shares.ali);
        const build = (maxFee: bigint) =>
          lifecycle.buildBitcoinContractAction(
            agreement,
            appId,
            action,
            suggested(swap),
            action === 'punish' ? 2000n : 200n,
            action === 'claim',
            maxFee,
            signature,
            optIn,
          );
        const txns = build(10000n);
        expect(txns).toHaveLength(optIn ? 3 : 2);
        const call = txns.at(-1)!;
        expect(txns[0].sender.toString()).toBe(swap.sponsor);
        expect(call.fee).toBe((action === 'claim' ? 9000n : 8000n) + (optIn ? 1000n : 0n));
        expect(call.applicationCall!.foreignAssets).toEqual([ASA_ID]);
        expect(call.applicationCall!.appArgs[0]).toEqual(
          algosdk.ABIMethod.fromSignature(
            {
              claim: 'leakyClaim(byte[])void',
              refund: 'leakyRefund(byte[])void',
              punish: 'punishRefund()void',
            }[action],
          ).getSelector(),
        );
        if (optIn) {
          expect(txns[1].assetTransfer!.assetIndex).toBe(ASA_ID);
          expect(txns[1].assetTransfer!.amount).toBe(0n);
          expect(txns[1].fee).toBe(0n);
          expect(txns[1].sender.toString()).toBe(txns[1].assetTransfer!.receiver.toString());
          expect(() => build(8999n)).toThrow(/fee exceeds/);
        }
        const recoverer = action === 'claim' ? 'ali' : 'xin';
        const extract = (transaction: algosdk.Transaction) =>
          lifecycle.extractBitcoinRecoveryShare(
            agreement,
            appId,
            recoverer,
            transaction,
            transaction.firstValid,
            transaction.txID(),
          );
        if (action === 'punish') {
          expect(call.applicationCall!.appArgs).toHaveLength(1);
          expect(() => extract(call)).toThrow(/Punish reveals no/);
          continue;
        }
        expect(hex.encode(extract(call))).toBe(
          hex.encode(action === 'claim' ? shares.xin : shares.ali),
        );
        const wrongMethod = algosdk.decodeUnsignedTransaction(call.toByte());
        (wrongMethod.applicationCall!.appArgs as Uint8Array[])[0] = algosdk.ABIMethod.fromSignature(
          `${action === 'claim' ? 'leakyClaim' : 'leakyRefund'}(byte[],pay)void`,
        ).getSelector();
        expect(() => extract(wrongMethod)).toThrow(/confirmed counterparty/);
      }
  });

  test('ASA saved terminal groups authenticate the opt-in and final app call independently', async () => {
    const swap = await bitcoinSwap({ asa: true });
    const { agreement, appId, shares } = swap;
    const sponsor = bitcoinSwapSponsor(appId, agreement);
    for (const optIn of [false, true])
      for (const action of ['claim', 'refund', 'punish'] as const) {
        const round = action === 'punish' ? 2000n : 200n;
        const txns = lifecycle.buildBitcoinContractAction(
          agreement,
          appId,
          action,
          suggested(swap),
          round,
          action === 'claim',
          10000n,
          action === 'punish'
            ? undefined
            : settlementSignature(swap, action === 'claim' ? shares.xin : shares.ali),
          optIn,
        );
        await swap.become(action === 'claim' ? 'xin' : 'ali');
        const signed = [
          algosdk.signLogicSigTransactionObject(txns[0], sponsor).blob,
          ...(await signRawTransactions(
            SECRET,
            0,
            txns.slice(1).map((txn) => txn.toByte()),
          )),
        ];
        const record = {
          ready: action === 'claim',
          round: String(round),
          unsigned: txns.map((txn) => algosdk.bytesToBase64(txn.toByte())),
          signed: signed.map((blob) => algosdk.bytesToBase64(blob)),
        };
        const check = (value: typeof record) =>
          lifecycle.assertBitcoinContractRecord(value, agreement, appId, action);
        expect(check(record)).toHaveLength(txns.length);
        for (let index = 0; index < txns.length; index++) {
          const altered = structuredClone(record);
          const entry = algosdk.decodeSignedTransaction(
            algosdk.base64ToBytes(altered.signed[index]),
          );
          if (index === 0) entry.lsig!.logic[0] ^= 1;
          else entry.sig![0] ^= 1;
          altered.signed[index] = algosdk.bytesToBase64(algosdk.encodeMsgpack(entry));
          expect(() => check(altered)).toThrow();
        }
        if (optIn) {
          const altered = structuredClone(record);
          const txn = algosdk.decodeUnsignedTransaction(algosdk.base64ToBytes(altered.unsigned[1]));
          (txn.assetTransfer as { amount: bigint }).amount = 1n;
          altered.unsigned[1] = algosdk.bytesToBase64(txn.toByte());
          expect(() => check(altered)).toThrow();
        }
      }
  });

  test('native actions enforce method, sponsor, deadlines, fee ceiling and app-bound revealing signatures', async () => {
    const swap = await bitcoinSwap();
    const { agreement, appId, shares } = swap;
    const signatures: Record<string, Uint8Array | undefined> = {
      claim: settlementSignature(swap, shares.xin),
      refund: settlementSignature(swap, shares.ali),
    };
    const build = (
      action: 'ready' | 'claim' | 'refund' | 'punish',
      round: bigint,
      ready: boolean,
      { id = appId, fee = 10000n, signature = signatures[action] } = {},
    ) =>
      lifecycle.buildBitcoinContractAction(
        agreement,
        id,
        action,
        suggested(swap),
        round,
        ready,
        fee,
        signature,
      );
    for (const [action, round, ready] of [
      ['ready', 200n, false],
      ['claim', 200n, true],
      ['claim', 1001n, false],
      ['refund', 200n, false],
      ['punish', 2000n, false],
      ['punish', 2000n, true],
    ] as const) {
      const txns = build(action, round, ready);
      expect(txns).toHaveLength(2);
      expect(txns[0].sender.toString()).toBe(swap.sponsor);
      expect(txns[0].fee).toBe(0n);
      expect(txns[1].fee).toBe(action === 'ready' ? 2000n : 8000n);
      expect(txns[1].applicationCall!.onComplete).toBe(
        action === 'ready'
          ? algosdk.OnApplicationComplete.NoOpOC
          : algosdk.OnApplicationComplete.DeleteApplicationOC,
      );
      expect(txns[1].applicationCall!.appArgs).toHaveLength(
        action === 'claim' || action === 'refund' ? 2 : 1,
      );
      expect(txns[0].lastValid - txns[0].firstValid).toBeLessThanOrEqual(19n);
      if (action === 'ready') expect(txns[0].payment!.amount).toBe(102000n);
      else expect(txns[0].payment!.closeRemainderTo!.toString()).toBe(txns[1].sender.toString());
    }
    for (const [action, round, ready] of [
      ['ready', 900n, false],
      ['ready', 200n, true],
      ['claim', 200n, false],
      ['claim', 1900n, true],
      ['refund', 200n, true],
      ['refund', 1000n, false],
      ['punish', 1999n, true],
    ] as const)
      expect(() => build(action, round, ready)).toThrow(/safety window/);
    expect(() => build('claim', 200n, true, { signature: signatures.refund })).toThrow(/signature/);
    expect(() => build('claim', 200n, true, { id: appId + 1n })).toThrow(/signature/);
    expect(() => build('punish', 2000n, true, { signature: signatures.claim })).toThrow(
      /signature/,
    );
    expect(() => build('ready', 200n, false, { fee: 1000n })).toThrow(/fee/);
    for (const [action, role, key, ready] of [
      ['claim', 'ali', shares.xin, true],
      ['refund', 'xin', shares.ali, false],
    ] as const) {
      const call = algosdk.decodeUnsignedTransaction(build(action, 200n, ready)[1].toByte());
      const extract = (id: bigint, party: 'ali' | 'xin', round: bigint) =>
        lifecycle.extractBitcoinRecoveryShare(agreement, id, party, call, round, call.txID());
      const recovered = extract(appId, role, 201n);
      expect(recovered).toEqual(key);
      recovered.fill(0);
      const control = { round: '201', transaction: hex.encode(call.toByte()), txId: call.txID() };
      const other = role === 'ali' ? 'xin' : 'ali';
      expect(() =>
        lifecycle.assertBitcoinRecoveredControl(control, agreement, appId, role),
      ).not.toThrow();
      for (const [value, id, party] of [
        [{ ...control, round: '0' }, appId, role],
        [control, appId + 1n, role],
        [control, appId, other],
      ] as const)
        expect(() =>
          lifecycle.assertBitcoinRecoveredControl(value, agreement, id, party),
        ).toThrow();
      expect(() => extract(appId, role, 0n)).toThrow(/confirmed/);
      expect(() => extract(appId + 1n, role, 201n)).toThrow(/confirmed/);
      expect(() => extract(appId, other, 201n)).toThrow(/own-share/);
    }
    const punish = build('punish', 2000n, false)[1];
    expect(() =>
      lifecycle.extractBitcoinRecoveryShare(agreement, appId, 'xin', punish, 2001n, punish.txID()),
    ).toThrow(/no Bitcoin recovery share/);
    const funded = new Transaction();
    funded.addInput({ txid: '23'.repeat(32), index: 0 });
    funded.addOutput({ script: swap.deposit.script, amount: SATOSHIS });
    const snapshot = {
      network: swap.deposit.network,
      address: swap.deposit.address,
      height: 200,
      blockHash: '45'.repeat(32),
      outputs: [
        {
          txid: funded.id,
          index: 0,
          amount: SATOSHIS,
          blockHeight: 100,
          previousTransaction: funded.unsignedTx,
        },
      ],
    };
    const wallet = swap.xin.bitcoinAddress;
    const recovery = lifecycle.prepareBitcoinRecoveryPayment(
      agreement,
      snapshot,
      wallet,
      2n,
      1000n,
    );
    expect(recovery.change).toBe(0n);
    expect(recovery.recipient).toBe(wallet);
    expect(recovery.amount + recovery.fee).toBe(SATOSHIS);
    expect(() =>
      lifecycle.prepareBitcoinRecoveryPayment(
        agreement,
        { ...snapshot, outputs: [] },
        wallet,
        2n,
        1000n,
      ),
    ).toThrow(/mature unspent/);
  });
});

describe('Bitcoin escrow contract actions', () => {
  test('ASA Ready, claim, refund and punish use exact groups and reuse lost terminal receipts after deletion', async () => {
    for (const optIn of [false, true])
      for (const { action, round, ready } of [
        { action: 'ready', round: 200, ready: false },
        { action: 'claim', round: 200, ready: true },
        { action: 'claim', round: 1001, ready: false },
        { action: 'refund', round: 200, ready: false },
        { action: 'punish', round: 2000, ready: true },
        { action: 'punish', round: 2000, ready: false },
      ] as const) {
        const swap = await bitcoinSwap({ asa: true });
        swap.algod.round = round;
        if (ready) app(swap).globals.aliReady = 1n;
        const party = action === 'claim' ? swap.xin : swap.ali;
        if (optIn) swap.algod.account(party.algoAddress).assets = [];
        if (action === 'ready' || action === 'claim') depositConfirmed(swap);
        await swap.become(action === 'claim' ? 'xin' : 'ali');
        const params = request(swap, action);
        const reviewed = await review(params);
        expectNoKeyUse(swap);
        expect(reviewed.recipientOptIn).toBe(optIn && action !== 'ready');
        swap.algod.loseNextResponse = true;
        await expect(executeBitcoinContractAction(reviewed, SECRET, SITE)).rejects.toThrow(
          /uncertain/,
        );
        const revealing = action === 'claim' || action === 'refund';
        expect(shareUses()).toBe(revealing ? 1 : 0);
        expect(algoSignatures()).toBe(1);
        expect(swap.algod.submissions).toHaveLength(1);
        const group = swap.algod.submissions[0].map(({ txn }) => txn);
        expect(group).toHaveLength(optIn && action !== 'ready' ? 3 : 2);
        if (action !== 'ready') expect(swap.algod.applications.has(swap.appId)).toBe(false);
        if (action === 'refund' || action === 'punish') expect(swap.btc.addressQueries).toEqual([]);
        swap.algod.round = 2500;
        const receipt = await executeBitcoinContractAction(await review(params), SECRET, SITE);
        expect(receipt.txId).toBe(group.at(-1)!.txID());
        expect(shareUses()).toBe(revealing ? 1 : 0);
        expect(algoSignatures()).toBe(1);
        expect(swap.algod.submissions).toHaveLength(1);
      }
  });

  test('ASA claim treasury and optional opt-in fees fail closed one microALGO below their exact limits', async () => {
    for (const optIn of [false, true]) {
      const swap = await bitcoinSwap({ asa: true });
      depositConfirmed(swap);
      app(swap).globals.aliReady = 1n;
      if (optIn) swap.algod.account(swap.xin.algoAddress).assets = [];
      const before = await stored();
      const reviewed = await review(
        request(swap, 'claim', { maxFeeMicroAlgos: optIn ? '9999' : '8999' }),
      );
      await expect(executeBitcoinContractAction(reviewed, SECRET, SITE)).rejects.toThrow(
        /fee exceeds/,
      );
      expectNoKeyUse(swap);
      expect(swap.algod.submissions).toEqual([]);
      expect(await stored()).toEqual(before);
    }
  });

  test('ASA terminal holdings, metadata, opt-in and fees are rechecked before any share unlock or signing', async () => {
    const changes: Record<string, (swap: Swap) => unknown> = {
      escrowFrozen: (swap) => (holding(swap, swap.escrow)!.frozen = true),
      recipientFrozen: (swap) => (holding(swap, swap.ali.algoAddress)!.frozen = true),
      metadata: (swap) => (swap.algod.assets.get(ASA_ID)!.decimals = 5),
      initialization: (swap) => (app(swap).globals.initialized = 0n),
      optIn: (swap) => (swap.algod.account(swap.ali.algoAddress).assets = []),
      balance: (swap) => {
        swap.algod.account(swap.ali.algoAddress).amount = 0n;
        swap.algod.account(swap.sponsor).amount = 102_000n;
      },
      fee: () => {},
    };
    for (const [name, change] of Object.entries(changes)) {
      const swap = await bitcoinSwap({ asa: true });
      await swap.become('ali');
      if (name === 'fee') swap.algod.account(swap.ali.algoAddress).assets = [];
      const reviewed = await review(
        request(swap, 'refund', { maxFeeMicroAlgos: name === 'fee' ? '8999' : '10000' }),
      );
      change(swap);
      await expect(executeBitcoinContractAction(reviewed, SECRET, SITE), name).rejects.toThrow(
        /ASA|fee exceeds/,
      );
      expectNoKeyUse(swap);
      expect(swap.algod.submissions).toEqual([]);
    }
  });

  test('ASA settlement approval names the asset, actual holding, reserve return and opt-in without preapproving disclosure', async () => {
    const swap = await bitcoinSwap({ asa: true });
    await swap.become('ali');
    swap.algod.account(swap.ali.algoAddress).assets = [];
    const params = request(swap, 'refund');
    const prepared = await prepareBitcoinLifecycle(params, SECRET, SITE);
    const reviewed = await reviewBitcoinLifecycle(prepared, SECRET, SITE);
    const html = (
      await render(
        createElement(BitcoinLifecycleReview, {
          params,
          prepared,
          reviewed,
          revealingApproved: false,
          onRevealingApproval() {},
          disabled: false,
        }),
      )
    ).innerHTML;
    expect(bitcoinActionLabel('refund', prepared)).toBe('Leaky refund ASA');
    expect(html).toMatch(/ASA ID<\/dt><dd>10458941/);
    expect(html).toMatch(/Current escrow holding<\/dt><dd>1 ASA/);
    expect(html).toMatch(/0\.005 ASA only if the treasury holding is eligible/);
    expect(html).toContain(
      `ALGO reserve recipient</dt><dd class="address">${swap.ali.algoAddress}`,
    );
    expect(html).toMatch(/additional minimum balance 0\.1 ALGO/);
    expect(html).toMatch(/id="bitcoin-revealing-approval"/);
    expect(html).not.toMatch(/checked=""|Unsupported ASA/);
    expect(shareUses()).toBe(0);
    expect(algoSignatures()).toBe(0);
  });

  test('Ready rechecks mature unspent BTC after review and blocks a reorg before signing', async () => {
    for (const reorg of [true, false]) {
      const swap = await bitcoinSwap();
      await swap.become('ali');
      const funding = depositConfirmed(swap);
      const reviewed = await review(request(swap, 'ready'));
      expect(algoSignatures()).toBe(0);
      expect(shareUses()).toBe(0);
      if (reorg) {
        swap.btc.unconfirm(funding);
        await expect(executeBitcoinContractAction(reviewed, SECRET, SITE)).rejects.toThrow(
          /reorged|funding changed/,
        );
        expectNoKeyUse(swap);
      } else {
        expect((await executeBitcoinContractAction(reviewed, SECRET, SITE)).action).toBe('ready');
        expect(app(swap).globals.aliReady).toBe(1n);
        expect(shareUses()).toBe(0);
        expect(swap.algod.submissions).toHaveLength(1);
      }
    }
  });

  test('refund approval is the first revealing boundary and a lost confirmed result resumes after app deletion', async () => {
    const swap = await bitcoinSwap();
    await swap.become('ali');
    const params = request(swap, 'refund');
    const reviewed = await review(params);
    expectNoKeyUse(swap);
    expect(swap.btc.addressQueries).toEqual([]);
    swap.algod.loseNextResponse = true;
    await expect(executeBitcoinContractAction(reviewed, SECRET, SITE)).rejects.toThrow(
      /outcome is uncertain/,
    );
    expect(shareUses()).toBe(1);
    expect(swap.algod.simulations).toBe(1);
    expect(swap.algod.submissions).toHaveLength(1);
    expect(swap.algod.applications.has(swap.appId)).toBe(false);
    swap.algod.round = 2500;
    const receipt = await executeBitcoinContractAction(await review(params), SECRET, SITE);
    expect(receipt.action).toBe('refund');
    expect(shareUses()).toBe(1);
    expect(algoSignatures()).toBe(1);
    expect(swap.algod.submissions).toHaveLength(1);
  });

  test('punish refunds ALGO without unlocking any Bitcoin swap share or querying BTC addresses', async () => {
    const swap = await bitcoinSwap();
    await swap.become('ali');
    swap.algod.round = 2000;
    const receipt = await executeBitcoinContractAction(
      await review(request(swap, 'punish')),
      SECRET,
      SITE,
    );
    expect(receipt.action).toBe('punish');
    expect(shareUses()).toBe(0);
    expect(swap.btc.addressQueries).toEqual([]);
    expect(swap.algod.submissions[0][1].txn.applicationCall!.appArgs).toHaveLength(1);
  });
});

describe('Bitcoin swap application binding and inspection', () => {
  test('saveLeakSwap binds one verified application per agreement and party', async () => {
    const swap = await bitcoinSwap();
    const save = (appId = swap.params.appId) =>
      saveBitcoinSwapApplication(swap.digest, appId, SECRET, SITE);
    const escrow = swap.algod.account(swap.escrow);
    const key = app(swap).globals.xinXternalPK;
    const mismatch = (on: boolean) => {
      app(swap).globals.xinXternalPK = on ? crypto.getRandomValues(new Uint8Array(33)) : key;
    };
    escrow.amount = 0n;
    await expect(save()).rejects.toThrow(/not correctly funded/);
    escrow.amount = 1_000_000n;
    mismatch(true);
    await expect(save()).rejects.toThrow(/does not match/);
    expect(await keys('leakswapBitcoinLifecycle:')).toEqual([]);
    mismatch(false);
    await save();
    const [journal] = await keys('leakswapBitcoinLifecycle:');
    const envelope = (await stored())[journal];
    expect(await openRecord(envelope, SECRET, 'journal')).toEqual({
      version: 1,
      agreementDigest: swap.digest,
      algoGenesisHash: swap.offer.algoGenesisHash,
      algoAddress: swap.xin.algoAddress,
      origin: SITE,
      appId: swap.params.appId,
    });
    await save();
    expect((await stored())[journal]).toEqual(envelope);
    await expect(save(String(swap.appId + 1n))).rejects.toThrow(/another application/);
    expect((await stored())[journal]).toEqual(envelope);
    await prepareBitcoinLifecycle(swap.params, SECRET, SITE);
    // Ali binds only a verified application, whatever its funding.
    await swap.become('ali');
    escrow.amount = 0n;
    mismatch(true);
    await expect(save()).rejects.toThrow(/does not match/);
    mismatch(false);
    await save();
    expect(await keys('leakswapBitcoinLifecycle:')).toHaveLength(1);
  });

  test('inspection needs only the saved app binding and discovers the settlement from history or LocalNet blocks', async () => {
    for (const indexerOnline of [true, false]) {
      const swap = await bitcoinSwap();
      await swap.become('ali');
      const inspect = async () =>
        executeBitcoinLifecycle(await review(request(swap, 'inspect')), SECRET, SITE);
      await expect(inspect()).rejects.toThrow(/Original verified app context is unavailable/);
      await saveBitcoinSwapApplication(swap.digest, swap.params.appId, SECRET, SITE);
      if (indexerOnline) await expect(inspect()).rejects.toThrow(/No confirmed settlement found/);
      depositConfirmed(swap);
      const claim = await counterpartySettles(swap, 'claim');
      swap.algod.indexerOnline = indexerOnline;
      const { settlement } = await inspect();
      expect({ ...settlement }).toEqual({
        kind: 'claim',
        txId: claim.txId,
        confirmedRound: String(claim.round),
      });
      expect(shareUses()).toBe(0);
    }
  });
});

describe('Bitcoin deposit', () => {
  test('competing approvals serialize across popups and sign and broadcast only once', async () => {
    const swap = await bitcoinSwap();
    const reviews = await Promise.all([review(swap.params), review(swap.params)]);
    const signed = btcSignatures();
    const results = await Promise.all(
      reviews.map((reviewed) => executeBitcoinDeposit(reviewed, SECRET, SITE)),
    );
    expect(results[0].txid).toBe(results[1].txid);
    expect(btcSignatures() - signed).toBe(1);
    expect(swap.btc.broadcasts).toHaveLength(1);
    expect(shareUses()).toBe(0);
  });

  test('is refused once another wallet has paid the swap address, even unconfirmed', async () => {
    const swap = await bitcoinSwap();
    const reviewed = await review(swap.params);
    const signed = btcSignatures();
    swap.btc.fund(swap.deposit.address, 1n, undefined);
    await expect(executeBitcoinDeposit(reviewed, SECRET, SITE)).rejects.toThrow(
      /already received funds/,
    );
    expect(btcSignatures()).toBe(signed);
    expect(swap.btc.broadcasts).toEqual([]);
  });

  test('automatic BTC fees query only after consent, enforce a wallet cap and never fall back', async () => {
    const swap = await bitcoinSwap();
    const prepared = await prepareBitcoinLifecycle(
      { ...swap.params, feeRate: 'auto', maxFeeSatoshis: 'auto' },
      SECRET,
      SITE,
    );
    expect(swap.btc.addressQueries).toEqual([]);
    expect(swap.btc.feeEstimateRequests).toBe(0);
    const reviewed = await reviewBitcoinLifecycle(prepared, SECRET, SITE);
    expect(swap.btc.feeEstimateRequests).toBe(1);
    expect(reviewed.payment!.feeRate).toBe(2n);
    expect(reviewed.payment!.maxFee).toBe(1000n);
    swap.btc.feeRate = null;
    await expect(reviewBitcoinLifecycle(prepared, SECRET, SITE)).rejects.toThrow(
      /no fee estimate.*no other server was queried/,
    );
    expect(swap.btc.feeEstimateRequests).toBe(2);
    swap.btc.feeRate = 10000;
    await expect(reviewBitcoinLifecycle(prepared, SECRET, SITE)).rejects.toThrow(
      /fee exceeds|funds|balance/i,
    );
    expect(swap.btc.broadcasts).toEqual([]);
    await executeBitcoinDeposit(reviewed, SECRET, SITE);
    expect(swap.btc.broadcasts).toHaveLength(1);
  });

  test('node consent preparation performs no BTC address queries or writes', async () => {
    const swap = await bitcoinSwap();
    const before = await stored();
    const prepared = await prepareBitcoinLifecycle(swap.params, SECRET, SITE);
    expect(prepared.depositAddress).toBe(swap.deposit.address);
    expect(swap.btc.addressQueries).toEqual([]);
    expect(await stored()).toEqual(before);
    swap.algod.account(swap.escrow).amount--;
    await expect(prepareBitcoinLifecycle(swap.params, SECRET, SITE)).rejects.toThrow(
      /not correctly funded/,
    );
    swap.algod.account(swap.escrow).amount++;
    await importBitcoinWallet(generateBitcoinMnemonic(), SECRET, { network: 'signet', account: 0 });
    await expect(prepareBitcoinLifecycle(swap.params, SECRET, SITE)).rejects.toThrow(
      /ordinary Bitcoin wallet/,
    );
  });

  test('persists signed bytes before broadcast and recovers a lost response after restart and expiry', async () => {
    const swap = await bitcoinSwap();
    const reviewed = await review(swap.params);
    expect(reviewed.payment!.recipient).toBe(swap.deposit.address);
    swap.btc.loseNextResponse = true;
    await expect(executeBitcoinDeposit(reviewed, SECRET, SITE)).rejects.toThrow(
      /outcome is uncertain/,
    );
    expect(swap.btc.broadcasts).toHaveLength(1);
    expect(JSON.stringify(await stored())).not.toMatch(/privateKey|psbt|satoshis/);
    swap.algod.round = 1100;
    const receipt = await executeBitcoinDeposit(await review(swap.params), SECRET, SITE);
    expect(receipt.status).toBe('pending');
    expect(receipt.txid).toBe(Transaction.fromRaw(hex.decode(swap.btc.broadcasts[0])).id);
    expect(swap.btc.broadcasts).toHaveLength(1);
  });

  test('storage failure, stale inputs and changed nodes prevent any broadcast', async () => {
    const failures: Record<string, (swap: Swap) => unknown> = {
      storage: () => (extensionFaults.failWrites = true),
      spent: (swap) => swap.btc.spendAll(swap.xin.bitcoinAddress),
      settings: () => changeNetworkSettings(),
      endpoint: (swap) => saveBitcoinEndpoint(swap.btc.network, 'http://127.0.0.1:3003'),
    };
    for (const [name, fail] of Object.entries(failures)) {
      const swap = await bitcoinSwap();
      const reviewed = await review(swap.params);
      await fail(swap);
      await expect(executeBitcoinDeposit(reviewed, SECRET, SITE), name).rejects.toThrow();
      expect(swap.btc.broadcasts).toEqual([]);
    }
  });

  test('an uncertain broadcast can only retry identical saved bytes and cannot replace spent inputs', async () => {
    const swap = await bitcoinSwap();
    // The node drops both the transaction and the reply.
    swap.btc.loseNextResponse = true;
    swap.btc.acceptBroadcasts = false;
    await expect(executeBitcoinDeposit(await review(swap.params), SECRET, SITE)).rejects.toThrow(
      /uncertain/,
    );
    swap.btc.acceptBroadcasts = true;
    const resumed = await review(swap.params);
    await executeBitcoinDeposit(resumed, SECRET, SITE);
    expect(swap.btc.broadcasts).toHaveLength(2);
    expect(swap.btc.broadcasts[0]).toBe(swap.btc.broadcasts[1]);
    swap.btc.spendAll(swap.xin.bitcoinAddress);
    swap.btc.spendAll(swap.deposit.address);
    await expect(executeBitcoinDeposit(resumed, SECRET, SITE)).rejects.toThrow(
      /spent|reorged|mature/,
    );
    expect(swap.btc.broadcasts).toHaveLength(2);
  });
});

describe('Bitcoin recovery after a counterparty settlement', () => {
  test.each([
    [false, 'ali'],
    [false, 'xin'],
    [true, 'ali'],
    [true, 'xin'],
  ] as const)(
    'ASA %s, %s: recovers BTC locally and resumes a lost sweep without re-signing',
    async (asa, role) => {
      const swap = await bitcoinSwap({ asa });
      if (role === 'xin') {
        await executeBitcoinDeposit(await review(swap.params), SECRET, SITE);
        swap.btc.mine(6);
      } else {
        await swap.become('ali');
        await saveBitcoinSwapApplication(swap.digest, swap.params.appId, SECRET, SITE);
        depositConfirmed(swap);
      }
      const settlement = await counterpartySettles(swap, role === 'ali' ? 'claim' : 'refund');
      const kind = role === 'ali' ? 'claim' : 'refund';
      const reveal = role === 'ali' ? 'refund' : 'claim';
      const observed = async () => ({
        stored: await stored(),
        addressQueries: [...swap.btc.addressQueries],
        broadcasts: [...swap.btc.broadcasts],
        btcSignatures: btcSignatures(),
        algoSignatures: algoSignatures(),
        shareUses: shareUses(),
      });

      // Inspection is read-only and requires the settlement in its reported block.
      const before = await observed();
      const inspection = await review(
        request(swap, 'inspect', { settlementTxId: settlement.txId }),
      );
      expect(inspection.payment).toBeNull();
      expect(inspection.evidence).toBeNull();
      expect(inspection.prepared.wallet).toBeNull();
      const inspected = await executeBitcoinLifecycle(inspection, SECRET, SITE);
      expect(inspected.action).toBe('inspect');
      expect(inspected.settlement).toEqual({
        kind,
        txId: settlement.txId,
        confirmedRound: String(settlement.round),
      });
      expect(await observed()).toEqual(before);
      const pending = swap.algod.confirmed.get(settlement.txId)!;
      const block = swap.algod.blocks.get(settlement.round)!;
      swap.algod.confirmed.delete(settlement.txId);
      swap.algod.blocks.set(
        settlement.round,
        block.filter(({ txn }) => txn.txID() !== settlement.txId),
      );
      await expect(executeBitcoinLifecycle(inspection, SECRET, SITE)).rejects.toThrow(
        /not found in its reported block/,
      );
      swap.algod.confirmed.set(settlement.txId, pending);
      swap.algod.blocks.set(settlement.round, block);
      expect(await observed()).toEqual(before);

      // Retaining control rechecks the deposit, unlocks the share once and broadcasts nothing.
      const recover = request(swap, 'recover', { settlementTxId: settlement.txId });
      const retain = { ...recover, retain: true as const };
      const retained = await review(retain);
      expect(retained.payment).toBeNull();
      expect(retained.prepared.wallet).toBeNull();
      expect(shareUses()).toBe(0);
      const [output] = swap.btc.unspent(swap.deposit.address);
      const height = output.height;
      delete output.height;
      await expect(executeBitcoinRecovery(retained, SECRET, SITE)).rejects.toThrow(
        /no longer confirmed/,
      );
      expect(shareUses()).toBe(0);
      output.height = height;
      const sent = swap.btc.broadcasts.length;
      const controls: Receipt[] = await Promise.all([
        executeBitcoinRecovery(retained, SECRET, SITE),
        executeBitcoinRecovery(retained, SECRET, SITE),
      ]);
      for (const control of controls) expect(control.retained).toBe(true);
      expect(controls[0].status).toBe('confirmed');
      expect(controls[0].amount).toBe(swap.offer.satoshis);
      expect(swap.btc.broadcasts).toHaveLength(sent);
      expect(swap.btc.unspent(swap.deposit.address)).toHaveLength(1);
      expect(shareUses()).toBe(1);

      // The inventory lists the retained swap from saved records alone.
      const inventoryBefore = await observed();
      const [row] = await listSavedBitcoinSwaps(SECRET);
      expect(row).toMatchObject({
        state: 'retained',
        address: swap.deposit.address,
        appId: swap.params.appId,
        role,
        settlementTxId: settlement.txId,
        settlement: { kind, txId: settlement.txId },
      });
      expect(row.settlement!.confirmedRound).toMatch(/^[1-9][0-9]*$/);
      expect(JSON.parse(JSON.stringify(row.agreement))).toEqual(
        JSON.parse(JSON.stringify(swap.agreement)),
      );
      const { agreement: publicAgreement, ...publicRow } = row;
      expect(JSON.stringify(publicAgreement)).not.toMatch(/private|ciphertext|psbt/);
      expect(JSON.stringify(publicRow)).not.toMatch(/private|signature|ciphertext|psbt/);
      expect(await observed()).toEqual(inventoryBefore);
      const [journalKey] = await keys('leakswapBitcoinLifecycle:');
      const journal = inventoryBefore.stored[journalKey] as { iv: number[] };
      await browser.storage.local.remove(journalKey);
      expect((await listSavedBitcoinSwaps(SECRET))[0]).toMatchObject({
        state: 'accepted',
        appId: null,
      });
      await browser.storage.local.set({ [journalKey]: { ...journal, iv: [] } });
      await expect(listSavedBitcoinSwaps(SECRET)).rejects.toThrow(/Invalid encrypted Bitcoin/);
      await browser.storage.local.set({ [journalKey]: journal });

      // Control survives a restart and forbids revealing the own share afterwards.
      const resumedControl: Receipt = await executeBitcoinRecovery(
        await review(retain),
        SECRET,
        SITE,
      );
      expect(resumedControl.retained).toBe(true);
      expect(shareUses()).toBe(1);
      expect(swap.btc.broadcasts).toHaveLength(sent);
      await expect(prepareBitcoinLifecycle(request(swap, reveal), SECRET, SITE)).rejects.toThrow(
        /Revealing your share is forbidden/,
      );

      // The sweep to the own wallet is signed once and resumed after a lost response.
      const sweep = await review(recover);
      expect(shareUses()).toBe(1);
      expect(sweep.payment!.recipient).toBe(swap[role].bitcoinAddress);
      expect(sweep.payment!.change).toBe(0n);
      swap.btc.loseNextResponse = true;
      await expect(executeBitcoinRecovery(sweep, SECRET, SITE)).rejects.toThrow(
        /recovery outcome is uncertain/,
      );
      expect(shareUses()).toBe(2);
      const sends = swap.btc.broadcasts.length;
      const receipt = await executeBitcoinRecovery(await review(recover), SECRET, SITE);
      expect(receipt).toMatchObject({ action: 'recover', status: 'pending' });
      expect(swap.btc.broadcasts).toHaveLength(sends);
      expect(shareUses()).toBe(2);
      expect(JSON.stringify(receipt)).not.toMatch(/private|share|psbt/);
      const [transfer] = await listSavedBitcoinSwaps(SECRET);
      expect(transfer).toMatchObject({
        state: 'transfer-saved',
        transferTxId: receipt.txid,
        settlementTxId: settlement.txId,
        settlement: { txId: settlement.txId, confirmedRound: String(settlement.round) },
      });
      expect(JSON.stringify(transfer).replace(/"signature":"[0-9a-f]+"/g, '')).not.toMatch(
        /private|ciphertext|psbt|signed/,
      );

      // A backup restored into an empty swap store resumes the saved sweep without signing.
      const password = 'backup-only-password';
      const backup = await exportSwapBackup(browser.storage.local, SECRET, password);
      const reencrypted = storageArea();
      const restored = await restoreSwapBackup(reencrypted, backup, password, 'new-password');
      const saved = await openRecord<{ recovery: { signed: string } }>(
        (await reencrypted.get(journalKey))[journalKey],
        'new-password',
        'journal',
      );
      expect(saved.recovery.signed).toBe(swap.btc.broadcasts.at(-1));
      const swapKeys = Object.keys(await reencrypted.get(null));
      expect(swapKeys).toHaveLength(restored);
      const live = await stored();
      await browser.storage.local.remove(swapKeys);
      vi.clearAllMocks();
      await restoreSwapBackup(browser.storage.local, backup, password, SECRET);
      expect((await executeBitcoinRecovery(await review(recover), SECRET, SITE)).txid).toBe(
        receipt.txid,
      );
      expect(shareUses()).toBe(0);
      expect(btcSignatures()).toBe(0);
      expect(swap.btc.broadcasts).toHaveLength(sends);

      // An older backup, from before the sweep, cannot overwrite swaps or re-reveal a share.
      const { recovery: _sweep, ...retainedJournal } = saved;
      const older = storageArea();
      await older.set({ ...live, [journalKey]: await sealRecord(retainedJournal, SECRET) });
      const oldBackup = await exportSwapBackup(older, SECRET, password);
      await expect(
        restoreSwapBackup(browser.storage.local, oldBackup, password, SECRET),
      ).rejects.toThrow(/empty swap store/);
      await browser.storage.local.remove(swapKeys);
      await restoreSwapBackup(browser.storage.local, oldBackup, password, SECRET);
      expect((await listSavedBitcoinSwaps(SECRET))[0].state).toBe('retained');
      await expect(review(retain)).rejects.toThrow(/confirmed, unspent Bitcoin deposit/);
      await expect(prepareBitcoinLifecycle(request(swap, reveal), SECRET, SITE)).rejects.toThrow(
        /Revealing your share is forbidden/,
      );
      expect(shareUses()).toBe(0);
      expect(btcSignatures()).toBe(0);
      expect(swap.btc.broadcasts).toHaveLength(sends);

      // A backup whose saved sweep signature was altered is refused without writing anything.
      const file = JSON.parse(backup);
      const payload = await openRecord<{ entries: [string, unknown][] }>(
        file.envelope,
        password,
        'backup',
      );
      const witness = Transaction.fromRaw(hex.decode(saved.recovery.signed)).getInput(0)
        .finalScriptWitness![0];
      const forged = witness.slice();
      forged[10] ^= 1;
      for (const entry of payload.entries)
        if (entry[0] === journalKey) {
          const value = entry[1] as typeof saved;
          value.recovery.signed = value.recovery.signed.replace(
            hex.encode(witness),
            hex.encode(forged),
          );
        }
      const hostile = JSON.stringify({ ...file, envelope: await sealRecord(payload, password) });
      const rejected = storageArea();
      const writes = vi.spyOn(rejected, 'set');
      await expect(
        restoreSwapBackup(rejected, hostile, password, 'new-password'),
      ).rejects.toThrow();
      expect(writes).not.toHaveBeenCalled();
    },
  );
});
