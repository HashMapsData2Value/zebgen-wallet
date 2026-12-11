import { describe, expect, test, vi } from 'vitest';
import * as bip39 from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { browser } from 'wxt/browser';
import * as handshake from 'leakswap-utils/dist/swapHandshake.js';
import { verifySwapAgreement } from 'leakswap-utils/dist/swapAgreement.js';
import * as bitcoinHandshake from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import { getSecp256k1PublicKey } from 'leakswap-utils/dist/secp256k1.js';
import algosdk from 'algosdk';
import {
  acceptBitcoinSwapInvite,
  acceptSwapInvite,
  confirmBitcoinSwapAcceptance,
  confirmSwapAcceptance,
  createBitcoinSwapInvite,
  createSwapInvite,
  loadAcceptedBitcoinSwap,
  loadAcceptedSwap,
  resolveSwapWalletId,
  type BitcoinInviteTerms,
} from '../../lib/wallet/swapHandshakeVault';
import {
  storeBitcoinSwapShare,
  unlockBitcoinSwapShare,
} from '../../lib/wallet/bitcoinSwapShareVault';
import {
  listCurrentSwapShares,
  listSwapShares,
  unlockSwapShare,
} from '../../lib/wallet/swapShareVault';
import {
  getMoneroWalletState,
  listMoneroCombinedContexts,
  loadMoneroCombinedContext,
  saveMoneroCombinedContext,
  unlockMoneroWallet,
} from '../../lib/wallet/moneroVault';
import {
  computeCombinedAddressWithPrivateAndPublic,
  generateMoneroKeyMaterial,
} from '../../lib/wallet/moneroWallet';
import { recoverCombinedWallet } from '../../lib/wallet/combinedRecovery';
import {
  importAlgoMnemonic,
  listAlgoWallets,
  selectAlgoWallet,
  signSwapHandshake,
} from '../../lib/algorand/wallet/algoWallet';
import { importBitcoinWallet } from '../../lib/bitcoin/wallet/walletVault';
import { generateBitcoinMnemonic } from '../../lib/bitcoin/wallet/keyMaterial';
import { getNetworkSettings, saveNetworkSettings } from '../../lib/network/networkStore';
import { exportSwapBackup, restoreSwapBackup } from '../../lib/wallet/swapBackup';
import { sealRecord } from '../../lib/wallet/seedVault';
import leakSwapPanel from '../../entrypoints/popup/LeakSwapPanel.tsx?raw';
import externalRequests from '../../entrypoints/popup/ExternalRequestApp.tsx?raw';
import { AlgorandNode } from './support/algorandNode';
import { extensionFaults } from './support/extension';
import { moneroNode } from './support/moneroNode';
import { restoreZebgen, snapshotZebgen, wipeZebgen } from './support/setup';
import { SECRET, connectZebgen, installZebgen } from './support/zebgen';

vi.setConfig({ testTimeout: 300_000 });

type Network = 'localnet' | 'testnet' | 'mainnet';
const NEW_SECRET = 'new-wallet-password';
const BACKUP_SECRET = 'external-backup-password';
const BETA = 'https://beta.leakswap.com';
const APP = 'https://app.leakswap.com';
const ROUND = 100_000;
const prefixed = async (prefix: string) =>
  Object.keys(await browser.storage.local.get(null)).filter((key) => key.startsWith(prefix));
const swapKeys = async () => (await prefixed('leakswap')).sort();
// Normal Monero wallets and the selection; scan coverage heights may legitimately change.
const normalWallets = async () => {
  const { activeWalletId, wallets } = await getMoneroWalletState();
  return { activeWalletId, wallets: wallets.map(({ id, address }) => ({ id, address })) };
};

const built = new Map<Network, ReturnType<typeof buildInstall>>();

// One Zebgen install holding three Algorand accounts, as the old shared-store harness had.
async function buildInstall(network: Network) {
  await wipeZebgen();
  const algod = new AlgorandNode(network);
  algod.round = ROUND;
  const first = await installZebgen(algod);
  const mnemonics = [first.mnemonic];
  for (let index = 1; index < 3; index++) {
    mnemonics.push(bip39.generateMnemonic(wordlist, 256));
    await importAlgoMnemonic(mnemonics[index], SECRET);
  }
  const { wallets } = await listAlgoWallets();
  await selectAlgoWallet(wallets[0].id, SECRET);
  return { algod, first, mnemonics, wallets, saved: await snapshotZebgen() };
}

