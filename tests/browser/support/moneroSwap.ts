import { vi } from 'vitest';
import { browser } from 'wxt/browser';
import {
  acceptSwapInvite,
  confirmSwapAcceptance,
  createSwapInvite,
  loadAcceptedSwap,
  resolveSwapWalletId,
} from '../../../lib/wallet/swapHandshakeVault';
import { deriveActiveSeedAlgoAddressAtIndex } from '../../../lib/algorand/wallet/algoWallet';
import { getNetworkSettings } from '../../../lib/network/networkStore';
import { saveMoneroCombinedContext, unlockMoneroWallet } from '../../../lib/wallet/moneroVault';
import { computeCombinedAddressWithPrivateAndPublic } from '../../../lib/wallet/moneroWallet';
import { generateMoneroKeyMaterial } from '../../../lib/monero/wallet/keyMaterial';
import { openRecord, sealRecord } from '../../../lib/wallet/seedVault';
import { signedMoneroRestoreHeight } from '../../../lib/wallet/swapAgreementTransactions';
import { agreementSponsorAddress } from '../../../lib/wallet/swapAgreementArtifact';
import { agreementSponsorFunding } from '../../../lib/wallet/swapAgreementTransactions';
import { deploySwap, prepareSwapDeployment } from '../../../lib/swap/deploySwap';
import {
  MIN_CLAIM_WINDOW_ROUNDS,
  MIN_DEPOSIT_WINDOW_ROUNDS,
} from '../../../lib/wallet/swapTimingPolicy';
import { AlgorandNode } from './algorandNode';
import { leakSwapContract } from './leakSwapContract';
import { moneroNode } from './moneroNode';
import { snapshotZebgen, restoreZebgen, wipeZebgen } from './setup';
import {
  SECRET,
  SITE,
  connectZebgen,
  installZebgen,
  personas,
  type FundingWalletOptions,
  type Role,
} from './zebgen';

export const XMR_AMOUNT = '100000000001';
export const ALGO_AMOUNT = '5000000';
export const ASA = { id: '10458941', amount: '123456789', decimals: 6 };

interface SwapOptions {
  asa?: boolean;
  // `deployed`: Ali created the escrow app but has not funded it yet.
  stage?: 'deployed' | 'funded';
  xinWallet?: FundingWalletOptions;
  // The party whose Zebgen is active when the test starts.
  as?: Role;
}

const built = new Map<string, ReturnType<typeof buildMoneroSwap>>();

// Two Zebgen installs holding one real ALGO/XMR (or ASA/XMR) agreement, beside a chain where Ali
// deployed the escrow through Zebgen and funded it. Each agreement is built once; every test
// replays the saved installs and chain.
export async function moneroSwap({ as, stage = 'funded', ...options }: SwapOptions = {}) {
  const key = JSON.stringify(options);
  if (!built.has(key)) built.set(key, buildMoneroSwap(options));
  const swap = await built.get(key)!;
  const chain = swap[stage];
  const first = as ?? (stage === 'funded' ? 'xin' : 'ali');
  const parties = await personas(chain.personas, first, swap.xin.monero.network);
  vi.clearAllMocks();
  return {
    ...swap.agreed,
    xin: swap.xin,
    ali: swap.ali,
    algod: chain.algod.clone().serve(),
    params: { ...swap.agreed.params },
    get active() {
      return parties.active;
    },
    become: parties.become,
  };
}

