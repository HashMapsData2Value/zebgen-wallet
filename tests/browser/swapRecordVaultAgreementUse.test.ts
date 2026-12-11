import { describe, expect, test, vi } from 'vitest';
import algosdk from 'algosdk';
import { browser } from 'wxt/browser';
import {
  listVerifiedLeakSwaps,
  saveVerifiedLeakSwap,
  validateAgreementSigning,
  verifyAgreementApplication,
} from '../../lib/wallet/swapRecordVault';
import { settleLeakSwap } from '../../lib/wallet/settleLeakSwap';
import { listSwapRecords, saveSwapRecord } from '../../lib/wallet/swapRecords';
import { agreementSponsorFunding } from '../../lib/wallet/swapAgreementTransactions';
import { recoverCombinedWallet } from '../../lib/wallet/combinedRecovery';
import { getWalletMeta, setWalletMeta } from '../../lib/wallet/db';
import { saveMoneroWallet } from '../../lib/wallet/moneroVault';
import { swapContract } from '../../lib/swap/contracts';
import { prepareSwapDeployment } from '../../lib/swap/deploySwap';
import {
  ASA,
  ALGO_AMOUNT,
  computeCombinedAddress,
  moneroSwap,
  secondApplication,
  storeAsLegacyAgreement,
} from './support/moneroSwap';
import { bitcoinSwap } from './support/bitcoinSwap';
import { SECRET, SITE } from './support/zebgen';

// Tables below replay many agreements, each with production-cost key derivation.
vi.setConfig({ testTimeout: 300_000 });

type Swap = Awaited<ReturnType<typeof moneroSwap>>;
const asaId = BigInt(ASA.id);
const stored = () => browser.storage.local.get(null);
const app = (swap: Swap) => swap.algod.applications.get(swap.appId)!;
const records = () => listSwapRecords(browser.storage.local, SECRET);
const agreementUses = async () =>
  Object.keys(await stored()).filter((key) => key.startsWith('leakswapAgreementUse:'));
const encode = (txns: algosdk.Transaction[]) =>
  txns.map((txn) => algosdk.bytesToBase64(algosdk.encodeUnsignedTransaction(txn)));
const suggested = (swap: Swap, fee = 1000n): algosdk.SuggestedParams => ({
  fee,
  minFee: 1000n,
  flatFee: true,
  firstValid: BigInt(swap.algod.round),
  lastValid: BigInt(swap.algod.round) + 100n,
  genesisHash: algosdk.base64ToBytes(swap.algod.genesisHash),
});
// The page asks Zebgen to sign a group bound to the agreement.
const sign = (
  swap: Swap,
  txns: algosdk.Transaction[],
  change: Partial<Parameters<typeof validateAgreementSigning>[0]> = {},
) =>
  validateAgreementSigning(
    {
      agreementDigest: swap.digest,
      agreementAppId: swap.params.appId,
      indexesToSign: txns.map((_, index) => index),
      txns: encode(txns),
      ...change,
    },
    SECRET,
  );
const payment = (swap: Swap, receiver: string, amount: bigint) =>
  algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: swap.ali.algoAddress,
    receiver,
    amount,
    suggestedParams: suggested(swap),
  });
// Ali's atomic native funding group: escrow amount and fee sponsor reserve.
const funding = (swap: Swap, appId = swap.appId, sponsorAmount?: bigint) =>
  algosdk.assignGroupID([
    payment(swap, swap.algod.appAddress(appId), BigInt(ALGO_AMOUNT)),
    payment(swap, swap.sponsor, sponsorAmount ?? agreementSponsorFunding(swap.agreement)),
  ]);
// The page saves the swap once the combined address is known.
const saveSwap = async (swap: Swap, appId = swap.params.appId, origin?: string) => {
  await computeCombinedAddress(swap);
  return saveVerifiedLeakSwap({ appId, agreementDigest: swap.digest }, SECRET, origin);
};

