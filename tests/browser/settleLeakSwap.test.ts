import { afterEach, describe, expect, test, vi } from 'vitest';
import algosdk from 'algosdk';
import { bytesToHex } from '@noble/hashes/utils.js';
import { browser } from 'wxt/browser';
import { settleLeakSwap } from '../../lib/wallet/settleLeakSwap';
import { validateProviderRequest } from '../../lib/provider/fundingValidation';
import { signRawTransactions } from '../../lib/algorand/wallet/algoWallet';
import { leakySign } from '../../lib/wallet/leakySign';
import { unlockMoneroWallet } from '../../lib/wallet/moneroVault';
import { generateMoneroKeyMaterial } from '../../lib/monero/wallet/keyMaterial';
import { openRecord, sealRecord } from '../../lib/wallet/seedVault';
import { SWAP_TREASURY } from '../../lib/swap/contractActions';
import { swapContract } from '../../lib/swap/contracts';
import { ASA, XMR_AMOUNT, moneroSwap } from './support/moneroSwap';
import { moneroNode } from './support/moneroNode';
import { extensionFaults } from './support/extension';
import { SECRET, SITE } from './support/zebgen';

// Tables below replay many agreements, each with production-cost key derivation.
vi.setConfig({ testTimeout: 300_000 });
afterEach(() => vi.useRealTimers());

type Swap = Awaited<ReturnType<typeof moneroSwap>>;
type Action = 'ready' | 'claim' | 'refund' | 'punish';

const calls = (fn: unknown) => vi.mocked(fn as () => void).mock.calls.length;
const reveals = () => calls(leakySign);
const algoSignatures = () => calls(signRawTransactions);
const shareUnlocks = () => calls(unlockMoneroWallet);
const asaId = BigInt(ASA.id);
const selector = (signature: string) =>
  bytesToHex(algosdk.ABIMethod.fromSignature(signature).getSelector());
const app = (swap: Swap) => swap.algod.applications.get(swap.appId)!;
const party = (action: Action) => (action === 'claim' ? 'xin' : 'ali');
const recipient = (swap: Swap, action: Action) => swap[party(action)].algoAddress;

// The settling party's Zebgen, at a chain state where `action` is available.
async function settlement(action: Action, { asa = false } = {}) {
  const swap = await moneroSwap({ asa, as: party(action) });
  if (action === 'claim') app(swap).globals.aliReady = 1n;
  if (action === 'punish') swap.algod.round = swap.t1;
  if (action === 'ready') moneroNode.receivedAtomic = XMR_AMOUNT;
  return swap;
}
const settle = (swap: Swap, action: Action, control?: { signal: AbortSignal }) =>
  settleLeakSwap({ ...swap.params, action }, SECRET, SITE, control);
// The ASA recipient's opt-in and spendable balance as the node reports them.
function setRecipient(swap: Swap, action: Action, optedIn: boolean, amount?: bigint) {
  const account = swap.algod.account(recipient(swap, action));
  account.assets = optedIn ? [{ id: asaId, amount: 0n }] : [];
  account.minBalance = optedIn ? 200_000n : 100_000n;
  if (amount !== undefined) account.amount = amount;
}
function expectNothingRevealedOrSent(swap: Swap) {
  expect(reveals()).toBe(0);
  expect(algoSignatures()).toBe(0);
  expect(swap.algod.submissions).toEqual([]);
}
// A settlement the wallet built, simulated, signed and broadcast exactly once.
function expectSettled(swap: Swap, result: { txId: string; confirmedRound: string }) {
  expect(swap.algod.submissions).toHaveLength(1);
  const group = swap.algod.submissions[0];
  expect(result).toEqual({
    txId: group.at(-1)!.txn.txID(),
    confirmedRound: String(swap.algod.round),
  });
  expect(swap.algod.simulated.map(({ txn }) => txn.txID())).toEqual(
    group.map(({ txn }) => txn.txID()),
  );
  return group;
}
// The saved swap share no longer holds the key the agreement was made with.
async function replaceSavedShare() {
  const entries = await browser.storage.local.get(null);
  const [key] = Object.keys(entries).filter((key) => key.startsWith('leakswapShare:'));
  const saved = await openRecord<object>(entries[key], SECRET, 'share');
  const other = generateMoneroKeyMaterial(0).privateSpendKey;
  await browser.storage.local.set({
    [key]: await sealRecord({ ...saved, privateSpendKey: other }, SECRET),
  });
}
function signaturesAtSimulation(swap: Swap) {
  const seen: number[] = [];
  swap.algod.afterSimulation = () => seen.push(algoSignatures());
  return seen;
}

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
  ])
    expect(() => validateProviderRequest('settleLeakSwap', invalid as never)).toThrow();
});

