import algosdk from 'algosdk';
import { hexToBytes } from '@noble/hashes/utils.js';
import { getNetworkSettings } from '../network/networkStore';
import { verifyAlgorandGenesis } from '../network/chainIdentity';
import { bytesToBase64 } from '../provider/base64';
import { validateProviderRequest } from '../provider/fundingValidation';
import { assertConnectionAccounts } from '../provider/connectionApproval';
import { deriveActiveSeedAlgoAddressAtIndex, signRawTransactions } from './algoWallet';
import { resolveSwapWalletId } from './swapHandshakeVault';
import { unlockMoneroWallet } from './moneroVault';
import { verifyAgreementApplication, journalSignedAlgorandTransactions } from './swapRecordVault';
import { agreementSponsorLogicSig } from './swapAgreementArtifact';
import {
  assertSafeSigningRequest,
  checkAgreementTransaction,
  assertAgreementEscrowFunding,
  MAX_SIGNED_FEE_MICROALGOS,
} from './swapAgreementTransactions';
import { leakySign } from './leakySign';
import { assertRoundDeadlines } from 'leakswap-utils/dist/swapTiming.js';

export interface SettleLeakSwapParams {
  agreementDigest: string;
  appId: string;
  action: 'claim' | 'refund';
}

export interface SettleLeakSwapResult {
  txId: string;
  confirmedRound: string;
}

