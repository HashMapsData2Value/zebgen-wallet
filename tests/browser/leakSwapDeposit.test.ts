import { describe, expect, test, vi } from 'vitest';
import { createElement } from 'react';
import { page, userEvent } from 'vitest/browser';
import {
  assertDepositAddressUnfunded,
  assertSameDepositTarget,
  resolveLeakSwapDeposit,
} from '../../lib/wallet/leakSwapDeposit';
import { getWalletMeta, setWalletMeta } from '../../lib/wallet/db';
import { saveMoneroWallet, unlockMoneroWallet } from '../../lib/wallet/moneroVault';
import { resolveSwapWalletId } from '../../lib/wallet/swapHandshakeVault';
import { openRecord, sealRecord } from '../../lib/wallet/seedVault';
import { importAlgoMnemonic } from '../../lib/algorand/wallet/algoWallet';
import { generateMoneroKeyMaterial } from '../../lib/monero/wallet/keyMaterial';
import {
  combinePrivateSpendKeys,
  computeCombinedAddressWithPrivateAndPublic,
} from '../../lib/wallet/moneroWallet';
import { signedMoneroRestoreHeight } from '../../lib/wallet/swapAgreementTransactions';
import { swapContract } from '../../lib/swap/contracts';
import { validateProviderRequest } from '../../lib/provider/fundingValidation';
import { browser } from 'wxt/browser';
import * as bip39 from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { moneroNode } from './support/moneroNode';
import { ASA, XMR_AMOUNT, moneroSwap } from './support/moneroSwap';
import { SECRET, SITE } from './support/zebgen';
import { render, unmount } from './support/render';
import { activeConnectionAccounts } from '../../lib/provider/connectionApproval';
import LeakSwapDeposit from '../../entrypoints/popup/LeakSwapDeposit';

type Swap = Awaited<ReturnType<typeof moneroSwap>>;
const app = (swap: Swap) => swap.algod.applications.get(swap.appId)!;
const xinShare = async (swap: Swap) =>
  (await unlockMoneroWallet(
    SECRET,
    swap.xin.monero.networkType,
    await resolveSwapWalletId(swap.params.agreementDigest, SECRET),
  ))!;

test('a deposit request carries only the agreement identity, never page-chosen payment fields', () => {
  const params = { agreementDigest: 'ab'.repeat(32), appId: '42' };
  validateProviderRequest('depositLeakSwapMonero', params);
  for (const invalid of [
    null,
    [],
    {},
    { ...params, recipient: 'attacker' },
    { ...params, amountAtomic: '1' },
    { ...params, moneroWalletId: -1 },
    { ...params, appId: '0' },
    { ...params, appId: '01' },
    { ...params, appId: '18446744073709551616' },
    { ...params, agreementDigest: 'bad' },
  ])
    expect(() => validateProviderRequest('depositLeakSwapMonero', invalid as never)).toThrow();
});

