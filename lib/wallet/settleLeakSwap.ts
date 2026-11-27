import algosdk from 'algosdk';
import { hexToBytes } from '@noble/hashes/utils.js';
import { getNetworkSettings } from '../network/networkStore';
import { connectVerifiedAlgod } from '../algorand/verifiedAlgod';
import { validateProviderRequest } from '../provider/fundingValidation';
import { assertConnectionAccounts } from '../provider/connectionApproval';
import { deriveActiveSeedAlgoAddressAtIndex, signRawTransactions } from './algoWallet';
import { resolveSwapWalletId } from './swapHandshakeVault';
import { unlockMoneroWallet } from './moneroVault';
import {
  computeCombinedAddressWithPrivateAndPublic,
  combinePrivateSpendKeys,
} from './moneroWallet';
import { scanMoneroFunding, type MoneroFundingControl } from '../monero/moneroDaemon';
import { verifyAgreementApplication, journalSignedAlgorandTransactions } from './swapRecordVault';
import { agreementSponsorLogicSig } from './swapAgreementArtifact';
import {
  buildContractActionGroup,
  SWAP_TREASURY,
  type ContractAction,
} from '../swap/contractActions';
import {
  assertSafeSigningRequest,
  checkAgreementTransaction,
  assertAgreementEscrowFunding,
  MAX_SIGNED_FEE_MICROALGOS,
  signedMoneroRestoreHeight,
} from './swapAgreementTransactions';
import { leakySign } from './leakySign';
import { assertRoundDeadlines } from 'leakswap-utils/dist/swapTiming.js';

export interface SettleLeakSwapParams {
  agreementDigest: string;
  appId: string;
  action: ContractAction;
}

export interface SettleLeakSwapResult {
  txId: string;
  confirmedRound: string;
}

function nodeRejectionDetail(error: unknown): string {
  const message =
    typeof error === 'string'
      ? error
      : error &&
          typeof error === 'object' &&
          'message' in error &&
          typeof error.message === 'string'
        ? error.message
        : '';
  if (!message) return 'Node did not provide a rejection reason.';
  return message
    .split('[]transactions.SignedTxnWithAD')[0]
    .replace(/(?:0x)?[a-fA-F0-9]{64,}|[A-Za-z0-9+/_=-]{80,}/g, '[redacted data]')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .slice(0, 1200);
}