describe('native leaky settlement', () => {
  test.each(['claim', 'refund'] as const)(
    'the wallet owns %s construction, signing and broadcast and returns only a receipt',
    async (action) => {
      const swap = await settlement(action);
      const signedAtSimulation = signaturesAtSimulation(swap);
      const result = await settle(swap, action);
      const [sponsor, call] = expectSettled(swap, result);
      expect(signedAtSimulation).toEqual([0]);
      expect(reveals()).toBe(1);
      expect(sponsor.lsig).toBeDefined();
      expect(call.txn.applicationCall!.onComplete).toBe(
        algosdk.OnApplicationComplete.DeleteApplicationOC,
      );
      expect(call.txn.fee).toBe(action === 'claim' ? 8000n : 7000n);
      expect(swap.algod.applications.has(swap.appId)).toBe(false);
    },
  );

  const preflight: Record<string, (swap: Swap) => unknown> = {
    'wrong party': (swap) => swap.become('ali'),
    'wrong application': (swap) =>
      (app(swap).approval = swapContract('asa-ed25519').approvalProgram),
    'wrong key': () => replaceSavedShare(),
    'wrong network': (swap) => (swap.algod.genesisHash = btoa('x'.repeat(32))),
    'escrow shortfall': (swap) => swap.algod.account(swap.escrow).amount--,
    'sponsor shortfall': (swap) => (swap.algod.account(swap.sponsor).amount = 106_999n),
    'not ready': (swap) => (app(swap).globals.aliReady = 0n),
    'final deadline': (swap) => (swap.algod.round = swap.t1),
  };
  test.each(Object.keys(preflight))(
    'local preflight rejects %s before generating a revealing signature',
    async (name) => {
      const swap = await settlement('claim');
      await preflight[name](swap);
      await expect(settle(swap, 'claim')).rejects.toThrow();
      expect(reveals()).toBe(0);
      expect(swap.algod.simulations).toBe(0);
      expect(swap.algod.submissions).toEqual([]);
    },
  );

  test('the claim fee is eight times the node minimum fee and the sponsor pays nothing itself', async () => {
    const swap = await settlement('claim');
    swap.algod.minFee = 2000;
    const [sponsor, call] = expectSettled(swap, await settle(swap, 'claim'));
    expect(call.txn.fee).toBe(16000n);
    expect(sponsor.txn.fee).toBe(0n);
  });

  test.each([
    ['a dynamic fee raises the required reserve', 2000, 108_000n, /underfunded by 8000 microALGO/],
    [
      'a legacy sponsor balance needs an explicit 1000 microALGO top-up',
      1000,
      107_000n,
      /underfunded by 1000 microALGO.*Top up sponsor.*No swap key was disclosed/,
    ],
  ])('%s before key disclosure', async (_name, minFee, sponsor, error) => {
    const swap = await settlement('claim');
    swap.algod.minFee = minFee;
    swap.algod.account(swap.sponsor).amount = sponsor;
    await expect(settle(swap, 'claim')).rejects.toThrow(error);
    expect(reveals()).toBe(0);
    expect(swap.algod.simulations).toBe(0);
  });

  test('claim accepts an exactly funded 108000 microALGO sponsor', async () => {
    const swap = await settlement('claim');
    swap.algod.account(swap.sponsor).amount = 108_000n;
    expectSettled(swap, await settle(swap, 'claim'));
  });

  test.each([null, 0, -1])(
    'an invalid node minimum fee %s fails before disclosure',
    async (fee) => {
      const swap = await settlement('claim');
      swap.algod.minFee = fee;
      // algosdk itself refuses a negative fee; either way nothing is disclosed.
      await expect(settle(swap, 'claim')).rejects.toThrow(
        /minimum transaction fee is unavailable|not a uint64/,
      );
      expect(reveals()).toBe(0);
    },
  );

  test('a dynamic claim fee cannot bypass the signing fee safety ceiling', async () => {
    const swap = await settlement('claim');
    swap.algod.minFee = 3000;
    await expect(settle(swap, 'claim')).rejects.toThrow(/unusually high fee/);
    expect(reveals()).toBe(0);
  });

  test('unsolicited escrow dust does not prevent settlement', async () => {
    const swap = await settlement('claim');
    swap.algod.account(swap.escrow).amount++;
    expectSettled(swap, await settle(swap, 'claim'));
  });

  test.each([
    ['simulationFailure', /Node: rejected.*Failure path \(zero-based\): 1/],
    ['simulationError', /Node: .*node request rejected/],
  ] as const)(
    '%s surfaces the node reason while blocking Algorand signing and broadcast',
    async (field, reason) => {
      const swap = await settlement('claim');
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      if (field === 'simulationFailure') {
        swap.algod.simulationFailure = 'rejected';
        swap.algod.simulationFailedAt = [1];
      } else swap.algod.simulationError = 'node request rejected';
      const error = await settle(swap, 'claim').catch((caught: Error) => caught);
      expect((error as Error).message).toMatch(/revealing signature/);
      expect((error as Error).message).toMatch(reason);
      expect(algoSignatures()).toBe(0);
      expect(swap.algod.submissions).toEqual([]);
      const logged = errors.mock.calls.filter(([label]) =>
        String(label).startsWith('Settlement simulation'),
      );
      expect(logged).toHaveLength(1);
      const [label, details, exception] = logged[0] as [string, Record<string, unknown>, Error?];
      const call = swap.algod.simulated[1].txn;
      expect(details).toMatchObject({
        txId: call.txID(),
        appId: swap.params.appId,
        action: 'claim',
      });
      if (field === 'simulationFailure') {
        expect(label).toBe('Settlement simulation rejected');
        expect(details).toMatchObject({ failureMessage: 'rejected' });
        expect(Array.from(details.failedAt as number[])).toEqual([1]);
        expect(exception).toBeUndefined();
      } else {
        expect(label).toBe('Settlement simulation request failed');
        expect(exception!.stack).toMatch(/node request rejected/);
      }
      const signature = bytesToHex(call.applicationCall!.appArgs[1]);
      expect(JSON.stringify(logged)).not.toContain(signature);
    },
  );

  test.each(['simulationFailure', 'simulationError'] as const)(
    '%s redacts encoded payloads and bounds the displayed node text',
    async (field) => {
      const swap = await settlement('claim');
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const hexPayload = 'ab'.repeat(64);
      const base64Payload = btoa(String.fromCharCode(...new Uint8Array(128).fill(1)));
      const message = `assert failed pc=975\n${hexPayload} ${base64Payload} ${'node detail '.repeat(200)}`;
      if (field === 'simulationFailure') swap.algod.simulationFailure = message;
      else swap.algod.simulationError = message;
      const { message: shown } = (await settle(swap, 'claim').catch((error) => error)) as Error;
      expect(shown).toMatch(/Node: .*assert failed pc=975/);
      expect(shown).toMatch(/\[redacted data\]/);
      expect(shown).not.toContain(hexPayload);
      expect(shown).not.toContain(base64Payload);
      expect(shown).not.toContain('\n');
      expect(shown.length).toBeLessThan(1600);
      expect(shown).toMatch(/Reference: [A-Z2-7]{52}/);
      expect(algoSignatures()).toBe(0);
      expect(swap.algod.submissions).toEqual([]);
    },
  );

  test('node transaction dumps are excluded from the displayed rejection', async () => {
    const swap = await settlement('claim');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    swap.algod.simulationFailure =
      'group fee 0.0A too small (needs 1mA more) []transactions.SignedTxnWithAD{private dump}';
    const { message } = (await settle(swap, 'claim').catch((error) => error)) as Error;
    expect(message).toMatch(/needs 1mA more/);
    expect(message).not.toMatch(/private dump|SignedTxnWithAD/);
  });

  test('a failure to journal the signed group blocks simulation and broadcasting', async () => {
    const swap = await settlement('claim');
    extensionFaults.failWrites = 'signedAlgoTransaction:';
    await expect(settle(swap, 'claim')).rejects.toThrow(/quota/);
    expect(swap.algod.simulations).toBe(0);
    expect(swap.algod.submissions).toEqual([]);
  });

  test('an uncertain relay returns a transaction reference, never signed bytes or a signature', async () => {
    const swap = await settlement('claim');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    swap.algod.loseNextResponse = true;
    const { message } = (await settle(swap, 'claim').catch((error) => error)) as Error;
    const txId = swap.algod.submissions[0].at(-1)!.txn.txID();
    expect(message).toMatch(/confirmation is uncertain\. Node: .*connection reset/);
    expect(message).toContain(txId);
    expect(message).not.toContain(
      bytesToHex(swap.algod.simulated[1].txn.applicationCall!.appArgs[1]),
    );
    const logged = errors.mock.calls.find(
      ([label]) => label === 'Settlement submission or confirmation failed',
    );
    expect((logged![2] as Error).stack).toMatch(/connection reset/);
  });

  test('closing the approval during simulation prevents signing and broadcast', async () => {
    const swap = await settlement('claim');
    const controller = new AbortController();
    swap.algod.afterSimulation = () => controller.abort();
    await expect(settle(swap, 'claim', controller)).rejects.toThrow(/Settlement cancelled/);
    expect(algoSignatures()).toBe(0);
    expect(swap.algod.submissions).toEqual([]);
  });

  test.each([
    ['readiness', (swap: Swap) => (app(swap).globals.aliReady = 1n)],
    ['expiry', (swap: Swap) => (swap.algod.round = swap.t0 + 1)],
  ])('refund preflight rejects %s before key disclosure', async (_name, change) => {
    const swap = await settlement('refund');
    change(swap);
    await expect(settle(swap, 'refund')).rejects.toThrow(
      /readiness or deadline|deadline passed during approval/,
    );
    expect(reveals()).toBe(0);
  });

  test('a refund deadline crossing during simulation prevents signing and broadcast', async () => {
    const swap = await settlement('refund');
    swap.algod.afterSimulation = () => (swap.algod.round = swap.t0 + 1);
    await expect(settle(swap, 'refund')).rejects.toThrow(/deadline passed during approval/);
    expect(algoSignatures()).toBe(0);
    expect(swap.algod.submissions).toEqual([]);
  });

  test('a wall clock jump during simulation cannot expire a round-based refund', async () => {
    const swap = await settlement('refund');
    vi.useFakeTimers({ toFake: ['Date'] });
    swap.algod.afterSimulation = () => vi.setSystemTime(9_999_999_999_999);
    expectSettled(swap, await settle(swap, 'refund'));
  });

  test('programs other than the supported LeakSwap release fail before leakySign', async () => {
    const swap = await settlement('claim');
    const approval = algosdk.base64ToBytes(app(swap).approval);
    approval[0] ^= 1;
    app(swap).approval = algosdk.bytesToBase64(approval);
    await expect(settle(swap, 'claim')).rejects.toThrow();
    expectNothingRevealedOrSent(swap);
  });

  test.each(['claim', 'refund'] as const)(
    'a legacy timestamp %s saved by an older Zebgen is refused before disclosure',
    async (action) => {
      const swap = await settlement(action);
      const entries = await browser.storage.local.get(null);
      for (const key of Object.keys(entries).filter((key) =>
        /^leakswapHandshake:.*:accepte?d?$/.test(key),
      )) {
        const saved = await openRecord<{ offer: { payload: Record<string, unknown> } }>(
          entries[key],
          SECRET,
          'agreement',
        );
        const { deadlineUnit: _unit, createdRound: _round, ...legacy } = saved.offer.payload;
        await browser.storage.local.set({
          [key]: await sealRecord({ ...saved, offer: { ...saved.offer, payload: legacy } }, SECRET),
        });
      }
      await expect(settle(swap, action)).rejects.toThrow(/Legacy timestamp/);
      expect(shareUnlocks()).toBe(0);
      expect(swap.algod.simulations).toBe(0);
      expectNothingRevealedOrSent(swap);
    },
  );
});

