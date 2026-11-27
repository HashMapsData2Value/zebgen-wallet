import algosdk from 'algosdk';
import { bytesToHex } from '@noble/hashes/utils.js';
import {
  assertAgreementState,
  assertAgreementFunding,
  assertAgreementAssetFunding,
  type SwapAgreement,
} from 'leakswap-utils/dist/swapAgreement.js';
import { bytesToBase64 } from '../provider/base64.ts';
import { assertRoundDeadlines } from 'leakswap-utils/dist/swapTiming.js';

// LeakSwap's own calls cost at most 8000 microAlgos; anything near an account balance is a fee-drain attempt.
export const MAX_SIGNED_FEE_MICROALGOS = 20_000n;

// Covers setReady (102000) plus leakyClaim (108000) paired sponsor legs.
export const SPONSOR_FUNDING_MICROALGOS = 210_000n;
export const ASA_SPONSOR_FUNDING_MICROALGOS = 320_000n;
export const ASA_ESCROW_RESERVE_MICROALGOS = 200_000n;

export function agreementSponsorFunding(agreement: SwapAgreement): bigint {
  return 'asset' in agreement.offer.payload
    ? ASA_SPONSOR_FUNDING_MICROALGOS
    : SPONSOR_FUNDING_MICROALGOS;
}

export function agreementEscrowFunded(
  account: {
    amount: bigint;
    assets?: readonly { assetId: bigint; amount: bigint; isFrozen: boolean }[];
  },
  agreement: SwapAgreement,
): boolean {
  const offer = agreement.offer.payload;
  if ('asset' in offer) {
    const holding = account.assets?.find((asset) => asset.assetId === BigInt(offer.asset.id));
    if (holding?.isFrozen) throw new Error('Escrow ASA holding is frozen.');
    return Boolean(holding && holding.amount >= BigInt(offer.asset.amount));
  }
  return account.amount >= BigInt(offer.algoAmount);
}

export function assertAgreementEscrowFunding(
  account: Parameters<typeof agreementEscrowFunded>[0],
  agreement: SwapAgreement,
): void {
  if (!agreementEscrowFunded(account, agreement))
    throw new Error(
      `Escrow balance is below the authenticated ${'asset' in agreement.offer.payload ? 'ASA' : 'ALGO'} amount.`,
    );
}

// Applies to every transaction this wallet signs for a page, bound to an agreement or not.
export function assertSafeSigningRequest(
  txns: algosdk.Transaction[],
  indexesToSign: number[],
  agreement?: SwapAgreement,
): void {
  if (
    !Array.isArray(indexesToSign) ||
    new Set(indexesToSign).size !== indexesToSign.length ||
    indexesToSign.some((index) => !Number.isInteger(index) || index < 0 || index >= txns.length)
  ) {
    throw new Error('Invalid list of transactions to sign.');
  }
  for (const index of indexesToSign) {
    const txn = txns[index];
    if (
      txn.type !== algosdk.TransactionType.pay &&
      txn.type !== algosdk.TransactionType.appl &&
      !(
        txn.type === algosdk.TransactionType.axfer &&
        agreement &&
        'asset' in agreement.offer.payload
      )
    ) {
      throw new Error('Only payment and application-call transactions can be signed here.');
    }
    if (txn.rekeyTo) throw new Error('Refusing to sign a transaction that rekeys the account.');
    if (txn.payment?.closeRemainderTo)
      throw new Error('Refusing to sign a payment that closes the account.');
    if (txn.assetTransfer?.closeRemainderTo || txn.assetTransfer?.assetSender)
      throw new Error('Refusing to sign an ASA close-out or clawback.');
    if (
      txn.assetTransfer &&
      agreement &&
      'asset' in agreement.offer.payload &&
      txn.assetTransfer.assetIndex !== BigInt(agreement.offer.payload.asset.id)
    )
      throw new Error('ASA transaction does not match the authenticated asset.');
    if (txn.fee > MAX_SIGNED_FEE_MICROALGOS)
      throw new Error('Refusing to sign a transaction with an unusually high fee.');
    const onComplete = txn.applicationCall?.onComplete;
    if (
      onComplete !== undefined &&
      onComplete !== algosdk.OnApplicationComplete.NoOpOC &&
      onComplete !== algosdk.OnApplicationComplete.DeleteApplicationOC
    ) {
      throw new Error('Unsupported application call action.');
    }
  }
}