describe('LeakSwap deposit target', () => {
  test('pays the combined swap address from the normal active wallet, never from Xin’s share', async () => {
    const swap = await moneroSwap();
    const share = await xinShare(swap);
    const target = await resolveLeakSwapDeposit(swap.params, SECRET);
    const combined = computeCombinedAddressWithPrivateAndPublic(
      share.privateSpendKey,
      share.privateViewKey,
      swap.offer.aliPrivateViewKey,
      swap.offer.aliPublicSpendKey,
      swap.xin.monero.networkType,
    );
    expect(target.recipient).toBe(combined.combinedAddress);
    expect(target.recipient).not.toBe(share.address);
    expect(target.amountAtomic).toBe(XMR_AMOUNT);
    expect(target.walletId).toBe(swap.xin.fundingWalletId);
    expect(target.sender).toBe(swap.xin.funding.address);
    expect(target.restoreHeight).toBe(12);
    expect(target.binding).toEqual({
      agreementDigest: swap.params.agreementDigest,
      appId: swap.params.appId,
      genesisHash: swap.algod.genesisHash,
      moneroNetwork: 'regtest',
    });
    assertSameDepositTarget(target, target);
    expect(() =>
      assertSameDepositTarget(target, { ...target, walletId: target.walletId + 1 }),
    ).toThrow();
  });

  test('is refused once the swap address has received any funds', async () => {
    const swap = await moneroSwap();
    const share = await xinShare(swap);
    const target = await resolveLeakSwapDeposit(swap.params, SECRET);
    await assertDepositAddressUnfunded(target);
    // View-only: the combined public spend key and both view keys, from the signed height.
    expect(moneroNode.scans.at(-1)).toEqual([
      computeCombinedAddressWithPrivateAndPublic(
        share.privateSpendKey,
        share.privateViewKey,
        swap.offer.aliPrivateViewKey,
        swap.offer.aliPublicSpendKey,
        swap.xin.monero.networkType,
      ).combinedPublicSpendKey,
      combinePrivateSpendKeys(share.privateViewKey, swap.offer.aliPrivateViewKey),
      signedMoneroRestoreHeight(swap.offer),
    ]);
    moneroNode.receivedAtomic = '1';
    await expect(assertDepositAddressUnfunded(target)).rejects.toThrow(/already received funds/);
  });

  test('ignores a restore height belonging to a different network', async () => {
    const swap = await moneroSwap({
      xinWallet: { restoreHeight: 3_500_000, restoreNetwork: 'mainnet' },
    });
    expect((await resolveLeakSwapDeposit(swap.params, SECRET)).restoreHeight).toBe(0);
  });

  test('prefers the saved coverage height for the selected network', async () => {
    const swap = await moneroSwap({
      xinWallet: {
        restoreHeight: 3_500_000,
        restoreNetwork: 'mainnet',
        scanRestoreHeights: { regtest: 34 },
      },
    });
    expect((await resolveLeakSwapDeposit(swap.params, SECRET)).restoreHeight).toBe(34);
  });

  const refusals: [string, (swap: Swap) => unknown, RegExp][] = [
    [
      'another Algorand identity',
      () => importAlgoMnemonic(bip39.generateMnemonic(wordlist, 256), SECRET),
      /./,
    ],
    [
      'an agreement this wallet never accepted',
      (swap) => (swap.params.agreementDigest = 'ab'.repeat(32)),
      /./,
    ],
    [
      'an application running other programs',
      (swap) => (app(swap).approval = swapContract('asa-ed25519').approvalProgram),
      /./,
    ],
    [
      'an application bound to other keys',
      (swap) => (app(swap).globals.xinXternalPK = crypto.getRandomValues(new Uint8Array(32))),
      /./,
    ],
    [
      'an unfunded escrow',
      (swap) => (swap.algod.accounts.get(swap.escrow)!.amount = 0n),
      /Escrow balance/,
    ],
    [
      'an unfunded fee sponsor',
      (swap) => (swap.algod.accounts.get(swap.sponsor)!.amount = 0n),
      /sponsor account/,
    ],
    [
      'a partly funded fee sponsor',
      (swap) => (swap.algod.accounts.get(swap.sponsor)!.amount -= 1n),
      /sponsor account/,
    ],
    [
      'a swap Ali already marked ready',
      (swap) => (app(swap).globals.aliReady = 1n),
      /already ready/,
    ],
    ['a passed deposit deadline', (swap) => (swap.algod.round = swap.t0), /./],
    [
      'no selected funding wallet',
      async () => setWalletMeta({ ...(await getWalletMeta())!, activeMoneroKeyId: null }),
      /funding wallet/,
    ],
    [
      'a saved share whose keys no longer match the agreement',
      async (swap) => {
        const key = `leakswapShare:${await resolveSwapWalletId(swap.params.agreementDigest, SECRET)}`;
        const saved = await openRecord<{ privateSpendKey: string }>(
          (await browser.storage.local.get(key))[key],
          SECRET,
          'unreadable',
        );
        const other = generateMoneroKeyMaterial(swap.xin.monero.networkType).privateSpendKey;
        await browser.storage.local.set({
          [key]: await sealRecord({ ...saved, privateSpendKey: other }, SECRET),
        });
      },
      /Agreement does not match the active wallets/,
    ],
    [
      'Xin’s share imported as the funding wallet',
      async (swap) => saveMoneroWallet(await xinShare(swap), SECRET, 12, true, 'regtest'),
      /cannot be used as funding/,
    ],
  ];
  for (const [name, change, error] of refusals)
    test(`refuses ${name}`, async () => {
      // The unchanged agreement resolves (first test); only the change causes the refusal.
      const swap = await moneroSwap();
      await change(swap);
      await expect(resolveLeakSwapDeposit(swap.params, SECRET)).rejects.toThrow(error);
    });

  test('ASA deposits require the authenticated unfrozen tokens and the full ASA sponsor reserve', async () => {
    const swap = await moneroSwap({ asa: true });
    expect((await resolveLeakSwapDeposit(swap.params, SECRET)).amountAtomic).toBe(XMR_AMOUNT);
    const escrow = swap.algod.accounts.get(swap.escrow)!;
    const held = escrow.assets![0];
    for (const assets of [
      [],
      [{ ...held, amount: BigInt(ASA.amount) - 1n }],
      [{ ...held, id: 31566704n }],
      [{ ...held, frozen: true }],
    ]) {
      escrow.assets = assets;
      await expect(resolveLeakSwapDeposit(swap.params, SECRET)).rejects.toThrow(/ASA/);
    }
    escrow.assets = [held];
    swap.algod.accounts.get(swap.sponsor)!.amount -= 1n;
    await expect(resolveLeakSwapDeposit(swap.params, SECRET)).rejects.toThrow(/sponsor account/);
  });

  test('still works when someone adds extra ALGO to the escrow', async () => {
    const swap = await moneroSwap();
    swap.algod.accounts.get(swap.escrow)!.amount += 1n;
    expect((await resolveLeakSwapDeposit(swap.params, SECRET)).binding.appId).toBe(
      swap.params.appId,
    );
  });

  test('requires 60 minutes before the deposit deadline', async () => {
    const swap = await moneroSwap();
    swap.algod.round = swap.t0 - 1199;
    await expect(resolveLeakSwapDeposit(swap.params, SECRET)).rejects.toThrow(
      /60 minutes.*deposit deadline/,
    );
    swap.algod.round = swap.t0 - 1200;
    await resolveLeakSwapDeposit(swap.params, SECRET);
  });
});