describe('ASA leaky settlement', () => {
  test.each([
    ['claim', false],
    ['claim', true],
    ['refund', false],
    ['refund', true],
  ] as const)(
    '%s with recipient opt-in=%s constructs the exact sponsored group',
    async (action, optedIn) => {
      const swap = await settlement(action, { asa: true });
      setRecipient(swap, action, optedIn);
      if (action === 'refund') swap.algod.holding(swap.escrow, asaId)!.amount = 0n;
      const signedAtSimulation = signaturesAtSimulation(swap);
      const group = expectSettled(swap, await settle(swap, action));
      expect(signedAtSimulation).toEqual([0]);
      const call = group.at(-1)!.txn;
      expect(group).toHaveLength(optedIn ? 2 : 3);
      expect(call.fee).toBe(12000n);
      expect(bytesToHex(call.applicationCall!.appArgs[0])).toBe(
        selector(action === 'claim' ? 'leakyClaim(byte[])void' : 'leakyRefund(byte[])void'),
      );
      expect(Array.from(call.applicationCall!.foreignAssets)).toEqual([asaId]);
      expect(group[0].txn.payment!.closeRemainderTo!.toString()).toBe(call.sender.toString());
      if (!optedIn) {
        const optIn = group[1].txn;
        expect(optIn.assetTransfer!.assetIndex).toBe(asaId);
        expect(optIn.assetTransfer!.amount).toBe(0n);
        expect(optIn.assetTransfer!.receiver.toString()).toBe(call.sender.toString());
        expect(optIn.fee).toBe(0n);
      }
    },
  );

  const committed = BigInt(ASA.amount);
  test.each(
    [0n, 1n, committed - 1n, committed, committed * 2n].flatMap((held) =>
      [false, true].map((optedIn) => [held, optedIn] as const),
    ),
  )(
    'refund accepts an escrow holding of %s without the committed quantity; opt-in=%s',
    async (held, optedIn) => {
      const swap = await settlement('refund', { asa: true });
      setRecipient(swap, 'refund', optedIn);
      swap.algod.holding(swap.escrow, asaId)!.amount = held;
      const group = expectSettled(swap, await settle(swap, 'refund'));
      expect(group).toHaveLength(optedIn ? 2 : 3);
    },
  );

  const refundRejections: Record<string, (swap: Swap) => void> = {
    'frozen escrow': (swap) => (swap.algod.holding(swap.escrow, asaId)!.frozen = true),
    'missing escrow holding': (swap) => (swap.algod.account(swap.escrow).assets = []),
    'frozen recipient': (swap) => (swap.algod.holding(swap.ali.algoAddress, asaId)!.frozen = true),
    'underfunded sponsor': (swap) => {
      setRecipient(swap, 'refund', false, 0n);
      swap.algod.account(swap.sponsor).amount = 211_999n;
    },
    'unsupported minimum fee': (swap) => (swap.algod.minFee = 2000),
  };
  test.each(Object.keys(refundRejections))(
    'refund rejects %s before disclosing or signing a key',
    async (name) => {
      const swap = await settlement('refund', { asa: true });
      refundRejections[name](swap);
      await expect(settle(swap, 'refund')).rejects.toThrow();
      expectNothingRevealedOrSent(swap);
    },
  );

  const claimRejections: Record<string, (swap: Swap) => void> = {
    'missing escrow holding': (swap) => (swap.algod.account(swap.escrow).assets = []),
    'wrong escrow asset': (swap) =>
      (swap.algod.account(swap.escrow).assets = [{ id: 31566704n, amount: committed }]),
    'short token balance': (swap) => swap.algod.holding(swap.escrow, asaId)!.amount--,
    'frozen escrow': (swap) => (swap.algod.holding(swap.escrow, asaId)!.frozen = true),
    'frozen recipient': (swap) => {
      setRecipient(swap, 'claim', true);
      swap.algod.holding(swap.xin.algoAddress, asaId)!.frozen = true;
    },
    'fresh recipient sponsor shortfall': (swap) =>
      (swap.algod.account(swap.sponsor).amount = 211_999n),
    'recipient RPC failure': (swap) =>
      (swap.algod.intercept = (path) =>
        path === `/v2/accounts/${swap.xin.algoAddress}`
          ? new Response(JSON.stringify({ message: 'recipient RPC failed' }), { status: 500 })
          : undefined),
    'unsafe dynamic fee': (swap) => (swap.algod.minFee = 2000),
  };
  test.each(Object.keys(claimRejections))(
    'claim rejects %s before revealing a key',
    async (name) => {
      const swap = await settlement('claim', { asa: true });
      claimRejections[name](swap);
      await expect(settle(swap, 'claim')).rejects.toThrow();
      expect(reveals()).toBe(0);
      expect(swap.algod.simulations).toBe(0);
    },
  );

  test.each(
    (['claim', 'refund'] as const).flatMap((action) =>
      [false, true].flatMap((optedIn) =>
        [0n, 100_000n, 200_000n].flatMap((balance) =>
          [1000, 1500].map((minFee) => [action, optedIn, balance, minFee] as const),
        ),
      ),
    ),
  )(
    '%s: opt-in=%s, recipient=%s, minimum fee=%s enforces the exact sponsor boundary',
    async (action, optedIn, balance, minFee) => {
      const swap = await settlement(action, { asa: true });
      setRecipient(swap, action, optedIn, balance);
      swap.algod.minFee = minFee;
      const required = 200_000n - balance + 12n * BigInt(minFee);
      swap.algod.account(swap.sponsor).amount = required - 1n;
      await expect(settle(swap, action)).rejects.toThrow(/underfunded by 1 microALGO/);
      expectNothingRevealedOrSent(swap);
      swap.algod.account(swap.sponsor).amount = required;
      const group = expectSettled(swap, await settle(swap, action));
      expect(group).toHaveLength(optedIn ? 2 : 3);
      expect(group.at(-1)!.txn.fee).toBe(12n * BigInt(minFee));
    },
  );

  test.each([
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
  ] as const)('%s with ready=%s %s is allowed: %s', async (action, ready, position, allowed) => {
    const swap = await settlement(action, { asa: true });
    app(swap).globals.aliReady = ready;
    swap.algod.round = {
      'before-t0': swap.t0 - 1,
      'at-t0': swap.t0,
      'after-t0': swap.t0 + 1,
      'before-t1': swap.t1 - 1,
      'at-t1': swap.t1,
    }[position];
    if (allowed) expectSettled(swap, await settle(swap, action));
    else {
      await expect(settle(swap, action)).rejects.toThrow(
        /readiness or deadline|Settlement deadline passed/,
      );
      expectNothingRevealedOrSent(swap);
    }
  });

  test('cancellation after simulation prevents signing every owned transaction', async () => {
    const swap = await settlement('claim', { asa: true });
    const controller = new AbortController();
    swap.algod.afterSimulation = () => controller.abort();
    await expect(settle(swap, 'claim', controller)).rejects.toThrow(/cancelled/);
    expect(swap.algod.simulated).toHaveLength(3);
    expect(algoSignatures()).toBe(0);
    expect(swap.algod.submissions).toEqual([]);
  });
});