describe('ASA agreement signing and verification', () => {
  test('signing binds initialization and atomic token and sponsor funding, including omitted digests', async () => {
    const swap = await moneroSwap({ asa: true, stage: 'deployed' });
    const escrow = swap.escrow;
    const sponsorFunding = agreementSponsorFunding(swap.agreement);
    const initialize = (amount = 200_000n) => {
      const composer = new algosdk.AtomicTransactionComposer();
      composer.addMethodCall({
        appID: swap.appId,
        sender: swap.ali.algoAddress,
        suggestedParams: suggested(swap, 2000n),
        method: algosdk.ABIMethod.fromSignature('initializeEscrow(pay)void'),
        methodArgs: [{ txn: payment(swap, escrow, amount), signer: async () => [] }],
        appForeignAssets: [asaId],
        signer: async () => [],
      });
      return composer.buildGroup().map((entry) => entry.txn);
    };
    const transfer = (change: object = {}) =>
      algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
        sender: swap.ali.algoAddress,
        receiver: escrow,
        amount: BigInt(ASA.amount),
        assetIndex: asaId,
        suggestedParams: suggested(swap),
        ...change,
      });
    const deposit = (change: object = {}, sponsor = sponsorFunding, to = swap.sponsor) => [
      transfer(change),
      payment(swap, to, sponsor),
    ];
    await sign(swap, initialize());
    await expect(sign(swap, initialize(199_999n))).rejects.toThrow(/reserve/);
    await expect(sign(swap, initialize(), { indexesToSign: [1] })).rejects.toThrow(
      /initialization/,
    );
    // The initialization group confirmed: the escrow holds the asset at zero.
    swap.algod.accounts.set(escrow, { amount: 200_000n, assets: [{ id: asaId, amount: 0n }] });
    await sign(swap, deposit());
    for (const change of [
      { amount: BigInt(ASA.amount) - 1n },
      { amount: BigInt(ASA.amount) + 1n },
      { assetIndex: 31566704n },
      { receiver: swap.xin.algoAddress },
      { assetSender: swap.xin.algoAddress },
      { closeRemainderTo: swap.xin.algoAddress },
      { rekeyTo: swap.xin.algoAddress },
    ])
      await expect(sign(swap, deposit(change)), Object.keys(change)[0]).rejects.toThrow();
    await expect(sign(swap, deposit({}, sponsorFunding - 1n))).rejects.toThrow(/sponsor funding/);
    await expect(sign(swap, deposit({}, sponsorFunding, escrow))).rejects.toThrow(
      /sponsor funding/,
    );
    // Once the swap is saved, the binding authenticates requests that omit the digest.
    await saveSwap(swap);
    await expect(
      sign(swap, deposit({ amount: 1n }), { agreementDigest: undefined }),
    ).rejects.toThrow(/authenticated asset and quantity/);
    swap.algod.holding(escrow, asaId)!.amount = BigInt(ASA.amount);
    await expect(sign(swap, deposit())).rejects.toThrow(/already funded/);
  });

  test('verification rejects mismatched asset globals and ALGO bytecode', async () => {
    const swap = await moneroSwap({ asa: true });
    await verifyAgreementApplication(swap.digest, swap.appId, SECRET);
    for (const field of ['swapAsset', 'quantity']) {
      const saved = app(swap).globals[field];
      app(swap).globals[field] = BigInt(saved as bigint) + 1n;
      await expect(verifyAgreementApplication(swap.digest, swap.appId, SECRET)).rejects.toThrow(
        /authenticated asset terms/,
      );
      app(swap).globals[field] = saved;
    }
    app(swap).approval = swapContract('algo-ed25519').approvalProgram;
    await expect(verifyAgreementApplication(swap.digest, swap.appId, SECRET)).rejects.toThrow(
      /supported LeakSwap protocol/,
    );
  });
});

