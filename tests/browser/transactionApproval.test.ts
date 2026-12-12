import { describe, expect, test, vi } from 'vitest';
import algosdk from 'algosdk';
import { ed25519 } from '@noble/curves/ed25519.js';
import { fromSeed } from '@algorandfoundation/xhd-wallet-api';
import { browser } from 'wxt/browser';
import {
  authenticateWallet,
  createWalletLock,
  getWalletLockState,
} from '../../lib/wallet/walletLock';
import { getSeedRecord, getWalletMeta, setWalletMeta } from '../../lib/wallet/db';
import { decryptSeed } from '../../lib/wallet/seedVault';
import { signRawTransactions } from '../../lib/algorand/wallet/algoWallet';
import {
  discardPreparedTransactions,
  isSubmittedDepositResult,
  prepareTransaction,
  submitPreparedTransaction,
  type PrepareTransactionRequest,
  type TransactionResponse,
} from '../../lib/wallet/transactionService';
import { readTransactionStatus } from '../../lib/wallet/transactionStatus';
import {
  MONERO_ACTIVITY_PREFIX,
  activityScope,
  loadMoneroActivity,
} from '../../lib/wallet/moneroActivity';
import { resolveLeakSwapDeposit } from '../../lib/wallet/leakSwapDeposit';
import { unlockMoneroWallet } from '../../lib/wallet/moneroVault';
import { getNetworkSettings } from '../../lib/network/networkStore';
import { MONERO_DAEMON_ORIGIN, mineMonero, moneroNode } from './support/moneroNode';
import { moneroSwap } from './support/moneroSwap';
import { extensionFaults } from './support/extension';
import { SECRET } from './support/zebgen';

// Secret material is zeroed after use: count the seeds and roots Zebgen derives.
vi.mock('@algorandfoundation/xhd-wallet-api', async (original) => {
  const actual = await original<typeof import('@algorandfoundation/xhd-wallet-api')>();
  return { ...actual, fromSeed: vi.fn(actual.fromSeed) };
});
vi.mock('../../lib/wallet/seedVault', async (original) => {
  const actual = await original<typeof import('../../lib/wallet/seedVault')>();
  return { ...actual, decryptSeed: vi.fn(actual.decryptSeed) };
});
vi.mock('../../lib/wallet/db', async (original) => {
  const actual = await original<typeof import('../../lib/wallet/db')>();
  return { ...actual, getSeedRecord: vi.fn(actual.getSeedRecord) };
});

vi.setConfig({ testTimeout: 300_000 });

type Swap = Awaited<ReturnType<typeof moneroSwap>>;
const BALANCE = (10n ** 15n).toString();
type Failure = Extract<TransactionResponse, { ok: false }>;
const code = (response: TransactionResponse) => (response as Failure).code;
const results = async (fn: unknown) =>
  Promise.all(vi.mocked(fn as () => unknown).mock.results.map(({ value }) => value));

async function moneroPayment(swap: Swap, change: object = {}) {
  const { monero } = await getNetworkSettings();
  moneroNode.walletBalanceAtomic = BALANCE;
  const party = swap.active === 'ali' ? swap.ali : swap.xin;
  return {
    chain: 'monero',
    primaryAddress: party.funding.address,
    recipient: party.funding.address,
    amountAtomic: '10',
    walletId: party.fundingWalletId,
    restoreHeight: 0,
    config: monero,
    sweep: false,
    lockSecret: SECRET,
    ...change,
  } as PrepareTransactionRequest;
}

test('shared wallet authentication configures and verifies the lock without touching chain accounts', async () => {
  // A Monero selection made before the lock exists is kept.
  await setWalletMeta({ activeSeedId: null, algoAddress: null, activeMoneroKeyId: 7 });
  expect((await getWalletLockState()).isConfigured).toBe(false);
  await expect(authenticateWallet('valid-password')).rejects.toThrow(/Set a wallet/);
  await expect(createWalletLock('short')).rejects.toThrow(/8 characters/);
  await createWalletLock('valid-password');
  const configured = await getWalletMeta();
  expect(configured).toMatchObject({ activeSeedId: null, activeMoneroKeyId: 7 });
  expect((await getWalletLockState()).isConfigured).toBe(true);
  await authenticateWallet('valid-password');
  await expect(authenticateWallet('wrong-password')).rejects.toThrow(/Invalid wallet/);
  await expect(authenticateWallet(' ')).rejects.toThrow(/required/);
  await expect(createWalletLock('different-password')).rejects.toThrow(/already configured/);
  expect(await getWalletMeta()).toEqual(configured);
});