describe('Ready', () => {
  test.each([false, true])(
    'ASA=%s verifies mature Monero funding and pays the exact sponsor reserve',
    async (asa) => {
      const swap = await settlement('ready', { asa });
      const [payment, call] = expectSettled(swap, await settle(swap, 'ready'));
      expect(reveals()).toBe(0);
      expect(moneroNode.scans).toHaveLength(1);
      expect(swap.algod.submissions[0]).toHaveLength(2);
      expect(payment.lsig).toBeDefined();
      expect(payment.txn.fee).toBe(0n);
      expect(payment.txn.payment!.amount).toBe(102000n);
      expect(payment.txn.payment!.closeRemainderTo).toBeUndefined();
      expect(payment.txn.payment!.receiver.toString()).toBe(call.txn.sender.toString());
      expect(call.txn.fee).toBe(2000n);
      expect(call.txn.applicationCall!.onComplete).toBe(algosdk.OnApplicationComplete.NoOpOC);
      expect(bytesToHex(call.txn.applicationCall!.appArgs[0])).toBe(selector('setReady(pay)void'));
      expect(call.txn.applicationCall!.appArgs).toHaveLength(1);
      expect(call.txn.applicationCall!.accounts).toEqual([]);
      expect(Array.from(call.txn.applicationCall!.foreignAssets)).toEqual(asa ? [asaId] : []);
      expect(app(swap).globals.aliReady).toBe(1n);
    },
  );

  const rejections: [string, (swap: Swap) => unknown, RegExp][] = [
    ['already ready', (swap) => (app(swap).globals.aliReady = 1n), /readiness or deadline/],
    ['after t0', (swap) => (swap.algod.round = swap.t0 + 1), /deadline passed/],
    [
      'partial Monero funding',
      () => (moneroNode.receivedAtomic = String(BigInt(XMR_AMOUNT) - 1n)),
      /below the authenticated amount/,
    ],
    ['escrow shortfall', (swap) => swap.algod.account(swap.escrow).amount--, /./],
    ['a share not matching the agreement', () => replaceSavedShare(), /does not match/],
    ['a non-Ali wallet', (swap) => swap.become('xin'), /agreed settlement party/],
    [
      'a sponsor below the reserve',
      (swap) => (swap.algod.account(swap.sponsor).amount = 201_999n),
      /underfunded by 1 microALGO/,
    ],
  ];
  test.each(rejections)('rejects %s before signing anything', async (_name, change, error) => {
    const swap = await settlement('ready');
    await change(swap);
    await expect(settle(swap, 'ready')).rejects.toThrow(error);
    expectNothingRevealedOrSent(swap);
    expect(swap.algod.simulations).toBe(0);
  });

  test('rechecks t0 after the Monero scan', async () => {
    const swap = await settlement('ready');
    moneroNode.onScan = () => (swap.algod.round = swap.t0 + 1);
    await expect(settle(swap, 'ready')).rejects.toThrow(/deadline passed during approval\.$/);
    expect(algoSignatures()).toBe(0);
  });
});

