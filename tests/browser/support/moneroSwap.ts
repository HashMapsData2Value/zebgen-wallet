import { vi } from 'vitest';
import {
  acceptSwapInvite,
  confirmSwapAcceptance,
  createSwapInvite,
} from '../../../lib/wallet/swapHandshakeVault';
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
  xinWallet?: FundingWalletOptions;
  // The party whose Zebgen is active when the test starts.
  as?: Role;
}

const built = new Map<string, ReturnType<typeof buildMoneroSwap>>();

// Two Zebgen installs holding one real ALGO/XMR (or ASA/XMR) agreement, beside a chain where Ali
// deployed the escrow through Zebgen and funded it. Each agreement is built once; every test
// replays the saved installs and chain.
export async function moneroSwap({ as = 'xin', ...options }: SwapOptions = {}) {
  const key = JSON.stringify(options);
  if (!built.has(key)) built.set(key, buildMoneroSwap(options));
  const swap = await built.get(key)!;
  const parties = await personas(swap.personas, as, swap.xin.monero.network);
  vi.clearAllMocks();
  return {
    ...swap.agreed,
    xin: swap.xin,
    ali: swap.ali,
    algod: swap.algod.clone().serve(),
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

  return {
    algod,
    ali,
    xin,
    personas: { ali: await snapshotZebgen(), xin: xinAccepted },
    agreed: {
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