const TREASURY = 'KMRBWAK47LNYSDWH2FW3Q7BLZFXKHXURZG3SVUONHBHG5MPBNB2PIZKZBA';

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
  signal?: AbortSignal,
): Promise<SettleLeakSwapResult> {
  validateProviderRequest('settleLeakSwap', params);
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
    const claim = params.action === 'claim';
    const sender = claim ? acceptance.xinAlgoAddress : offer.aliAlgoAddress;
    const publicSpendKey = claim ? acceptance.xinPublicSpendKey : offer.aliPublicSpendKey;
    const assertActive = async () => {
      if (signal?.aborted)
        throw new Error(
          'Settlement cancelled. If simulation started, treat the swap key share as disclosed to the node.',
        );
      await assertConnectionAccounts(origin, params);
      if ((await deriveActiveSeedAlgoAddressAtIndex(secret, 0)).algoAddress !== sender)
        throw new Error('Only the agreed settlement party may continue.');
      if (JSON.stringify(await getNetworkSettings()) !== JSON.stringify(settings))
        throw new Error('Network settings changed during settlement.');
      const current = await currentDeadlineValue();
      if (claim ? current >= offer.t1 : current > offer.t0) {
        throw new Error(
          'Settlement deadline passed during approval. If simulation started, treat the swap key share as disclosed to the node.',
        );
      }
    };
    await assertActive();
    const suggestedParams = await algod.getTransactionParams().do();
    verifyAlgorandGenesis(
      settings.algorand.network,
      suggestedParams.genesisID ?? '',
      endpoint.server,
    );
    if (
      !suggestedParams.genesisHash ||
      bytesToBase64(suggestedParams.genesisHash) !== offer.algoGenesisHash
    )
      throw new Error('Settlement network does not match the agreement.');
    const app = await algod.getApplicationByID(appId).do();
    const ready = app.params?.globalState?.find(
      (entry) => new TextDecoder().decode(entry.key) === 'aliReady',
    )?.value.uint;
    if (ready === undefined) throw new Error('Swap readiness is unavailable.');
    const current = await currentDeadlineValue();
    if (
      claim
        ? current >= offer.t1 || (ready === 0n && current <= offer.t0)
        : ready !== 0n || current > offer.t0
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
      if (claim) assertAgreementEscrowFunding(escrow, agreement);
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
    } else assertAgreementEscrowFunding(escrow, agreement);
    const sponsor = agreementSponsorLogicSig(appId, agreement);
    const sponsorBalance = await algod.accountInformation(sponsor.address()).do();
    const minFee = suggestedParams.minFee;
    if (typeof minFee !== 'bigint' || minFee <= 0n)
      throw new Error('Network minimum transaction fee is unavailable.');
    const fee = (asa ? 12n : claim ? 8n : 7n) * minFee;
    if (asa && fee > MAX_SIGNED_FEE_MICROALGOS)
      throw new Error(
        'Network minimum fee exceeds the supported ASA settlement fee. No swap key was disclosed.',
      );
    if (sponsorBalance.amount < recipientReserve + fee) {
      const shortfall = recipientReserve + fee - sponsorBalance.amount;
      throw new Error(
        `Settlement fee sponsor is underfunded by ${shortfall} microALGO. Top up sponsor ${sponsor.address().toString()} before retrying. No swap key was disclosed by this attempt.`,
      );
    }
    if (!asa && !claim && minFee > 1000n)
      throw new Error('Network minimum fee exceeds the supported settlement fee.');
    const walletId = await resolveSwapWalletId(params.agreementDigest, secret);
    if (walletId === null) throw new Error('Swap key share is unavailable.');
    const material = await unlockMoneroWallet(secret, settings.monero.networkType, walletId);
    if (!material || material.publicSpendKey !== publicSpendKey)
      throw new Error('Swap spend key does not match the agreement.');
    const buildGroup = (signature: Uint8Array) => {
      const composer = new algosdk.AtomicTransactionComposer();
      const sponsorPayment = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
        sender: sponsor.address(),
        receiver: sender,
        amount: 0n,
        closeRemainderTo: sender,
        suggestedParams: { ...suggestedParams, flatFee: true, fee: 0n },
      });
      if ('asset' in offer) {
        composer.addTransaction({ txn: sponsorPayment, signer: async () => [] });
        if (needsOptIn)
          composer.addTransaction({
            txn: algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
              sender,
              receiver: sender,
              amount: 0n,
              assetIndex: BigInt(offer.asset.id),
              suggestedParams: { ...suggestedParams, flatFee: true, fee: 0n },
            }),
            signer: async () => [],
          });
      }
      composer.addMethodCall({
        appID: appId,
        sender,
        onComplete: algosdk.OnApplicationComplete.DeleteApplicationOC,
        method: algosdk.ABIMethod.fromSignature(
          asa
            ? claim
              ? 'leakyClaim(byte[])void'
              : 'leakyRefund(byte[])void'
            : claim
              ? 'leakyClaim(byte[],pay)void'
              : 'leakyRefund(byte[],pay)void',
        ),
        methodArgs: asa
          ? [signature]
          : [signature, { txn: sponsorPayment, signer: async () => [] }],
        appAccounts: asa
          ? [...new Set([TREASURY, offer.aliAlgoAddress])].filter((address) => address !== sender)
          : claim
            ? [TREASURY]
            : undefined,
        appForeignAssets: 'asset' in offer ? [BigInt(offer.asset.id)] : undefined,
        suggestedParams: { ...suggestedParams, flatFee: true, fee },
        signer: async () => [],
      });
      return composer.buildGroup().map((entry) => entry.txn);
    };
    const preview = buildGroup(new Uint8Array(64));
    const ownedIndexes = preview.slice(1).map((_, index) => index + 1);
    assertSafeSigningRequest(preview, ownedIndexes, agreement);
    for (const index of ownedIndexes)
      checkAgreementTransaction(preview[index], agreement, settings.monero.network);
    await assertActive();
    const scalar = hexToBytes(material.privateSpendKey);
    let signature: Uint8Array;
    try {
      signature = leakySign(algosdk.getApplicationAddress(appId).publicKey, scalar);
    } finally {
      scalar.fill(0);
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
          `Settlement simulation unavailable. Node: ${nodeRejectionDetail(error)} No Algorand transaction was signed. The node may have received the revealing signature. Reference: ${txId}`,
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
          `Settlement simulation rejected the group. Node: ${nodeRejectionDetail(simulated?.failureMessage)}${location} No Algorand transaction was signed. The node received the revealing signature. Reference: ${txId}`,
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
          `Settlement submission or confirmation is uncertain. Node: ${nodeRejectionDetail(error)} Check this transaction before retrying: ${txId}. The swap key share has been disclosed to the node.`,
        );
      }
    } finally {
      signature.fill(0);
    }
  });
}