describe('agreement application binding', () => {
  test('competing verifications of two matching applications bind only one', async () => {
    const swap = await moneroSwap();
    const other = secondApplication(swap);
    const results = await Promise.allSettled([
      verifyAgreementApplication(swap.digest, swap.appId, SECRET),
      verifyAgreementApplication(swap.digest, other, SECRET),
    ]);
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    const bound = results[0].status === 'fulfilled' ? swap.appId : other;
    await verifyAgreementApplication(swap.digest, bound, SECRET);
  });

  test('saving cannot bind two matching applications under one agreement', async () => {
    const swap = await moneroSwap({ as: 'ali' });
    const other = secondApplication(swap);
    await saveSwap(swap);
    expect(await records()).toHaveLength(1);
    await expect(saveSwap(swap, String(other))).rejects.toThrow(/another application/);
    expect(await records()).toHaveLength(1);
    await expect(verifyAgreementApplication(swap.digest, other, SECRET)).rejects.toThrow(
      /another application/,
    );
    await verifyAgreementApplication(swap.digest, swap.appId, SECRET);
  });

  test('Bitcoin agreements are bound through their lifecycle without Monero records', async () => {
    const swap = await bitcoinSwap();
    const params = { appId: swap.params.appId, agreementDigest: swap.digest };
    expect(await saveVerifiedLeakSwap(params, SECRET, SITE)).toEqual({ appId: params.appId });
    const journals = async () =>
      Object.keys(await stored()).filter((key) => key.startsWith('leakswapBitcoinLifecycle:'));
    expect(await journals()).toHaveLength(1);
    for (const [request, origin] of [
      [params, undefined],
      [{ ...params, settlementTxId: 'A'.repeat(52) }, SITE],
    ] as const)
      await expect(saveVerifiedLeakSwap(request, SECRET, origin)).rejects.toThrow(
        /lifecycle approvals/,
      );
    expect(await journals()).toHaveLength(1);
    expect(await records()).toEqual([]);
  });

  test('the saved agreement verifies its exact programs and restores its deadline metadata', async () => {
    const swap = await moneroSwap({ as: 'ali' });
    await verifyAgreementApplication(swap.digest, swap.appId, SECRET);
    await saveSwap(swap);
    const [record] = await records();
    expect(record.createdRound).toBe(swap.offer.createdRound);
    const [restored] = (await listVerifiedLeakSwaps(SECRET)).swaps;
    expect(restored.agreement.offer.payload.deadlineUnit).toBe('round');
    expect([restored.t0, restored.t1]).toEqual([swap.t0, swap.t1]);
  });

  test('modified programs are rejected before an application is reserved', async () => {
    const swap = await moneroSwap({ as: 'ali' });
    const approval = algosdk.base64ToBytes(app(swap).approval);
    approval[0] ^= 1;
    app(swap).approval = algosdk.bytesToBase64(approval);
    await expect(verifyAgreementApplication(swap.digest, swap.appId, SECRET)).rejects.toThrow(
      /supported LeakSwap protocol/,
    );
    await expect(saveSwap(swap)).rejects.toThrow(/supported LeakSwap protocol/);
    expect(await records()).toEqual([]);
    expect(await agreementUses()).toEqual([]);
  });

  test('a legacy timestamp agreement is rejected before an application is reserved', async () => {
    const swap = await moneroSwap({ as: 'ali' });
    await storeAsLegacyAgreement();
    await expect(verifyAgreementApplication(swap.digest, swap.appId, SECRET)).rejects.toThrow(
      /Legacy timestamp/,
    );
    expect(await agreementUses()).toEqual([]);
  });
});

describe('ALGO funding signatures', () => {
  test('binds the first funded application before returning and refuses to fund another', async () => {
    const swap = await moneroSwap({ stage: 'deployed' });
    const other = secondApplication(swap);
    const fund = (appId: bigint) =>
      sign(swap, funding(swap, appId), { agreementAppId: String(appId) });
    await fund(swap.appId);
    expect(await agreementUses()).toHaveLength(1);
    await fund(swap.appId);
    await expect(fund(other)).rejects.toThrow(/another application/);
  });

  test('a retry after a lost response is refused once the escrow shows the funding', async () => {
    const swap = await moneroSwap({ stage: 'deployed' });
    await sign(swap, funding(swap));
    swap.algod.account(swap.escrow).amount = BigInt(ALGO_AMOUNT);
    await expect(sign(swap, funding(swap))).rejects.toThrow(/already funded/);
  });

  test('rejects a missing or wrong sponsor amount but tolerates dust already in the escrow', async () => {
    const swap = await moneroSwap({ stage: 'deployed' });
    const [escrowPayment] = funding(swap);
    await expect(sign(swap, [escrowPayment])).rejects.toThrow(/atomic escrow and sponsor/);
    const reserve = agreementSponsorFunding(swap.agreement);
    for (const amount of [reserve - 5000n, reserve - 1n, reserve + 1n])
      await expect(sign(swap, funding(swap, swap.appId, amount))).rejects.toThrow(
        /sponsor funding/,
      );
    swap.algod.account(swap.escrow).amount = 1n;
    await sign(swap, funding(swap));
    swap.algod.account(swap.escrow).amount = BigInt(ALGO_AMOUNT);
    await expect(sign(swap, funding(swap))).rejects.toThrow(/already funded/);
  });

  test('does not treat unavailable escrow state as an empty account', async () => {
    const swap = await moneroSwap({ stage: 'deployed' });
    swap.algod.intercept = (path) =>
      path === `/v2/accounts/${swap.escrow}`
        ? new Response(JSON.stringify({ message: 'algod disconnected' }), { status: 500 })
        : undefined;
    await expect(sign(swap, funding(swap))).rejects.toThrow(/algod disconnected/);
  });

  test('enforces the node round boundary and fails closed on an invalid round', async () => {
    const swap = await moneroSwap({ stage: 'deployed' });
    const group = funding(swap);
    swap.algod.round = swap.t0 - 1200;
    await sign(swap, group);
    swap.algod.round++;
    await expect(sign(swap, group)).rejects.toThrow(/60 minutes.*deposit deadline/);
    swap.algod.round = 0;
    await expect(sign(swap, group)).rejects.toThrow(/node round/);
  });
});