export async function settleLeakSwap(
  params: SettleLeakSwapParams,
  secret: string,
  origin: string,
  control?: MoneroFundingControl,
): Promise<SettleLeakSwapResult> {
  validateProviderRequest('settleLeakSwap', params);
  const { action } = params;
  const claim = action === 'claim';
  const ready = action === 'ready';
  const punish = action === 'punish';
  // Only leaky claim/refund reveal the swap key share; Ready and punish never touch it on chain.
  const leaky = claim || action === 'refund';
  const disclosure = (text: string) => (leaky ? ` ${text}` : '');
  return navigator.locks.request(`leakswap-settle:${params.agreementDigest}`, async () => {
    const settings = await getNetworkSettings();
    const endpoint = settings.algorand.algod;
    const algod = new algosdk.Algodv2(endpoint.token, endpoint.server, endpoint.port);
    const appId = BigInt(params.appId);
    const agreement = await verifyAgreementApplication(params.agreementDigest, appId, secret);
    const offer = agreement.offer.payload;
    assertRoundDeadlines(offer);
    const currentDeadlineValue = async () => {
      const round = Number((await algod.status().do()).lastRound);
      if (!Number.isSafeInteger(round) || round < offer.createdRound)
        throw new Error('Current node round is unavailable.');
      return round;
    };
    const acceptance = agreement.acceptance.payload;
    const sender = claim ? acceptance.xinAlgoAddress : offer.aliAlgoAddress;
    const publicSpendKey = claim ? acceptance.xinPublicSpendKey : offer.aliPublicSpendKey;
    const assertActive = async () => {
      if (control?.signal?.aborted)
        throw new Error(
          `Settlement cancelled.${disclosure('If simulation started, treat the swap key share as disclosed to the node.')}`,
        );
      await assertConnectionAccounts(origin, params);
      if ((await deriveActiveSeedAlgoAddressAtIndex(secret, 0)).algoAddress !== sender)
        throw new Error('Only the agreed settlement party may continue.');
      if (JSON.stringify(await getNetworkSettings()) !== JSON.stringify(settings))
        throw new Error('Network settings changed during settlement.');
      const current = await currentDeadlineValue();
      if (punish ? current < offer.t1 : claim ? current >= offer.t1 : current > offer.t0) {
        throw new Error(
          punish
            ? 'Punish refund is not available before the final deadline.'
            : `Settlement deadline passed during approval.${disclosure('If simulation started, treat the swap key share as disclosed to the node.')}`,
        );
      }
    };
    await assertActive();
    const { suggested: suggestedParams } = await connectVerifiedAlgod({
      settings,
      algod,
      expectedGenesisHash: offer.algoGenesisHash,
      mismatch: 'Settlement network does not match the agreement.',
    });
    const app = await algod.getApplicationByID(appId).do();
    const aliReady = app.params?.globalState?.find(
      (entry) => new TextDecoder().decode(entry.key) === 'aliReady',
    )?.value.uint;
    if (aliReady === undefined) throw new Error('Swap readiness is unavailable.');
    const current = await currentDeadlineValue();
    if (
      claim
        ? current >= offer.t1 || (aliReady === 0n && current <= offer.t0)
        : punish
          ? current < offer.t1
          : aliReady !== 0n || current > offer.t0
    ) {
      throw new Error(
        'The requested settlement is not available at the current readiness or deadline.',
      );
    }
    const escrow = await algod.accountInformation(algosdk.getApplicationAddress(appId)).do();
    const asa = 'asset' in offer;
    let needsOptIn = false;
    let recipientReserve = 100000n;
    if ('asset' in offer) {
      const holding = escrow.assets?.find((asset) => asset.assetId === BigInt(offer.asset.id));
      if (!holding || holding.isFrozen)
        throw new Error('Escrow ASA holding is unavailable or frozen.');
    }
    if (claim || ready || (!asa && action === 'refund'))
      assertAgreementEscrowFunding(escrow, agreement);
    if ('asset' in offer && !ready) {
      const recipient = await algod
        .accountInformation(sender)
        .do()
        .catch((error: unknown) => {
          if (error && typeof error === 'object' && 'status' in error && error.status === 404)
            return { amount: 0n, minBalance: 0n, assets: [] };
          throw error;
        });
      const recipientHolding = recipient.assets?.find(
        (asset) => asset.assetId === BigInt(offer.asset.id),
      );
      if (recipientHolding?.isFrozen) throw new Error('Recipient ASA holding is frozen.');
      needsOptIn = !recipientHolding;
      const minimum = recipient.minBalance > 100000n ? recipient.minBalance : 100000n;
      recipientReserve = minimum + (needsOptIn ? 100000n : 0n) - recipient.amount;
    }
    const sponsor = agreementSponsorLogicSig(appId, agreement);
    const sponsorBalance = await algod.accountInformation(sponsor.address()).do();
    const minFee = suggestedParams.minFee;
    if (typeof minFee !== 'bigint' || minFee <= 0n)
      throw new Error('Network minimum transaction fee is unavailable.');
    const fee =
      (asa && !ready ? 12n : { ready: 2n, claim: 8n, refund: 7n, punish: 5n }[action]) * minFee;
    // Ready pays exactly minBalance + 2 * minTxnFee and leaves the sponsor its own minimum balance.
    const readyAmount = 100000n + 2n * minFee;
    const required = ready ? readyAmount + 100000n : recipientReserve + fee;
    if (asa && fee > MAX_SIGNED_FEE_MICROALGOS)
      throw new Error(
        'Network minimum fee exceeds the supported ASA settlement fee. No swap key was disclosed.',
      );
    if (sponsorBalance.amount < required) {
      const shortfall = required - sponsorBalance.amount;
      throw new Error(
        `Settlement fee sponsor is underfunded by ${shortfall} microALGO. Top up sponsor ${sponsor.address().toString()} before retrying. No swap key was disclosed by this attempt.`,
      );
    }
    if (!asa && !claim && minFee > 1000n)
      throw new Error('Network minimum fee exceeds the supported settlement fee.');
    let privateSpendKey: string | undefined;
    if (!punish) {
      const walletId = await resolveSwapWalletId(params.agreementDigest, secret);
      if (walletId === null) throw new Error('Swap key share is unavailable.');
      const material = await unlockMoneroWallet(secret, settings.monero.networkType, walletId);
      if (!material || material.publicSpendKey !== publicSpendKey)
        throw new Error('Swap spend key does not match the agreement.');
      if (leaky) privateSpendKey = material.privateSpendKey;
      else {
        const combined = computeCombinedAddressWithPrivateAndPublic(
          material.privateSpendKey,
          offer.aliPrivateViewKey,
          acceptance.xinPrivateViewKey,
          acceptance.xinPublicSpendKey,
          settings.monero.networkType,
        );
        const funding = await scanMoneroFunding(
          settings.monero,
          combined.combinedPublicSpendKey,
          combinePrivateSpendKeys(offer.aliPrivateViewKey, acceptance.xinPrivateViewKey),
          signedMoneroRestoreHeight(offer),
          control,
        );
        if (BigInt(funding.matureAtomic) < BigInt(offer.xmrAmount))
          throw new Error('Mature Monero funding is below the authenticated amount.');
      }
    }
    const buildGroup = (signature?: Uint8Array) =>
      buildContractActionGroup({
        appId,
        action,
        sender,
        sponsor,
        suggested: suggestedParams,
        fee,
        asset: 'asset' in offer ? BigInt(offer.asset.id) : undefined,
        recipientOptIn: needsOptIn,
        signature,
        readyAmount,
        appAccounts:
          asa && !ready
            ? [...new Set([SWAP_TREASURY, offer.aliAlgoAddress])].filter(
                (address) => address !== sender,
              )
            : claim
              ? [SWAP_TREASURY]
              : undefined,
      });
    const preview = buildGroup(leaky ? new Uint8Array(64) : undefined);
    const ownedIndexes = preview.slice(1).map((_, index) => index + 1);
    assertSafeSigningRequest(preview, ownedIndexes, agreement);
    for (const index of ownedIndexes)
      checkAgreementTransaction(preview[index], agreement, settings.monero.network);
    await assertActive();
    let signature: Uint8Array | undefined;
    if (privateSpendKey) {
      const scalar = hexToBytes(privateSpendKey);
      try {
        signature = leakySign(algosdk.getApplicationAddress(appId).publicKey, scalar);
      } finally {
        scalar.fill(0);
      }
    }
    try {
      const group = buildGroup(signature);
      const txId = group[group.length - 1].txID();
      const unsigned = group.slice(1).map((txn) => algosdk.encodeUnsignedTransaction(txn));
      await journalSignedAlgorandTransactions(unsigned, origin, secret);
      await assertActive();
      const sponsorBlob = algosdk.signLogicSigTransactionObject(group[0], sponsor).blob;
      const simulation = new algosdk.modelsv2.SimulateRequest({
        txnGroups: [
          new algosdk.modelsv2.SimulateRequestTransactionGroup({
            txns: [
              algosdk.decodeSignedTransaction(sponsorBlob),
              ...group.slice(1).map((txn) => new algosdk.SignedTransaction({ txn })),
            ],
          }),
        ],
        allowEmptySignatures: true,
      });
      let simulated;
      try {
        simulated = (await algod.simulateTransactions(simulation).do()).txnGroups[0];
      } catch (error) {
        console.error(
          'Settlement simulation request failed',
          { txId, appId: params.appId, action: params.action },
          error,
        );
        throw new Error(
          `Settlement simulation unavailable. Node: ${nodeRejectionDetail(error)} No Algorand transaction was signed.${disclosure('The node may have received the revealing signature.')} Reference: ${txId}`,
        );
      }
      if (!simulated || simulated.failureMessage) {
        console.error('Settlement simulation rejected', {
          txId,
          appId: params.appId,
          action: params.action,
          failureMessage: simulated?.failureMessage,
          failedAt: simulated?.failedAt,
        });
        const location = simulated?.failedAt?.length
          ? ` Failure path (zero-based): ${simulated.failedAt.join(' > ')}.`
          : '';
        throw new Error(
          `Settlement simulation rejected the group. Node: ${nodeRejectionDetail(simulated?.failureMessage)}${location} No Algorand transaction was signed.${disclosure('The node received the revealing signature.')} Reference: ${txId}`,
        );
      }
      await assertActive();
      const signed = await signRawTransactions(secret, 0, unsigned);
      await assertActive();
      try {
        await algod.sendRawTransaction([sponsorBlob, ...signed]).do();
        const confirmed = await algosdk.waitForConfirmation(algod, txId, 4);
        if (!confirmed.confirmedRound) throw new Error('Unconfirmed');
        return { txId, confirmedRound: confirmed.confirmedRound.toString() };
      } catch (error) {
        console.error(
          'Settlement submission or confirmation failed',
          { txId, appId: params.appId, action: params.action },
          error,
        );
        throw new Error(
          `Settlement submission or confirmation is uncertain. Node: ${nodeRejectionDetail(error)} Check this transaction before retrying: ${txId}.${disclosure('The swap key share has been disclosed to the node.')}`,
        );
      }
    } finally {
      signature?.fill(0);
    }
  });
}