async function zebgen(network: Network = 'localnet') {
  if (!built.has(network)) built.set(network, buildInstall(network));
  const { algod, first, mnemonics, wallets, saved } = await built.get(network)!;
  await restoreZebgen(saved);
  connectZebgen(first.monero.network);
  moneroNode.walletBalanceAtomic = (10n ** 15n).toString();
  vi.clearAllMocks();
  return {
    algod: algod.clone().serve(),
    accounts: wallets.map(({ address }) => address as string),
    mnemonics,
    funding: first.funding,
    fundingWalletId: first.fundingWalletId,
    networkType: first.monero.networkType,
    select: (index: number) => selectAlgoWallet(wallets[index].id, SECRET),
  };
}
type Zebgen = Awaited<ReturnType<typeof zebgen>>;

// The same identities restored onto a fresh device under a new wallet password.
async function reinstall(current: Zebgen) {
  await wipeZebgen();
  await installZebgen(current.algod, {}, undefined, {
    mnemonic: current.mnemonics[0],
    secret: NEW_SECRET,
  });
  for (const mnemonic of current.mnemonics.slice(1)) await importAlgoMnemonic(mnemonic, NEW_SECRET);
  const { wallets } = await listAlgoWallets();
  await selectAlgoWallet(wallets[0].id, NEW_SECRET);
  return (index: number) => selectAlgoWallet(wallets[index].id, NEW_SECRET);
}

const terms = () => ({
  deadlineUnit: 'round' as const,
  algoAmount: '10000000',
  xmrAmount: '1000000000000',
  t0: ROUND + 2500,
  t1: ROUND + 5000,
});