describe('generic signing', () => {
  test('never deploys, with or without an agreement digest', async () => {
    const swap = await moneroSwap({ as: 'ali', stage: 'deployed' });
    const { unsigned } = await prepareSwapDeployment(
      { agreementDigest: swap.digest, maxFeeMicroAlgos: '8000' },
      SECRET,
      SITE,
    );
    const before = await stored();
    const deployment = [algosdk.decodeUnsignedTransaction(unsigned)];
    await expect(sign(swap, deployment, { agreementAppId: undefined })).rejects.toThrow(
      /application ID is required/,
    );
    await expect(
      sign(swap, deployment, { agreementDigest: undefined, agreementAppId: undefined }),
    ).rejects.toThrow(/only be signed for a saved swap agreement/);
    expect(await stored()).toEqual(before);
  });

  // The fee sponsor pays for a contract action that Ali signs.
  const sponsoredGroup = (swap: Swap, method: string) =>
    algosdk.assignGroupID([
      algosdk.makePaymentTxnWithSuggestedParamsFromObject({
        sender: swap.sponsor,
        receiver: swap.ali.algoAddress,
        amount: 0n,
        suggestedParams: suggested(swap),
      }),
      algosdk.makeApplicationNoOpTxnFromObject({
        sender: swap.ali.algoAddress,
        appIndex: swap.appId,
        appArgs: [algosdk.ABIMethod.fromSignature(method).getSelector()],
        suggestedParams: suggested(swap),
      }),
    ]);

  // The old path let a passing simulation authorize these; nothing is simulated any more.
  test.each([
    'setReady(pay)void',
    'leakyClaim(byte[],pay)void',
    'leakyRefund(byte[],pay)void',
    'punishRefund(pay)void',
  ])('cannot bypass wallet-owned %s', async (method) => {
    const swap = await moneroSwap({ as: 'ali' });
    await expect(sign(swap, sponsoredGroup(swap, method), { indexesToSign: [1] })).rejects.toThrow(
      /must use settleLeakSwap/,
    );
    expect(swap.algod.simulations).toBe(0);
  });

  test.each([false, true])('refuses an ASA punish refund; re-opt-in=%s', async (optIn) => {
    const swap = await moneroSwap({ asa: true, as: 'ali' });
    swap.algod.round = swap.t1;
    const params = { ...suggested(swap), fee: 0n };
    const group = algosdk.assignGroupID([
      algosdk.makePaymentTxnWithSuggestedParamsFromObject({
        sender: swap.sponsor,
        receiver: swap.ali.algoAddress,
        amount: 0n,
        closeRemainderTo: swap.ali.algoAddress,
        suggestedParams: params,
      }),
      ...(optIn
        ? [
            algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
              sender: swap.ali.algoAddress,
              receiver: swap.ali.algoAddress,
              amount: 0n,
              assetIndex: asaId,
              suggestedParams: params,
            }),
          ]
        : []),
      algosdk.makeApplicationDeleteTxnFromObject({
        sender: swap.ali.algoAddress,
        appIndex: swap.appId,
        appArgs: [algosdk.ABIMethod.fromSignature('punishRefund()void').getSelector()],
        foreignAssets: [asaId],
        suggestedParams: { ...params, fee: 12000n },
      }),
    ]);
    await expect(sign(swap, group, { indexesToSign: optIn ? [1, 2] : [1] })).rejects.toThrow(
      /must use settleLeakSwap/,
    );
    expect(swap.algod.simulations).toBe(0);
  });
});