async function buildMoneroSwap({ asa = false, xinWallet = {} }: SwapOptions) {
  await wipeZebgen();
  const algod = new AlgorandNode(asa ? 'testnet' : 'localnet');
  algod.contract = leakSwapContract;
  if (asa) algod.assets.set(BigInt(ASA.id), { decimals: ASA.decimals });
  const t0 = algod.round + MIN_DEPOSIT_WINDOW_ROUNDS + 100;
  const t1 = t0 + MIN_CLAIM_WINDOW_ROUNDS + 100;
  const terms = asa
    ? {
        asset: ASA,
        contract: 'asa' as const,
        deadlineUnit: 'round' as const,
        feePolicy: 'asa-0.5%-if-eligible' as const,
        reservePolicy: 'return-to-ali' as const,
        t0,
        t1,
        xmrAmount: XMR_AMOUNT,
      }
    : { algoAmount: ALGO_AMOUNT, deadlineUnit: 'round' as const, t0, t1, xmrAmount: XMR_AMOUNT };

  const ali = await installZebgen(algod);
  algod.accounts.set(ali.algoAddress, {
    amount: 20_000_000n,
    assets: asa ? [{ id: BigInt(ASA.id), amount: BigInt(ASA.amount) }] : [],
  });
  const invite = await createSwapInvite(terms, SECRET, SITE);
  const aliInvited = await snapshotZebgen();
  await wipeZebgen();

  const xin = await installZebgen(algod, xinWallet);
  moneroNode.walletBalanceAtomic = (BigInt(XMR_AMOUNT) * 2n).toString();
  const accepted = await acceptSwapInvite(invite.link, SECRET, undefined, SITE);
  const xinAccepted = await snapshotZebgen();

  await restoreZebgen(aliInvited);
  connectZebgen(ali.monero.network);
  await confirmSwapAcceptance(accepted.link, SECRET);
  const digest = invite.offerDigest;
  const receipt = await deploySwap(
    await prepareSwapDeployment(
      { agreementDigest: digest, maxFeeMicroAlgos: '8000' },
      SECRET,
      SITE,
    ),
    SECRET,
    SITE,
  );
  const agreement = { offer: accepted.offer, acceptance: accepted.acceptance };
  const appId = BigInt(receipt.appId);
  const escrow = receipt.appAddress;
  const sponsor = agreementSponsorAddress(appId, agreement);
  const aliShare = await ownShare(digest);
  const deployed = {
    algod: algod.clone(),
    personas: { ali: await snapshotZebgen(), xin: xinAccepted },
  };
  // Ali's funding group, built by the swap page, leaves the escrow and fee sponsor funded.
  if (asa) {
    algod.applications.get(appId)!.globals.initialized = 1n;
    algod.accounts.set(escrow, {
      amount: 200_000n,
      assets: [{ id: BigInt(ASA.id), amount: BigInt(ASA.amount) }],
    });
    algod.account(ali.algoAddress).assets = [{ id: BigInt(ASA.id), amount: 0n }];
  } else algod.accounts.set(escrow, { amount: BigInt(ALGO_AMOUNT) });
  algod.accounts.set(sponsor, { amount: agreementSponsorFunding(agreement) });

  const funded = { algod, personas: { ali: await snapshotZebgen(), xin: xinAccepted } };
  await restoreZebgen(xinAccepted);
  connectZebgen(xin.monero.network);
  const xinShare = await ownShare(digest);
  return {
    ali,
    xin,
    deployed,
    funded,
    agreed: {
      shares: { ali: aliShare, xin: xinShare },
      t0,
      t1,
      agreement,
      offer: accepted.offer.payload,
      digest,
      appId,
      escrow,
      sponsor,
      params: { agreementDigest: digest, appId: receipt.appId },
    },
  };
}

async function ownShare(digest: string) {
  const { monero } = await getNetworkSettings();
  return (await unlockMoneroWallet(
    SECRET,
    monero.networkType,
    await resolveSwapWalletId(digest, SECRET),
  ))!;
}

type Swap = Awaited<ReturnType<typeof moneroSwap>>;

// What the popup stores when the swap page asks Zebgen for the combined address (the
// computeCombinedMoneroAddress request in ExternalRequestApp).
export async function computeCombinedAddress(swap: Swap) {
  const { monero } = await getNetworkSettings();
  const { offer, acceptance } = await loadAcceptedSwap(swap.digest, SECRET);
  const { algoAddress } = await deriveActiveSeedAlgoAddressAtIndex(SECRET, 0);
  const ali = algoAddress === offer.payload.aliAlgoAddress;
  const counterpartyPublicSpendKey = ali
    ? acceptance.payload.xinPublicSpendKey
    : offer.payload.aliPublicSpendKey;
  const counterpartyPrivateViewKey = ali
    ? acceptance.payload.xinPrivateViewKey
    : offer.payload.aliPrivateViewKey;
  const walletId = await resolveSwapWalletId(swap.digest, SECRET);
  const share = (await unlockMoneroWallet(SECRET, monero.networkType, walletId))!;
  const combined = computeCombinedAddressWithPrivateAndPublic(
    share.privateSpendKey,
    share.privateViewKey,
    counterpartyPrivateViewKey,
    counterpartyPublicSpendKey,
    monero.networkType,
  );
  const context = {
    version: 1 as const,
    walletId,
    network: monero.network,
    combinedAddress: combined.combinedAddress,
    counterpartyPublicSpendKey,
    counterpartyPrivateViewKey,
    restoreHeight: signedMoneroRestoreHeight(offer.payload),
  };
  await saveMoneroCombinedContext(context, SECRET);
  return { ...combined, context };
}

// Someone deploys a second escrow app with exactly the agreed programs and state.
export function secondApplication(swap: Swap): bigint {
  const appId = swap.algod.nextAppId++;
  swap.algod.applications.set(appId, structuredClone(swap.algod.applications.get(swap.appId)!));
  const escrow = swap.algod.accounts.get(swap.escrow);
  if (escrow) swap.algod.accounts.set(swap.algod.appAddress(appId), structuredClone(escrow));
  return appId;
}

// Rewrites this install's saved agreements the way an older Zebgen stored timestamp swaps.
export async function storeAsLegacyAgreement(): Promise<void> {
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
}

// The saved swap share no longer holds the key the agreement was made with.
export async function replaceSavedShare(): Promise<void> {
  const entries = await browser.storage.local.get(null);
  const [key] = Object.keys(entries).filter((key) => key.startsWith('leakswapShare:'));
  const saved = await openRecord<object>(entries[key], SECRET, 'share');
  const other = generateMoneroKeyMaterial(0).privateSpendKey;
  await browser.storage.local.set({
    [key]: await sealRecord({ ...saved, privateSpendKey: other }, SECRET),
  });
}