const scalar = (last: number) => Uint8Array.from({ length: 32 }, (_, i) => (i === 31 ? last : 0));
// A Bitcoin offer by account 0 on this install's chain, around a known Ali share.
function bitcoinOffer(current: Zebgen, share: Uint8Array, patch: object = {}) {
  return bitcoinHandshake.canonicalBitcoinOffer({
    chain: 'bitcoin',
    curve: 'secp256k1',
    offerId: '03'.repeat(16),
    createdAt: 100,
    createdRound: 100,
    deadlineUnit: 'round',
    algoGenesisHash: current.algod.genesisHash,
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
    aliAlgoAddress: current.accounts[0],
    aliPublicKey: algosdk.bytesToHex(getSecp256k1PublicKey(share)),
    ...patch,
  });
}
// Signet invite terms a Bitcoin swap page offers on Algorand testnet.
function signetTerms(asa: boolean): BitcoinInviteTerms {
  return {
    deadlineUnit: 'round',
    bitcoin: {
      network: 'signet',
      genesisHash: bitcoinHandshake.BITCOIN_GENESIS_HASHES.signet,
      signetChallenge: bitcoinHandshake.BITCOIN_DEFAULT_SIGNET_CHALLENGE,
    },
    escrow: asa
      ? {
          contract: 'asa-secp256k1',
          asset: { id: '10458941', amount: '1000001', decimals: 6 },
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
    t0: ROUND + 1000,
    t1: ROUND + 2000,
    policy: { confirmations: 6, fundingSafetyRounds: 500, claimSafetyRounds: 500 },
  } as BitcoinInviteTerms;
}

describe('Bitcoin swap shares', () => {
  test('persist encrypted, survive reload and isolate both parties without normal wallet writes', async () => {
    const current = await zebgen();
    const wallets = await normalWallets();
    const [ali, xin] = [scalar(3), scalar(4)];
    const offer = bitcoinOffer(current, ali);
    const saved = await storeBitcoinSwapShare(offer, 'ali', BETA, ali, SECRET);
    expect(saved.publicKey).toBe(offer.aliPublicKey);
    expect(Object.keys(saved).sort()).toEqual(['offerDigest', 'publicKey']);
    expect(await prefixed('leakswapBitcoinShare:')).toHaveLength(1);
    expect(JSON.stringify(await browser.storage.local.get(null))).not.toContain(
      algosdk.bytesToHex(ali),
    );
    expect(await unlockBitcoinSwapShare(offer, 'ali', BETA, saved.publicKey, SECRET)).toEqual(ali);
    await current.select(1);
    const results = await Promise.all([
      storeBitcoinSwapShare(offer, 'xin', BETA, xin, SECRET),
      storeBitcoinSwapShare(offer, 'xin', BETA, ali, SECRET),
    ]);
    expect(results[0].publicKey).toBe(results[1].publicKey);
    expect(await unlockBitcoinSwapShare(offer, 'xin', BETA, results[0].publicKey, SECRET)).toEqual(
      xin,
    );
    expect(await prefixed('leakswapBitcoinShare:')).toHaveLength(2);
    expect(await normalWallets()).toEqual(wallets);
  });

  test('reject reuse across offers, crossed origins, identities, genesis, keys and passwords', async () => {
    const current = await zebgen();
    const share = scalar(3);
    const offer = bitcoinOffer(current, share);
    await storeBitcoinSwapShare(offer, 'ali', BETA, share, SECRET);
    const unlock = (site = BETA, key = offer.aliPublicKey, password = SECRET) =>
      unlockBitcoinSwapShare(offer, 'ali', site, key, password);
    const another = { ...offer, offerId: '04'.repeat(16) };
    await expect(storeBitcoinSwapShare(another, 'ali', BETA, share, SECRET)).rejects.toThrow(
      /fresh dedicated/,
    );
    // The negated scalar has the same x-only public key.
    const order = BigInt('0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141');
    const inverse = algosdk.hexToBytes((order - 3n).toString(16).padStart(64, '0'));
    await current.select(1);
    await expect(storeBitcoinSwapShare(another, 'xin', BETA, inverse, SECRET)).rejects.toThrow(
      /fresh dedicated/,
    );
    await current.select(0);
    await expect(unlock(APP)).rejects.toThrow(/origin/);
    await expect(unlock(BETA, '00'.repeat(64))).rejects.toThrow(/public key/);
    await expect(unlock(BETA, offer.aliPublicKey, 'wrong-password')).rejects.toThrow();
    await current.select(1);
    await expect(unlock()).rejects.toThrow(/identity/);
    await current.select(0);
    current.algod.genesisHash = btoa('x'.repeat(32));
    await expect(unlock()).rejects.toThrow(/network/);
    expect(await prefixed('leakswapBitcoinShare:')).toHaveLength(1);
  });

  test('storage failures and malformed encrypted envelopes never return a share', async () => {
    const current = await zebgen();
    const share = scalar(3);
    const offer = bitcoinOffer(current, share);
    extensionFaults.failWrites = true;
    await expect(storeBitcoinSwapShare(offer, 'ali', BETA, share, SECRET)).rejects.toThrow(/quota/);
    expect(await prefixed('leakswapBitcoinShare:')).toEqual([]);
    extensionFaults.failWrites = false;
    await storeBitcoinSwapShare(offer, 'ali', BETA, share, SECRET);
    const [key] = await prefixed('leakswapBitcoinShare:');
    const envelope = (await browser.storage.local.get(key))[key] as object;
    for (const patch of [{ version: 2 }, { extra: true }, { iv: [0] }, { ciphertext: [256] }]) {
      await browser.storage.local.set({ [key]: { ...envelope, ...patch } });
      await expect(
        unlockBitcoinSwapShare(offer, 'ali', BETA, offer.aliPublicKey, SECRET),
      ).rejects.toThrow(/damaged/);
    }
  });

  test('custody snapshots a mutable scalar before asynchronous storage and unlocks only the original key', async () => {
    const current = await zebgen();
    const share = scalar(3);
    const expected = share.slice();
    const offer = bitcoinOffer(current, share);
    const pending = storeBitcoinSwapShare(offer, 'ali', BETA, share, SECRET);
    share.fill(0);
    const saved = await pending;
    expect(saved.publicKey).toBe(offer.aliPublicKey);
    expect(await unlockBitcoinSwapShare(offer, 'ali', BETA, saved.publicKey, SECRET)).toEqual(
      expected,
    );
  });

  test.each([false, true])(
    'ASA=%s: the lifecycle persists authenticated invites and exact retry-safe acceptances',
    async (asa) => {
      const current = await zebgen('testnet');
      const wallets = await normalWallets();
      const inviteTerms = signetTerms(asa);
      await expect(
        createBitcoinSwapInvite({ ...inviteTerms, t0: ROUND + 10 }, SECRET, BETA),
      ).rejects.toThrow(/timing policy/);
      expect(await swapKeys()).toEqual([]);
      const invite = await createBitcoinSwapInvite(inviteTerms, SECRET, BETA);
      bitcoinHandshake.verifyBitcoinHandshake(invite.offer);
      expect('link' in invite).toBe(false);
      const unchanged = async (attempt: Promise<unknown>, error: RegExp) => {
        const before = await swapKeys();
        await expect(attempt).rejects.toThrow(error);
        expect(await swapKeys()).toEqual(before);
      };
      await unchanged(
        acceptBitcoinSwapInvite(invite.capsule, SECRET, BETA),
        /does not match the active counterparty and network/,
      );
      await current.select(1);
      await unchanged(
        acceptBitcoinSwapInvite(invite.capsule, SECRET, BETA),
        /BTC holders need a Bitcoin wallet/,
      );
      const bitcoinWallet = (network: 'regtest' | 'signet') =>
        importBitcoinWallet(generateBitcoinMnemonic(), SECRET, { network, account: 0 });
      await bitcoinWallet('regtest');
      await unchanged(
        acceptBitcoinSwapInvite(invite.capsule, SECRET, BETA),
        /Select a Bitcoin signet wallet/,
      );
      await bitcoinWallet('signet');
      const accepted = await Promise.all([
        acceptBitcoinSwapInvite(invite.capsule, SECRET, BETA),
        acceptBitcoinSwapInvite(invite.capsule, SECRET, BETA),
      ]);
      expect(accepted[0].capsule).toBe(accepted[1].capsule);
      await expect(acceptBitcoinSwapInvite(invite.capsule, SECRET, APP)).rejects.toThrow(/origin/);
      bitcoinHandshake.verifyBitcoinSwapAgreement({
        offer: accepted[0].offer,
        acceptance: accepted[0].acceptance,
      });
      const loaded = await loadAcceptedBitcoinSwap(invite.offerDigest, SECRET, BETA);
      expect(loaded.acceptance.signature).toBe(accepted[0].acceptance.signature);
      await expect(loadAcceptedBitcoinSwap(invite.offerDigest, SECRET, APP)).rejects.toThrow(
        /origin|context/,
      );
      await current.select(2);
      const competing = await acceptBitcoinSwapInvite(invite.capsule, SECRET, BETA);
      await current.select(0);
      const confirmations = await Promise.allSettled([
        confirmBitcoinSwapAcceptance(accepted[0].capsule, SECRET, BETA),
        confirmBitcoinSwapAcceptance(competing.capsule, SECRET, BETA),
      ]);
      expect(confirmations.map(({ status }) => status)).toEqual(['fulfilled', 'rejected']);
      expect((confirmations[1] as PromiseRejectedResult).reason.message).toMatch(
        /different accepted counterparty/,
      );
      bitcoinHandshake.verifyBitcoinSwapAgreement(
        await loadAcceptedBitcoinSwap(invite.offerDigest, SECRET, BETA),
      );
      await current.select(1);
      current.algod.genesisHash = btoa('x'.repeat(32));
      await expect(loadAcceptedBitcoinSwap(invite.offerDigest, SECRET, BETA)).rejects.toThrow(
        /No Bitcoin agreement saved/,
      );
      expect(await prefixed('leakswapBitcoinShare:')).toHaveLength(3);
      expect(await prefixed('leakswapShare:')).toEqual([]);
      expect(await normalWallets()).toEqual(wallets);
    },
  );

  test('a portable backup restores both owned scalars and an accepted agreement under a new password', async () => {
    const current = await zebgen();
    const placeholder = scalar(3);
    const {
      chain: _chain,
      curve: _curve,
      offerId: _id,
      createdAt: _at,
      createdRound: _round,
      algoGenesisHash: _genesis,
      aliAlgoAddress: _ali,
      aliPublicKey: _key,
      ...inviteTerms
    } = bitcoinOffer(current, placeholder);
    const invite = await createBitcoinSwapInvite(
      { ...inviteTerms, t0: ROUND + 1000, t1: ROUND + 2000 },
      SECRET,
      BETA,
    );
    const offer = invite.offer.payload;
    const ali = await unlockBitcoinSwapShare(offer, 'ali', BETA, offer.aliPublicKey, SECRET);
    await current.select(1);
    await importBitcoinWallet(generateBitcoinMnemonic(), SECRET, {
      network: 'regtest',
      account: 0,
    });
    const accepted = await acceptBitcoinSwapInvite(invite.capsule, SECRET, BETA);
    const xinKey = accepted.acceptance.payload.xinPublicKey;
    const xin = await unlockBitcoinSwapShare(offer, 'xin', BETA, xinKey, SECRET);
    await current.select(0);
    await confirmBitcoinSwapAcceptance(accepted.capsule, SECRET, BETA);
    const backup = await exportSwapBackup(browser.storage.local, SECRET, BACKUP_SECRET);
    const select = await reinstall(current);
    await restoreSwapBackup(browser.storage.local, backup, BACKUP_SECRET, NEW_SECRET);
    for (const [index, role, publicKey, expected] of [
      [0, 'ali', offer.aliPublicKey, ali],
      [1, 'xin', xinKey, xin],
    ] as const) {
      await select(index);
      const agreement = await loadAcceptedBitcoinSwap(invite.offerDigest, NEW_SECRET, BETA);
      bitcoinHandshake.verifyBitcoinSwapAgreement(agreement);
      expect(agreement.acceptance.signature).toBe(accepted.acceptance.signature);
      const restored = await unlockBitcoinSwapShare(offer, role, BETA, publicKey, NEW_SECRET);
      expect(restored).toEqual(expected);
      await expect(unlockBitcoinSwapShare(offer, role, BETA, publicKey, SECRET)).rejects.toThrow();
    }
  });
});

describe('Monero swap shares and handshakes', () => {
  test('ASA invite and acceptance preserve authenticated terms and dedicated shares', async () => {
    const current = await zebgen('mainnet');
    const wallets = await normalWallets();
    const { algoAmount: _amount, ...common } = terms();
    const asa = {
      ...common,
      contract: 'asa' as const,
      asset: { id: '31566704', amount: '123456789', decimals: 6 },
      feePolicy: 'asa-0.5%-if-eligible' as const,
      reservePolicy: 'return-to-ali' as const,
    };
    for (const invalid of [
      { ...asa, feePolicy: 'none' },
      { ...asa, reservePolicy: 'return-to-xin' },
      { ...asa, algoAmount: '1000000' },
      { ...asa, asset: { ...asa.asset, decimals: 5 } },
      { ...asa, asset: { ...asa.asset, id: '10458941' } },
      { ...asa, asset: { ...asa.asset, amount: '0' } },
    ])
      await expect(createSwapInvite(invalid as never, SECRET, APP)).rejects.toThrow();
    expect(await swapKeys()).toEqual([]);
    const invite = await createSwapInvite(asa, SECRET, APP);
    const offer = invite.offer.payload as typeof invite.offer.payload & {
      contract: 'asa';
      asset: typeof asa.asset;
    };
    expect(offer.contract).toBe('asa');
    expect('version' in offer).toBe(false);
    expect(offer.asset.id).toBe('31566704');
    expect(invite.link).toMatch(/v1\.invite\./);
    await current.select(1);
    const accepted = await acceptSwapInvite(invite.link, SECRET, undefined, APP);
    expect(accepted.acceptance.payload).toMatchObject({ contract: 'asa' });
    expect('version' in accepted.acceptance.payload).toBe(false);
    expect(accepted.link).toMatch(/v1\.accept\./);
    await verifySwapAgreement(
      accepted,
      algosdk.decodeAddress(current.accounts[0]).publicKey,
      algosdk.decodeAddress(current.accounts[1]).publicKey,
    );
    await current.select(0);
    await confirmSwapAcceptance(accepted.link, SECRET);
    const saved = await loadAcceptedSwap(invite.offerDigest, SECRET);
    expect((saved.offer.payload as typeof offer).asset.amount).toBe('123456789');
    expect(await normalWallets()).toEqual(wallets);
  });

  test('refuses unsafe new invites and authenticated counterparty offers before storing a share', async () => {
    const current = await zebgen();
    const { deadlineUnit: _unit, ...legacyTerms } = terms();
    await expect(createSwapInvite(legacyTerms as never, SECRET)).rejects.toThrow(
      /Invalid swap invite terms/,
    );
    for (const unsafe of [
      { ...terms(), t0: ROUND + 60 },
      { ...terms(), t1: terms().t0 + 60 },
    ])
      await expect(createSwapInvite(unsafe, SECRET)).rejects.toThrow(/60 minutes/);
    expect(await listSwapShares(SECRET)).toEqual([]);
    const invite = await createSwapInvite(terms(), SECRET);
    // Ali signs offers whose terms a counterparty's Zebgen must still refuse.
    const signed = async (payload: typeof invite.offer.payload) => ({
      kind: 'invite' as const,
      payload,
      signature: await signSwapHandshake(SECRET, { kind: 'invite', payload }),
    });
    const unsafeLinks = [
      [{ ...invite.offer.payload, t0: ROUND + 1199 }, /60 minutes.*deposit deadline/],
      [{ ...invite.offer.payload, t1: invite.offer.payload.t0 + 1199 }, /claim window.*60 minutes/],
    ] as const;
    const links = [];
    for (const [payload, error] of unsafeLinks)
      links.push([await handshake.buildHandshakeUrl(APP, await signed(payload)), error] as const);
    // An older Zebgen's timestamp offer; it is refused while parsing, before its signature.
    const {
      deadlineUnit: _deadlineUnit,
      createdRound: _createdRound,
      ...legacyOffer
    } = invite.offer.payload;
    const legacy = { kind: 'invite', payload: legacyOffer, signature: '00'.repeat(64) };
    const body = `v1.invite.${btoa(JSON.stringify(legacy)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
    const checksum = algosdk.bytesToHex(
      new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body))),
    );
    await current.select(1);
    await expect(
      acceptSwapInvite(`${APP}/swap#invite=${body}.${checksum}`, SECRET),
    ).rejects.toThrow(/Legacy timestamp/);
    for (const [link, error] of links)
      await expect(acceptSwapInvite(link, SECRET)).rejects.toThrow(error);
    expect(await listSwapShares(SECRET)).toHaveLength(1);
  });

  test('beta invite and acceptance links keep the requesting origin without changing signed terms', async () => {
    const current = await zebgen();
    const invite = await createSwapInvite(terms(), SECRET, BETA);
    expect(new URL(invite.link).origin).toBe(BETA);
    await current.select(1);
    const accepted = await acceptSwapInvite(invite.link, SECRET, undefined, BETA);
    expect(new URL(accepted.link).origin).toBe(BETA);
    const retried = await acceptSwapInvite(invite.link, SECRET, undefined, BETA);
    expect(new URL(retried.link).origin).toBe(BETA);
    expect(retried.acceptance.payload.xinPublicSpendKey).toBe(
      accepted.acceptance.payload.xinPublicSpendKey,
    );
    await current.select(0);
    await confirmSwapAcceptance(accepted.link, SECRET);
    expect((await loadAcceptedSwap(invite.offerDigest, SECRET)).offer.payload.offerId).toBe(
      invite.offer.payload.offerId,
    );
    await expect(createSwapInvite(terms(), SECRET, 'https://evil.example')).rejects.toThrow(
      /origin/,
    );
  });

  test('an approved invite persists encrypted fresh shares without changing normal wallets or exposing spend keys', async () => {
    const current = await zebgen();
    const before = await normalWallets();
    const first = await createSwapInvite(terms(), SECRET);
    expect(first.offer.payload.deadlineUnit).toBe('round');
    expect(first.offer.payload.createdRound).toBe(ROUND);
    const second = await createSwapInvite(terms(), SECRET);
    expect(first.offer.payload.aliPublicSpendKey).not.toBe(current.funding.publicSpendKey);
    expect(first.offer.payload.aliPrivateViewKey).not.toBe(current.funding.privateViewKey);
    expect(first.offer.payload.aliPublicSpendKey).not.toBe(second.offer.payload.aliPublicSpendKey);
    expect(await normalWallets()).toEqual(before);
    expect(await prefixed('leakswapShare:')).toHaveLength(2);
    const inventory = await listSwapShares(SECRET);
    expect(inventory).toHaveLength(2);
    expect(inventory.every((share) => share.walletId < 0)).toBe(true);
    expect(JSON.stringify(inventory)).not.toContain('privateSpendKey');
    expect(JSON.stringify(first)).not.toContain('privateSpendKey');
    const id = inventory.find((share) => share.digest === first.offerDigest)!.walletId;
    const material = (await unlockMoneroWallet(SECRET, current.networkType, id))!;
    expect(material.publicSpendKey).toBe(first.offer.payload.aliPublicSpendKey);
    expect(JSON.stringify(await browser.storage.local.get(null))).not.toContain(
      material.privateSpendKey,
    );
  });

  test('a portable backup restores an accepted agreement and its exact random share on a new device', async () => {
    const current = await zebgen();
    const invite = await createSwapInvite(terms(), SECRET);
    await current.select(1);
    const accepted = await acceptSwapInvite(invite.link, SECRET);
    await current.select(0);
    await confirmSwapAcceptance(accepted.link, SECRET);
    const id = await resolveSwapWalletId(invite.offerDigest, SECRET);
    const original = (await unlockMoneroWallet(SECRET, current.networkType, id))!;
    const backup = await exportSwapBackup(browser.storage.local, SECRET, BACKUP_SECRET);
    await reinstall(current);
    await restoreSwapBackup(browser.storage.local, backup, BACKUP_SECRET, NEW_SECRET);
    expect(await resolveSwapWalletId(invite.offerDigest, NEW_SECRET)).toBe(id);
    const restored = (await unlockMoneroWallet(NEW_SECRET, current.networkType, id))!;
    expect(restored.privateSpendKey).toBe(original.privateSpendKey);
    expect(restored.publicSpendKey).toBe(invite.offer.payload.aliPublicSpendKey);
    expect((await loadAcceptedSwap(invite.offerDigest, NEW_SECRET)).acceptance.signature).toBe(
      accepted.acceptance.signature,
    );
  });

  test('accept retries reuse the persisted share, then confirm resolves exact shares and their combined wallet', async () => {
    const current = await zebgen();
    const wallets = await normalWallets();
    const invite = await createSwapInvite(terms(), SECRET);
    await current.select(1);
    const accepted = await acceptSwapInvite(invite.link, SECRET);
    const retry = await acceptSwapInvite(invite.link, SECRET);
    expect(JSON.stringify(retry.acceptance)).toBe(JSON.stringify(accepted.acceptance));
    // Concurrent popups race on the funding-wallet balance scan; a loser is refused, never
    // given a second share.
    for (const result of await Promise.allSettled([
      acceptSwapInvite(invite.link, SECRET),
      acceptSwapInvite(invite.link, SECRET),
    ]))
      if (result.status === 'fulfilled')
        expect(JSON.stringify(result.value.acceptance)).toBe(JSON.stringify(accepted.acceptance));
      else expect(result.reason.message).toMatch(/scan for this wallet is already running/);
    expect(await listSwapShares(SECRET)).toHaveLength(2);
    const xinId = await resolveSwapWalletId(invite.offerDigest, SECRET);
    expect(xinId).toBeLessThan(0);
    const xin = (await unlockMoneroWallet(SECRET, current.networkType, xinId))!;
    expect(xin.publicSpendKey).toBe(accepted.acceptance.payload.xinPublicSpendKey);
    await expect(
      resolveSwapWalletId(invite.offerDigest, SECRET, current.fundingWalletId),
    ).rejects.toThrow(/conflicts/);
    await expect(resolveSwapWalletId(undefined, SECRET, xinId)).rejects.toThrow(
      /digest is required/,
    );
    await current.select(0);
    await confirmSwapAcceptance(accepted.link, SECRET);
    const aliId = await resolveSwapWalletId(invite.offerDigest, SECRET);
    expect(aliId).not.toBe(xinId);
    const owner = (await unlockMoneroWallet(SECRET, current.networkType, aliId))!;
    const { xinPrivateViewKey, xinPublicSpendKey } = accepted.acceptance.payload;
    const combined = computeCombinedAddressWithPrivateAndPublic(
      owner.privateSpendKey,
      owner.privateViewKey,
      xinPrivateViewKey,
      xinPublicSpendKey,
      current.networkType,
    );
    const context = {
      version: 1 as const,
      walletId: aliId,
      network: 'regtest' as const,
      combinedAddress: combined.combinedAddress,
      counterpartyPrivateViewKey: xinPrivateViewKey,
      counterpartyPublicSpendKey: xinPublicSpendKey,
      restoreHeight: 123,
    };
    await saveMoneroCombinedContext(context, SECRET);
    const saved = (await loadMoneroCombinedContext(context, SECRET))!;
    expect(
      await listMoneroCombinedContexts(current.fundingWalletId, 'regtest', SECRET),
    ).toHaveLength(1);
    expect(
      recoverCombinedWallet(owner, xin.privateSpendKey, saved, current.networkType).address,
    ).toBe(combined.combinedAddress);
    expect(await normalWallets()).toEqual(wallets);
  });

  test('share unlock rejects other accounts, networks, genesis and passwords', async () => {
    const current = await zebgen();
    await createSwapInvite(terms(), SECRET);
    const [share] = await listSwapShares(SECRET);
    const unlock = () => unlockMoneroWallet(SECRET, current.networkType, share.walletId);
    await current.select(2);
    await expect(unlock()).rejects.toThrow(/identity and networks/);
    expect(await listCurrentSwapShares(SECRET)).toEqual([]);
    await current.select(0);
    const settings = await getNetworkSettings();
    await saveNetworkSettings({ ...settings, monero: { ...settings.monero, network: 'mainnet' } });
    await expect(unlock()).rejects.toThrow(/identity and networks/);
    await saveNetworkSettings(settings);
    current.algod.genesisHash = btoa('x'.repeat(32));
    await expect(unlock()).rejects.toThrow(/identity and networks/);
    await expect(unlockSwapShare(share.walletId, 'wrong-password')).rejects.toThrow();
  });

  test('a storage failure prevents returning an invite or acceptance link', async () => {
    const current = await zebgen();
    extensionFaults.failWrites = true;
    await expect(createSwapInvite(terms(), SECRET)).rejects.toThrow(/quota/);
    extensionFaults.failWrites = false;
    const invite = await createSwapInvite(terms(), SECRET);
    await current.select(1);
    extensionFaults.failWrites = true;
    await expect(acceptSwapInvite(invite.link, SECRET)).rejects.toThrow(/quota/);
    extensionFaults.failWrites = false;
    expect(await listSwapShares(SECRET)).toHaveLength(1);
  });

  test('agreement loading cannot use a normal wallet instead of a dedicated share', async () => {
    const current = await zebgen();
    // Both parties sign an agreement over the normal funding wallet's keys and save it as Ali.
    const payload = handshake.canonicalOffer({
      ...terms(),
      createdRound: ROUND,
      offerId: '12'.repeat(16),
      createdAt: Math.floor(Date.now() / 1000),
      algoGenesisHash: current.algod.genesisHash,
      moneroNetwork: 'regtest',
      aliAlgoAddress: current.accounts[0],
      aliPublicSpendKey: current.funding.publicSpendKey,
      aliPrivateViewKey: current.funding.privateViewKey,
    });
    const offer = {
      kind: 'invite' as const,
      payload,
      signature: await signSwapHandshake(SECRET, { kind: 'invite', payload }),
    };
    const digest = await handshake.offerDigest(payload);
    const other = generateMoneroKeyMaterial(current.networkType);
    const acceptPayload = {
      offerDigest: digest,
      xinAlgoAddress: current.accounts[1],
      xinPublicSpendKey: other.publicSpendKey,
      xinPrivateViewKey: other.privateViewKey,
    };
    await current.select(1);
    const acceptance = {
      kind: 'accept' as const,
      payload: acceptPayload,
      signature: await signSwapHandshake(SECRET, { kind: 'accept', payload: acceptPayload }),
    };
    await current.select(0);
    await browser.storage.local.set({
      [`leakswapHandshake:${payload.algoGenesisHash}:${payload.aliAlgoAddress}:${payload.offerId}:accepted`]:
        await sealRecord(
          { version: 1, walletId: current.fundingWalletId, offer, acceptance },
          SECRET,
        ),
    });
    await expect(resolveSwapWalletId(digest, SECRET)).rejects.toThrow(/Swap share is unavailable/);
    await expect(loadAcceptedSwap(digest, SECRET)).rejects.toThrow(/Swap share is unavailable/);
    await expect(resolveSwapWalletId(undefined, SECRET, current.fundingWalletId)).rejects.toThrow(
      /agreement digest is required/,
    );
    expect(await listSwapShares(SECRET)).toEqual([]);
  });
});

test('the share inventory has no receive or send presentation and approval discloses isolated share storage', () => {
  const inventory = leakSwapPanel.slice(leakSwapPanel.indexOf('aria-label="LeakSwap key shares"'));
  expect(inventory).toMatch(/Offer digest/);
  expect(inventory).not.toMatch(/Receive|Send|QRCode|privateSpendKey|privateViewKey/);
  const popup = externalRequests.replace(/\s+/g, ' ');
  expect(popup).toMatch(/creates and stores an encrypted, dedicated LeakSwap key share/);
  expect(popup).toMatch(/normal wallet's private view key and all private spend keys stay private/);
});