export function checkAgreementTransaction(
  txn: algosdk.Transaction,
  agreement: SwapAgreement,
  moneroNetwork: string,
): void {
  if (txn.rekeyTo || txn.payment?.closeRemainderTo)
    throw new Error('Agreement transactions cannot rekey or close accounts.');
  if (
    bytesToBase64(txn.genesisHash ?? new Uint8Array()) !== agreement.offer.payload.algoGenesisHash
  )
    throw new Error('Agreement transaction network mismatch.');
  const app = txn.applicationCall;
  if (!app || app.appIndex !== 0n) return;
  assertRoundDeadlines(agreement.offer.payload);
  const args = app.appArgs.map((bytes) => new Uint8Array(bytes));
  const offer = agreement.offer.payload;
  const asa = 'asset' in offer;
  const selector = algosdk.ABIMethod.fromSignature(
    asa
      ? 'createApplication(byte[],account,byte[],uint64,uint64,asset,uint64)void'
      : 'createApplication(byte[],account,byte[],uint64,uint64)void',
  ).getSelector();
  if (app.appArgs.length !== (asa ? 8 : 6) || bytesToHex(app.appArgs[0]) !== bytesToHex(selector))
    throw new Error('Unexpected agreement deployment method.');
  const accountIndex = Number(algosdk.ABIType.from('uint8').decode(args[2]));
  const xinAddress =
    accountIndex === 0 ? txn.sender.toString() : app.accounts[accountIndex - 1]?.toString();
  assertAgreementState(agreement, {
    deadlineUnit: 'round',
    genesisHash: bytesToBase64(txn.genesisHash!),
    moneroNetwork,
    aliAddress: txn.sender.toString(),
    xinAddress: xinAddress ?? '',
    aliPublicSpendKey: bytesToHex(
      Uint8Array.from(algosdk.ABIType.from('byte[]').decode(args[1]) as number[]),
    ),
    xinPublicSpendKey: bytesToHex(
      Uint8Array.from(algosdk.ABIType.from('byte[]').decode(args[3]) as number[]),
    ),
    t0: Number(algosdk.ABIType.from('uint64').decode(args[4])),
    t1: Number(algosdk.ABIType.from('uint64').decode(args[5])),
    ...(asa
      ? {
          contract: 'asa' as const,
          asset: {
            id:
              app.foreignAssets[
                Number(algosdk.ABIType.from('uint8').decode(args[6]))
              ]?.toString() ?? '',
            amount: algosdk.ABIType.from('uint64').decode(args[7]).toString(),
            decimals: offer.asset.decimals,
          },
        }
      : {}),
  });
}

export function checkAgreementEscrowPayment(
  txn: algosdk.Transaction,
  agreement: SwapAgreement,
  appId: bigint,
): void {
  if (
    txn.sender.toString() !== agreement.offer.payload.aliAlgoAddress ||
    txn.payment?.receiver.toString() !== algosdk.getApplicationAddress(appId).toString()
  )
    throw new Error('Agreement escrow payment identity mismatch.');
  if ('asset' in agreement.offer.payload) {
    if (txn.payment.amount !== ASA_ESCROW_RESERVE_MICROALGOS)
      throw new Error('ASA escrow reserve must equal 0.2 ALGO.');
  } else assertAgreementFunding(agreement, txn.payment.amount);
}

export function checkAgreementAssetTransfer(
  txn: algosdk.Transaction,
  agreement: SwapAgreement,
  appId: bigint,
): void {
  const transfer = txn.assetTransfer;
  if (
    !transfer ||
    txn.rekeyTo ||
    transfer.closeRemainderTo ||
    transfer.assetSender ||
    txn.sender.toString() !== agreement.offer.payload.aliAlgoAddress ||
    transfer.receiver.toString() !== algosdk.getApplicationAddress(appId).toString()
  )
    throw new Error('Unexpected agreement ASA funding transfer.');
  assertAgreementAssetFunding(agreement, transfer.assetIndex, transfer.amount);
}

export function checkAgreementSponsorPayment(
  txn: algosdk.Transaction,
  agreement: SwapAgreement,
  sponsor: string,
): void {
  if (
    txn.sender.toString() !== agreement.offer.payload.aliAlgoAddress ||
    txn.payment?.amount !== agreementSponsorFunding(agreement) ||
    txn.payment.receiver.toString() !== sponsor
  )
    throw new Error('Unexpected agreement sponsor funding.');
}

// Offers without a signed Monero restore height cannot be scanned safely.
export function signedMoneroRestoreHeight(offer: { moneroRestoreHeight?: number }): number {
  if (offer.moneroRestoreHeight === undefined)
    throw new Error('The signed offer has no Monero restore height.');
  return offer.moneroRestoreHeight;
}