describe('deposit approval window', () => {
  const alertText = () => document.querySelector('[role=alert]')?.textContent ?? '';
  // Xin's approval popup for a deposit request, driven through the real DOM.
  async function approval() {
    const swap = await moneroSwap();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    moneroNode.walletBalanceAtomic = (10n ** 15n).toString();
    const target = await resolveLeakSwapDeposit(swap.params, SECRET);
    const messages = vi.spyOn(browser.runtime, 'sendMessage');
    const sent = (type: string) =>
      messages.mock.calls.filter(
        ([message]) => (message as unknown as { type: string }).type === type,
      ).length;
    const onComplete = vi.fn(async () => {});
    const onCancel = vi.fn(async () => {});
    const open = () =>
      render(
        createElement(LeakSwapDeposit, {
          params: swap.params,
          target,
          origin: SITE,
          accounts: accounts!,
          secret: SECRET,
          onComplete,
          onCancel,
        }),
      );
    const accounts = await activeConnectionAccounts();
    await open();
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    return {
      swap,
      target,
      onComplete,
      onCancel,
      open,
      button,
      prepared: () => sent('wallet:prepareTransaction'),
      submitted: () => sent('wallet:submitTransaction'),
      discarded: () => sent('wallet:discardTransactions'),
      review: async () => {
        await userEvent.click(button('Review deposit and fee'));
        await expect.element(button('Review deposit and fee')).not.toBeInTheDocument();
      },
      reviewed: () => expect.element(page.getByLabelText('Password or PIN')).toBeInTheDocument(),
      send: async (password = SECRET) => {
        await userEvent.fill(page.getByLabelText('Password or PIN'), password);
        await userEvent.click(button('Send deposit'));
        await expect.element(button('Sending...')).not.toBeInTheDocument();
      },
    };
  }

  test('requires explicit preparation, a visible fee review and a separate password-confirmed Send', async () => {
    const window = await approval();
    expect(window.prepared()).toBe(0);
    await window.review();
    await window.reviewed();
    expect(window.prepared()).toBe(1);
    expect(window.submitted()).toBe(0);
    const text = document.body.textContent!.replace(/\s+/g, ' ');
    expect(text).toMatch(/Funding wallet.*Swap deposit address.*Amount.*Transaction fee.*Total/);
    expect(text).toContain(window.target.sender);
    expect(text).toContain(window.target.recipient);
    await expect.element(window.button('Send deposit')).toBeDisabled();
    await window.send();
    await expect.element(page.getByText(/^Relayed/)).toBeInTheDocument();
    expect(window.submitted()).toBe(1);
    expect(moneroNode.relays).toHaveLength(1);
    const hash = moneroNode.built.get(moneroNode.relays[0]);
    expect(window.onComplete).toHaveBeenCalledWith(
      expect.objectContaining({ transactionHash: hash, amountAtomic: window.target.amountAtomic }),
    );
    await expect.element(window.button('Review deposit and fee')).not.toBeInTheDocument();
  });

  test('cancel discards the prepared payment without sending; closing the window discards too', async () => {
    const window = await approval();
    await window.review();
    await window.reviewed();
    await userEvent.click(window.button('Cancel'));
    await expect.poll(() => window.onCancel.mock.calls.length).toBe(1);
    unmount();
    expect(window.discarded()).toBe(2);
    expect(window.submitted()).toBe(0);
    expect(window.onComplete).not.toHaveBeenCalled();
    expect(moneroNode.relays).toEqual([]);
  });

  test('an uncertain relay never reports success and cannot be retried in this approval', async () => {
    const window = await approval();
    moneroNode.relayFault = 'lost';
    await window.review();
    await window.reviewed();
    await window.send();
    await expect.poll(alertText, { timeout: 60_000 }).toMatch(/Relay outcome unknown/);
    expect(window.submitted()).toBe(1);
    expect(window.onComplete).not.toHaveBeenCalled();
    await expect.element(window.button('Review deposit and fee')).not.toBeInTheDocument();
    await expect.element(window.button('Send deposit')).not.toBeInTheDocument();
  });

  test('an expired background review clears the form and allows a fresh preparation', async () => {
    const window = await approval();
    await window.review();
    await window.reviewed();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 11 * 60_000);
    await window.send();
    vi.useRealTimers();
    await expect.poll(alertText, { timeout: 60_000 }).toMatch(/expired/);
    await expect.element(window.button('Send deposit')).not.toBeInTheDocument();
    await window.review();
    await window.reviewed();
    await window.send();
    expect(window.prepared()).toBe(2);
    expect(window.onComplete).toHaveBeenCalledTimes(1);
  });

  test('a reopened approval shows the saved attempt and guidance without allowing a new deposit', async () => {
    const window = await approval();
    await window.review();
    await window.reviewed();
    await window.send();
    const hash = moneroNode.built.get(moneroNode.relays[0])!;
    // The deposit is on chain; the page asks again and a new approval window opens.
    moneroNode.receivedAtomic = window.target.amountAtomic;
    unmount();
    await window.open();
    await userEvent.click(window.button('Review deposit and fee'));
    await expect
      .poll(alertText, { timeout: 60_000 })
      .toMatch(new RegExp(`${hash}.*Do not deposit again.*outgoing activity`));
    await expect.element(window.button('Review deposit and fee')).not.toBeInTheDocument();
    await expect.element(window.button('Send deposit')).not.toBeInTheDocument();
    expect(window.submitted()).toBe(1);
  });

  const changes: [string, () => unknown, boolean][] = [
    [
      'the funding wallet changed',
      async () => saveMoneroWallet(generateMoneroKeyMaterial(0), SECRET, 12, true, 'regtest'),
      true,
    ],
    [
      'the site was disconnected',
      () => browser.storage.local.remove('zebgen:accountConnections:v1'),
      true,
    ],
    ['the builder paid another amount', () => (moneroNode.builtAmountAtomic = '1'), false],
  ];
  test.each(changes)('blocks Send when %s', async (_name, change, afterReview) => {
    const window = await approval();
    if (!afterReview) await change();
    await userEvent.click(window.button('Review deposit and fee'));
    if (afterReview) {
      await window.reviewed();
      await change();
      await window.send();
    }
    await expect.element(page.getByRole('alert')).toBeInTheDocument();
    expect(window.submitted()).toBe(0);
    expect(window.onComplete).not.toHaveBeenCalled();
    expect(moneroNode.relays).toEqual([]);
  });
});