test('Algorand signing returns ordered valid signatures and zeroes the seed and root key', async () => {
  const swap = await moneroSwap({ as: 'ali' });
  const sender = swap.ali.algoAddress;
  const receiver = swap.xin.algoAddress;
  const suggestedParams = {
    fee: 1000n,
    flatFee: true,
    firstValid: 1n,
    lastValid: 100n,
    minFee: 1000n,
    genesisID: 'testnet-v1.0',
    genesisHash: new Uint8Array(32).fill(1),
  };
  const transactions = [
    algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender,
      receiver,
      amount: 123n,
      suggestedParams,
    }),
    algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
      sender,
      receiver,
      amount: 456n,
      assetIndex: 10458941n,
      suggestedParams,
    }),
  ];
  const unsigned = transactions.map((txn) => algosdk.encodeUnsignedTransaction(txn));
  await expect(signRawTransactions('wrong-password', 0, unsigned)).rejects.toThrow(
    /Invalid wallet/,
  );
  await expect(signRawTransactions(SECRET, -1, unsigned)).rejects.toThrow(/non-negative/);
  expect(vi.mocked(getSeedRecord)).not.toHaveBeenCalled();
  const signed = await signRawTransactions(SECRET, 0, unsigned);
  expect(signed).toHaveLength(2);
  for (const [index, bytes] of signed.entries()) {
    const { txn, sig } = algosdk.decodeSignedTransaction(bytes);
    expect(txn.txID()).toBe(transactions[index].txID());
    expect(txn.sender.toString()).toBe(sender);
    expect(ed25519.verify(sig!, txn.bytesToSign(), txn.sender.publicKey)).toBe(true);
  }
  expect(vi.mocked(fromSeed)).toHaveBeenCalledTimes(1);
  await expect(signRawTransactions(SECRET, 0, [unsigned[0], new Uint8Array()])).rejects.toThrow();
  expect(vi.mocked(fromSeed)).toHaveBeenCalledTimes(2);
  const secrets = [...(await results(fromSeed)), ...(await results(decryptSeed))] as Uint8Array[];
  expect(secrets).toHaveLength(4);
  for (const bytes of secrets) expect(bytes.every((byte) => byte === 0)).toBe(true);
});

describe('prepared payments', () => {
  test('both broadcast paths require a freshly supplied correct password and enforce owner and expiry', async () => {
    const swap = await moneroSwap({ as: 'ali' });
    const { algorand } = await getNetworkSettings();
    const requests = [
      {
        chain: 'algorand',
        primaryAddress: swap.ali.algoAddress,
        recipient: swap.xin.algoAddress,
        amountAtomic: '10',
        lockSecret: SECRET,
        addressIndex: 0,
        endpoint: algorand.algod,
        network: algorand.network,
      } as PrepareTransactionRequest,
      await moneroPayment(swap),
    ];
    const broadcasts = () => swap.algod.submissions.length + moneroNode.relays.length;
    for (const request of requests) {
      const prepared = await prepareTransaction('owner', request);
      if (!prepared.ok) throw new Error(prepared.error);
      const before = broadcasts();
      for (const password of [undefined, '', 'wrong-password']) {
        const response = await submitPreparedTransaction(
          'owner',
          prepared.review.id,
          password as string,
        );
        expect(response.ok, String(password)).toBe(false);
        if (password !== undefined)
          expect((response as Failure).error).toMatch(/Invalid wallet|required/);
        expect(broadcasts()).toBe(before);
      }
      expect((await submitPreparedTransaction('other-owner', prepared.review.id, SECRET)).ok).toBe(
        false,
      );
      expect((await submitPreparedTransaction('owner', prepared.review.id, SECRET)).ok).toBe(true);
      expect(broadcasts()).toBe(before + 1);
      expect((await submitPreparedTransaction('owner', prepared.review.id, SECRET)).ok).toBe(false);
    }
  });

  test('a generic Monero payment cannot unlock or spend a LeakSwap share', async () => {
    const swap = await moneroSwap({ as: 'ali' });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await prepareTransaction('owner', await moneroPayment(swap, { walletId: -41 }));
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringMatching(/key shares cannot be used as payment wallets/),
    });
    expect(vi.mocked(unlockMoneroWallet)).not.toHaveBeenCalled();
  });

  test.each(['success', 'storage-before', 'response-loss', 'hash-mismatch', 'storage-after'])(
    'Monero journals before relay, survives navigation and consumes uncertain attempts: %s',
    async (scenario) => {
      const swap = await moneroSwap({ as: 'ali' });
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const request = await moneroPayment(swap);
      const { monero } = await getNetworkSettings();
      const scope = activityScope(swap.ali.funding.address, monero);
      const activity = () => loadMoneroActivity(browser.storage.local, scope, SECRET);
      const prepared = await prepareTransaction('owner', request);
      if (!prepared.ok) throw new Error(prepared.error);
      expect(await activity()).toEqual([]);
      expect(moneroNode.relays).toEqual([]);
      const states: string[] = [];
      moneroNode.onRelay = () => {
        // The approval window navigates away mid-relay; the relay still completes.
        discardPreparedTransactions('owner');
        if (scenario === 'storage-after') extensionFaults.failWrites = MONERO_ACTIVITY_PREFIX;
      };
      if (scenario === 'storage-before') extensionFaults.failWrites = MONERO_ACTIVITY_PREFIX;
      if (scenario === 'response-loss') moneroNode.relayFault = 'lost';
      if (scenario === 'hash-mismatch') moneroNode.relayFault = 'mismatch';
      const result = await submitPreparedTransaction('owner', prepared.review.id, SECRET);
      extensionFaults.failWrites = false;
      states.push(...(await activity()).map(({ state }) => state));
      if (scenario === 'storage-before') {
        expect(moneroNode.relays).toEqual([]);
        expect(result.ok).toBe(false);
        expect('uncertain' in result && result.uncertain).toBeFalsy();
        return;
      }
      expect(moneroNode.relays).toHaveLength(1);
      expect(result.ok).toBe(scenario === 'success');
      const [saved] = await activity();
      expect(saved.hash).toBe(prepared.review.hash);
      expect(JSON.stringify(await browser.storage.local.get(null))).not.toContain(
        moneroNode.relays[0],
      );
      if (scenario === 'success') expect(states).toEqual(['submitted']);
      else {
        expect(result).toMatchObject({ uncertain: true, review: { hash: prepared.review.hash } });
        // A write failure after the relay leaves the journal at its pre-relay state.
        expect(states).toEqual([scenario === 'storage-after' ? 'relaying' : 'unknown']);
        const logged = errors.mock.calls.find(
          ([label]) => label === 'Transaction broadcast failed',
        );
        expect(typeof (logged![1] as Error).stack).toBe('string');
      }
      expect((await submitPreparedTransaction('owner', prepared.review.id, SECRET)).ok).toBe(false);
      expect(moneroNode.relays).toHaveLength(1);
    },
  );
});