describe('saved swap listings', () => {
  test.each([false, true])(
    'ASA=%s: a confirmed journalled settlement is restored and saved without consulting the deleted app',
    async (asa) => {
      const swap = await moneroSwap({ asa, as: 'ali' });
      await saveSwap(swap);
      const { txId } = await settleLeakSwap({ ...swap.params, action: 'refund' }, SECRET, SITE);
      expect(swap.algod.applications.has(swap.appId)).toBe(false);
      const confirmed = swap.algod.confirmed.get(txId)!;
      // The node no longer remembers the transaction: nothing is recorded yet.
      swap.algod.confirmed.delete(txId);
      vi.spyOn(console, 'error').mockImplementation(() => {});
      expect((await listVerifiedLeakSwaps(SECRET)).swaps[0].settlement).toBeUndefined();
      swap.algod.confirmed.set(txId, confirmed);
      const [listed] = (await listVerifiedLeakSwaps(SECRET)).swaps;
      expect(listed.settlement).toMatchObject({ kind: 'refund', txId });
      expect((await records())[0].settlement!.confirmedRound).toBe(String(confirmed.round));
      await saveVerifiedLeakSwap({ ...swap.params, settlementTxId: txId }, SECRET);
      expect((await records())[0].settlement!.txId).toBe(txId);
    },
  );

  test('completed swaps still list without application queries or reservation checks', async () => {
    const swap = await moneroSwap({ as: 'ali' });
    await saveSwap(swap);
    const { context } = await computeCombinedAddress(swap);
    swap.algod.applications.clear();
    for (const key of await agreementUses())
      await browser.storage.local.set({ [key]: { version: 999 } });
    const [listed] = (await listVerifiedLeakSwaps(SECRET)).swaps;
    expect(listed.appId).toBe(swap.params.appId);
    expect(listed.moneroRecovered).toBe(false);
    // After the settlement, Ali rebuilds the combined wallet from Xin's revealed share.
    const recovered = recoverCombinedWallet(
      swap.shares.ali,
      swap.shares.xin.privateSpendKey,
      context,
      swap.xin.monero.networkType,
    );
    await saveMoneroWallet(recovered, SECRET, 0, false, context.network);
    expect((await listVerifiedLeakSwaps(SECRET)).swaps[0].moneroRecovered).toBe(true);
  });

  test('website listings isolate origins, origin-less records belong to production, and internal access lists all', async () => {
    const swap = await moneroSwap({ as: 'ali' });
    await saveSwap(swap, swap.params.appId, 'https://beta.leakswap.com');
    const [saved] = await records();
    for (const [appId, origin] of [
      ['124', 'https://app.leakswap.com'],
      ['125', undefined],
      ['126', 'http://localhost:5173'],
    ] as const) {
      const { origin: _, ...rest } = saved;
      await saveSwapRecord(
        browser.storage.local,
        { ...rest, appId, ...(origin ? { origin } : {}) },
        SECRET,
      );
    }
    const ids = async (origin?: string) =>
      (await listVerifiedLeakSwaps(SECRET, origin)).swaps.map((swap) => swap.appId).sort();
    expect(await ids('https://beta.leakswap.com')).toEqual([swap.params.appId]);
    expect(await ids('https://app.leakswap.com')).toEqual(['124', '125']);
    expect(await ids('http://localhost:5173')).toEqual(['126']);
    expect(await ids()).toEqual(['124', '125', '126', swap.params.appId].sort());
    await expect(ids('https://evil.example')).rejects.toThrow(/origin/);
  });

  test('a share-bound swap is saved and listed while the normal wallet stays active', async () => {
    const swap = await moneroSwap();
    await saveSwap(swap);
    expect((await records())[0].context.walletId).toBeLessThan(0);
    const listed = (await listVerifiedLeakSwaps(SECRET)).swaps;
    expect(listed.map(({ appId }) => appId)).toEqual([swap.params.appId]);
  });

  test('a swap started without a Monero wallet resumes once its recovered wallet is saved and selected', async () => {
    const swap = await moneroSwap();
    await setWalletMeta({ ...(await getWalletMeta())!, activeMoneroKeyId: null });
    await saveSwap(swap);
    const [before] = (await listVerifiedLeakSwaps(SECRET)).swaps;
    expect(before.moneroRecovered).toBe(false);
    const { context, combinedAddress } = await computeCombinedAddress(swap);
    const recovered = recoverCombinedWallet(
      swap.shares.xin,
      swap.shares.ali.privateSpendKey,
      context,
      swap.xin.monero.networkType,
    );
    const walletId = await saveMoneroWallet(recovered, SECRET, 0, false, context.network);
    for (const activeMoneroKeyId of [null, walletId]) {
      await setWalletMeta({ ...(await getWalletMeta())!, activeMoneroKeyId });
      const [resumed] = (await listVerifiedLeakSwaps(SECRET)).swaps;
      expect(resumed.appId).toBe(swap.params.appId);
      expect(resumed.moneroRecovered).toBe(true);
      expect(resumed.combined.combinedAddress).toBe(combinedAddress);
    }
  });
});