describe('punish refund', () => {
  test.each([
    [false, true],
    [true, true],
    [true, false],
  ])('ASA=%s, opt-in=%s never unlocks or discloses a swap key share', async (asa, optedIn) => {
    const swap = await settlement('punish', { asa });
    if (asa) setRecipient(swap, 'punish', optedIn);
    const group = expectSettled(swap, await settle(swap, 'punish'));
    expect(shareUnlocks()).toBe(0);
    expect(reveals()).toBe(0);
    const call = group.at(-1)!.txn;
    expect(group).toHaveLength(asa && !optedIn ? 3 : 2);
    expect(group[0].txn.payment!.amount).toBe(0n);
    expect(group[0].txn.payment!.closeRemainderTo!.toString()).toBe(call.sender.toString());
    expect(call.fee).toBe(asa ? 12000n : 5000n);
    expect(call.applicationCall!.onComplete).toBe(
      algosdk.OnApplicationComplete.DeleteApplicationOC,
    );
    expect(call.applicationCall!.appArgs.map((arg) => bytesToHex(arg))).toEqual([
      selector(asa ? 'punishRefund()void' : 'punishRefund(pay)void'),
    ]);
    expect(Array.from(call.applicationCall!.accounts, String)).toEqual(asa ? [SWAP_TREASURY] : []);
    expect(Array.from(call.applicationCall!.foreignAssets)).toEqual(asa ? [asaId] : []);
    if (asa && !optedIn) expect(group[1].txn.assetTransfer!.amount).toBe(0n);
  });

  test.each([
    ['before t1', -1, false],
    ['at t1', 0, true],
    ['after t1', 1, true],
  ])('%s is allowed: %s', async (_position, offset, allowed) => {
    const swap = await settlement('punish');
    swap.algod.round = swap.t1 + offset;
    if (allowed) expectSettled(swap, await settle(swap, 'punish'));
    else {
      await expect(settle(swap, 'punish')).rejects.toThrow(/before the final deadline/);
      expect(swap.algod.simulations).toBe(0);
      expectNothingRevealedOrSent(swap);
    }
  });

  test('failures never claim a key was disclosed', async () => {
    const swap = await settlement('punish');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    swap.algod.simulationFailure = 'rejected';
    const { message } = (await settle(swap, 'punish').catch((error) => error)) as Error;
    expect(message).not.toMatch(/revealing|disclosed to the node/);
    expect(shareUnlocks()).toBe(0);
    expect(algoSignatures()).toBe(0);
  });
});