describe('transaction receipts', () => {
  test('ALGO receipts distinguish pool rejection, pending and confirmed rounds', async () => {
    const swap = await moneroSwap({ as: 'ali' });
    const { algorand } = await getNetworkSettings();
    swap.algod.confirmSubmissions = false;
    const prepared = await prepareTransaction('owner', {
      chain: 'algorand',
      primaryAddress: swap.ali.algoAddress,
      recipient: swap.xin.algoAddress,
      amountAtomic: '10',
      lockSecret: SECRET,
      addressIndex: 0,
      endpoint: algorand.algod,
      network: algorand.network,
    });
    if (!prepared.ok) throw new Error(prepared.error);
    await submitPreparedTransaction('owner', prepared.review.id, SECRET);
    const request = {
      chain: 'algorand' as const,
      hash: prepared.review.hash,
      endpoint: algorand.algod,
    };
    expect((await readTransactionStatus(request)).state).toBe('pending');
    swap.algod.pool.get(prepared.review.hash)!.poolError = 'rejected by node';
    expect(await readTransactionStatus(request)).toEqual({
      state: 'rejected',
      detail: 'rejected by node',
    });
    swap.algod.pool.get(prepared.review.hash)!.poolError = undefined;
    swap.algod.confirmPool();
    expect(await readTransactionStatus(request)).toEqual({
      state: 'confirmed',
      block: String(swap.algod.round),
    });
  });

  test('XMR receipts require actual block inclusion and surface daemon errors', async () => {
    const swap = await moneroSwap({ as: 'ali' });
    const prepared = await prepareTransaction('owner', await moneroPayment(swap));
    if (!prepared.ok) throw new Error(prepared.error);
    await submitPreparedTransaction('owner', prepared.review.id, SECRET);
    const { monero } = await getNetworkSettings();
    expect(new URL(monero.daemon.uri).origin).toBe(MONERO_DAEMON_ORIGIN);
    const request = { chain: 'monero' as const, hash: prepared.review.hash, config: monero };
    expect((await readTransactionStatus(request)).state).toBe('pool');
    mineMonero();
    mineMonero();
    expect(await readTransactionStatus(request)).toEqual({
      state: 'confirmed',
      block: String(moneroNode.height - 1),
      confirmations: 2,
    });
    expect((await readTransactionStatus({ ...request, hash: 'c'.repeat(64) })).state).toBe(
      'unknown',
    );
    moneroNode.statusHttpStatus = 503;
    await expect(readTransactionStatus(request)).rejects.toThrow(/HTTP 503/);
  });

  test('authenticated XMR receipts use the shared Digest transport, never Basic fetch', async () => {
    const swap = await moneroSwap({ as: 'ali' });
    const prepared = await prepareTransaction('owner', await moneroPayment(swap));
    if (!prepared.ok) throw new Error(prepared.error);
    await submitPreparedTransaction('owner', prepared.review.id, SECRET);
    const { monero } = await getNetworkSettings();
    const daemon = { ...monero.daemon, username: 'user', password: 'secret' };
    moneroNode.statusHttpStatus = 500;
    const status = await readTransactionStatus({
      chain: 'monero',
      hash: prepared.review.hash,
      config: { ...monero, daemon },
    });
    expect(status.state).toBe('pool');
    expect(moneroNode.statusLookups).toEqual([
      [daemon.uri, 'user', 'secret', prepared.review.hash],
    ]);
  });
});

