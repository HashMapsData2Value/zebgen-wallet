import algosdk from 'algosdk';
import { hexToBytes } from '@noble/hashes/utils.js';
import { acceptSwapInvite, createSwapInvite } from '../../../lib/wallet/swapHandshakeVault';
import { agreementSponsorAddress } from '../../../lib/wallet/swapAgreementArtifact';
import { agreementSponsorFunding } from '../../../lib/wallet/swapAgreementTransactions';
import { swapContract } from '../../../lib/swap/contracts';
import {
  MIN_CLAIM_WINDOW_ROUNDS,
  MIN_DEPOSIT_WINDOW_ROUNDS,
} from '../../../lib/wallet/swapTimingPolicy';
import { AlgorandNode } from './algorandNode';
import { moneroNode } from './moneroNode';
import { restoreZebgen, snapshotZebgen, wipeZebgen } from './setup';
import { SECRET, connectZebgen, installZebgen, type FundingWalletOptions } from './zebgen';

export const APP_ID = 42n;
export const XMR_AMOUNT = '100000000001';
export const ALGO_AMOUNT = '5000000';
export const ASA = { id: '10458941', amount: '123456789', decimals: 6 };

interface SwapOptions {
  asa?: boolean;
  xinWallet?: FundingWalletOptions;
}

type Built = {
  swap: Awaited<ReturnType<typeof buildAcceptedSwap>>;
  saved: Awaited<ReturnType<typeof snapshotZebgen>>;
};
const built = new Map<string, Promise<Built>>();

// Xin's Zebgen holding a real accepted agreement, beside a chain where Ali deployed and funded
// the swap. Each agreement is built once and its saved state replayed for every test.
export async function acceptedSwap(options: SwapOptions = {}) {
  const key = JSON.stringify(options);
  if (!built.has(key))
    built.set(
      key,
      buildAcceptedSwap(options).then(async (swap) => ({ swap, saved: await snapshotZebgen() })),
    );
  const { swap, saved } = await built.get(key)!;
  await restoreZebgen(saved);
  connectZebgen(swap.xin.monero.network);
  return { ...swap, algod: swap.algod.clone().serve(), params: { ...swap.params } };
}

// Ali signs an invite, Zebgen is reinstalled as Xin, who accepts it.
async function buildAcceptedSwap({ asa = false, xinWallet = {} }: SwapOptions) {
  await wipeZebgen();
  const algod = new AlgorandNode(asa ? 'testnet' : 'localnet');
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
  const invite = await createSwapInvite(terms, SECRET);
  await wipeZebgen();

  const xin = await installZebgen(algod, xinWallet);
  moneroNode.walletBalanceAtomic = (BigInt(XMR_AMOUNT) * 2n).toString();
  const accepted = await acceptSwapInvite(invite.link, SECRET);
  const agreement = { offer: accepted.offer, acceptance: accepted.acceptance };
  const offer = accepted.offer.payload;

  const contract = swapContract(asa ? 'asa-ed25519' : 'algo-ed25519');
  algod.applications.set(APP_ID, {
    creator: ali.algoAddress,
    approval: contract.approvalProgram,
    clear: contract.clearProgram,
    globals: {
      aliAlgoAddr: algosdk.decodeAddress(ali.algoAddress).publicKey,
      xinAlgoAddr: algosdk.decodeAddress(xin.algoAddress).publicKey,
      aliXternalPK: hexToBytes(offer.aliPublicSpendKey),
      xinXternalPK: hexToBytes(accepted.acceptance.payload.xinPublicSpendKey),
      t0: BigInt(t0),
      t1: BigInt(t1),
      aliReady: 0n,
      ...(asa ? { swapAsset: BigInt(ASA.id), quantity: BigInt(ASA.amount) } : {}),
    },
  });
  const escrow = algod.appAddress(APP_ID);
  algod.accounts.set(
    escrow,
    asa
      ? { amount: 200_000n, assets: [{ id: BigInt(ASA.id), amount: BigInt(ASA.amount) }] }
      : { amount: BigInt(ALGO_AMOUNT) },
  );
  const sponsor = agreementSponsorAddress(APP_ID, agreement);
  algod.accounts.set(sponsor, { amount: agreementSponsorFunding(agreement) });

  return {
    algod,
    t0,
    t1,
    ali,
    xin,
    agreement,
    offer,
    escrow,
    sponsor,
    params: { agreementDigest: invite.offerDigest, appId: APP_ID.toString() },
  };
}