test.each(['submitted', 'unknown', 'storage-after'])(
  'a deposit reserves once across concurrent approvals and reopened approvals, relay outcome %s',
  async (scenario) => {
    const swap = await moneroSwap();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    moneroNode.walletBalanceAtomic = BALANCE;
    const target = await resolveLeakSwapDeposit(swap.params, SECRET);
    const request = await moneroPayment(swap, {
      primaryAddress: target.sender,
      recipient: target.recipient,
      amountAtomic: target.amountAtomic,
      walletId: target.walletId,
      restoreHeight: target.restoreHeight,
      config: target.config,
      deposit: target,
    });
    const reserved = async () =>
      Object.keys(await browser.storage.local.get(null)).filter((key) =>
        key.startsWith('leakSwapDepositAttempt:'),
      );
    const prepare = (owner: string, change: object = {}) =>
      prepareTransaction(owner, { ...request, ...change } as PrepareTransactionRequest);
    const submit = (
      owner: string,
      response: Awaited<ReturnType<typeof prepare>>,
      password = SECRET,
    ) =>
      submitPreparedTransaction(
        owner,
        (response as { review: { id: string } }).review.id,
        password,
      );

    expect((await prepare('tampered', { recipient: swap.xin.funding.address })).ok).toBe(false);
    moneroNode.receivedAtomic = '1';
    expect(await prepare('funded')).toMatchObject({
      ok: false,
      error: expect.stringMatching(/already received funds/),
    });
    moneroNode.receivedAtomic = '0';
    expect((await prepare('cancelled')).ok).toBe(true);
    discardPreparedTransactions('cancelled');
    const expired = await prepare('expired');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime((expired as { review: { expiresAt: number } }).review.expiresAt);
    expect(code(await submit('expired', expired))).toBe('review-expired');
    vi.useRealTimers();
    expect(await reserved()).toEqual([]);

    // Two approval windows review the same deposit.
    const first = await prepare('first');
    const second = await prepare('second');
    expect((await submit('first', first, 'wrong-password')).ok).toBe(false);
    swap.algod.applications.get(swap.appId)!.globals.aliReady = 1n;
    expect((await submit('first', first)).ok).toBe(false);
    swap.algod.applications.get(swap.appId)!.globals.aliReady = 0n;
    moneroNode.receivedAtomic = '1';
    expect((await submit('first', first)).ok).toBe(false);
    moneroNode.receivedAtomic = '0';
    expect(await reserved()).toEqual([]);
    expect(moneroNode.relays).toEqual([]);

    if (scenario === 'unknown') moneroNode.relayFault = 'lost';
    if (scenario === 'storage-after')
      moneroNode.onRelay = () => (extensionFaults.failWrites = 'leakSwapDepositAttempt:');
    const outcomes = await Promise.all([submit('first', first), submit('second', second)]);
    extensionFaults.failWrites = false;
    expect(moneroNode.relays).toHaveLength(1);
    expect(outcomes.filter((outcome) => code(outcome) === 'deposit-exists')).toHaveLength(1);
    const hash = moneroNode.built.get(moneroNode.relays[0])!;
    if (scenario === 'submitted') {
      expect(outcomes.filter(({ ok }) => ok)).toHaveLength(1);
      const result = { transactionHash: hash, amountAtomic: target.amountAtomic, feeAtomic: '1' };
      expect(isSubmittedDepositResult(target.binding, result)).toBe(true);
      expect(isSubmittedDepositResult({ ...target.binding, appId: '43' }, result)).toBe(false);
    } else
      expect(outcomes.some((outcome) => 'uncertain' in outcome && outcome.uncertain)).toBe(true);

    // This Zebgen's own deposit is now on chain: reopening reports it, not a foreign deposit.
    moneroNode.receivedAtomic = target.amountAtomic;
    const reopened = await prepare('reopened');
    expect(reopened).toMatchObject({
      code: 'deposit-exists',
      attempt: { hash, state: scenario === 'storage-after' ? 'relaying' : scenario },
    });
    expect(moneroNode.relays).toHaveLength(1);
  },
);
