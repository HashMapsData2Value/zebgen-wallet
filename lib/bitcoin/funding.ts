import algosdk from 'algosdk';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  verifyBitcoinSwapAgreement,
  bitcoinOfferDigest,
  type BitcoinSwapAgreement,
} from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import { bitcoinContractArtifact } from './deployment.ts';
import { bytesToBase64, base64ToBytes } from '../provider/base64.ts';

export type BitcoinFundingPhase = 'initialize' | 'fund';

export interface BitcoinFundingJournal {
  version: 1;
  agreementDigest: string;
  algoGenesisHash: string;
  algoAddress: string;
  origin: string;
  appId: string;
  deploymentTxId: string;
  unsigned: string[];
  signed?: string[];
}

export function assertBitcoinFundingJournal(
  record: BitcoinFundingJournal,
  agreement: BitcoinSwapAgreement,
  origin: string,
  appId: bigint,
  deploymentTxId: string,
  maxFee: bigint,
  phase: BitcoinFundingPhase = 'fund',
): algosdk.Transaction[] {
  if (
    !record ||
    record.version !== 1 ||
    Object.keys(record).sort().join(',') !==
      (record.signed === undefined
        ? 'agreementDigest,algoAddress,algoGenesisHash,appId,deploymentTxId,origin,unsigned,version'
        : 'agreementDigest,algoAddress,algoGenesisHash,appId,deploymentTxId,origin,signed,unsigned,version') ||
    record.agreementDigest !== bitcoinOfferDigest(agreement.offer.payload) ||
    record.algoGenesisHash !== agreement.offer.payload.algoGenesisHash ||
    record.algoAddress !== agreement.offer.payload.aliAlgoAddress ||
    record.origin !== origin ||
    record.appId !== appId.toString() ||
    record.deploymentTxId !== deploymentTxId ||
    !/^[A-Z2-7]{52}$/.test(deploymentTxId) ||
    !Array.isArray(record.unsigned) ||
    record.unsigned.length !== 2 ||
    record.unsigned.some((value) => typeof value !== 'string' || value.length > 20000) ||
    (record.signed !== undefined &&
      (!Array.isArray(record.signed) ||
        record.signed.length !== 2 ||
        record.signed.some((value) => typeof value !== 'string' || value.length > 20000)))
  )
    throw new Error(
      'Bitcoin funding journal does not match the accepted agreement and deployment.',
    );
  const transactions = record.unsigned.map((value) =>
    algosdk.decodeUnsignedTransaction(base64ToBytes(value)),
  );
  assertBitcoinSwapFunding(transactions, agreement, appId, maxFee, phase);
  record.signed?.forEach((value, index) => {
    const signed = algosdk.decodeSignedTransaction(base64ToBytes(value));
    const transaction = transactions[index];
    if (
      signed.txn.txID() !== transaction.txID() ||
      signed.sgnr ||
      signed.msig ||
      signed.lsig ||
      !signed.sig ||
      !ed25519.verify(signed.sig, transaction.bytesToSign(), transaction.sender.publicKey)
    )
      throw new Error('Signed Bitcoin funding does not match the reserved transaction group.');
  });
  return transactions;
}

export function bitcoinSwapSponsor(
  appId: bigint,
  agreement: BitcoinSwapAgreement,
): algosdk.LogicSigAccount {
  if (appId <= 0n || appId > 0xffffffffffffffffn)
    throw new Error('Invalid Bitcoin escrow application ID.');
  const encoded: number[] = [];
  let remaining = appId;
  do {
    const byte = Number(remaining & 127n);
    remaining >>= 7n;
    encoded.push(byte | (remaining ? 128 : 0));
  } while (remaining);
  const artifact = bitcoinContractArtifact(agreement.offer.payload.escrow.contract);
  const parts = artifact.sponsor.parts.map((part) =>
    (part.match(/../g) ?? []).map((byte) => parseInt(byte, 16)),
  );
  return new algosdk.LogicSigAccount(
    Uint8Array.from([
      ...parts[0],
      ...encoded,
      ...parts[1],
      ...algosdk.decodeAddress(agreement.offer.payload.aliAlgoAddress).publicKey,
      ...parts[2],
      ...algosdk.decodeAddress(agreement.acceptance.payload.xinAlgoAddress).publicKey,
      ...parts[3],
    ]),
  );
}

export function buildBitcoinSwapFunding(
  agreement: BitcoinSwapAgreement,
  appId: bigint,
  suggested: algosdk.SuggestedParams,
  currentRound: number,
  maxFee: bigint,
  phase: BitcoinFundingPhase = 'fund',
): algosdk.Transaction[] {
  verifyBitcoinSwapAgreement(agreement);
  const offer = agreement.offer.payload;
  if (
    !['initialize', 'fund'].includes(phase) ||
    (phase === 'initialize' && offer.escrow.contract !== 'asa-secp256k1')
  )
    throw new Error('Invalid Bitcoin escrow funding phase.');
  const sponsorAddress = bitcoinSwapSponsor(appId, agreement).address().toString();
  if (
    !Number.isSafeInteger(currentRound) ||
    currentRound < offer.createdRound ||
    offer.t0 - currentRound <= offer.policy.fundingSafetyRounds
  )
    throw new Error('Insufficient remaining Bitcoin funding safety window.');
  if (!suggested.genesisHash || bytesToBase64(suggested.genesisHash) !== offer.algoGenesisHash)
    throw new Error('Bitcoin escrow funding network does not match the agreement.');
  const fee = BigInt(suggested.minFee);
  if (
    fee <= 0n ||
    maxFee <= 0n ||
    maxFee > 1_000_000n ||
    fee * (phase === 'initialize' ? 3n : 2n) > maxFee
  )
    throw new Error('Bitcoin escrow funding exceeds the approved fee limit.');
  const parameters = {
    ...suggested,
    fee,
    flatFee: true,
    firstValid: currentRound,
    lastValid: Math.min(currentRound + 20, offer.t0 - offer.policy.fundingSafetyRounds),
  };
  if (phase === 'initialize') {
    const composer = new algosdk.AtomicTransactionComposer();
    composer.addMethodCall({
      appID: appId,
      sender: offer.aliAlgoAddress,
      signer: algosdk.makeEmptyTransactionSigner(),
      method: algosdk.ABIMethod.fromSignature('initializeEscrow(pay)void'),
      methodArgs: [
        {
          txn: algosdk.makePaymentTxnWithSuggestedParamsFromObject({
            sender: offer.aliAlgoAddress,
            receiver: algosdk.getApplicationAddress(appId),
            amount: 200_000n,
            suggestedParams: parameters,
          }),
          signer: algosdk.makeEmptyTransactionSigner(),
        },
      ],
      appForeignAssets:
        offer.escrow.contract === 'asa-secp256k1' ? [BigInt(offer.escrow.asset.id)] : [],
      suggestedParams: { ...parameters, fee: fee * 2n },
    });
    return composer.buildGroup().map((entry) => entry.txn);
  }
  if (offer.escrow.contract === 'asa-secp256k1') {
    return algosdk.assignGroupID([
      algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
        sender: offer.aliAlgoAddress,
        receiver: algosdk.getApplicationAddress(appId),
        assetIndex: BigInt(offer.escrow.asset.id),
        amount: BigInt(offer.escrow.asset.amount),
        suggestedParams: parameters,
      }),
      algosdk.makePaymentTxnWithSuggestedParamsFromObject({
        sender: offer.aliAlgoAddress,
        receiver: sponsorAddress,
        amount: 200_000n + fee * 10n,
        suggestedParams: parameters,
      }),
    ]);
  }
  const payments = [
    { receiver: algosdk.getApplicationAddress(appId), amount: BigInt(offer.escrow.amount) },
    { receiver: sponsorAddress, amount: 200_000n + fee * 10n },
  ].map((payment) =>
    algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender: offer.aliAlgoAddress,
      ...payment,
      suggestedParams: parameters,
    }),
  );
  return algosdk.assignGroupID(payments);
}

export function assertBitcoinSwapFunding(
  transactions: algosdk.Transaction[],
  agreement: BitcoinSwapAgreement,
  appId: bigint,
  maxFee: bigint,
  phase: BitcoinFundingPhase = 'fund',
): void {
  if (transactions.length !== 2) throw new Error('Invalid Bitcoin escrow funding group.');
  const first = transactions[0];
  const expected = buildBitcoinSwapFunding(
    agreement,
    appId,
    {
      minFee: first.fee,
      fee: 0n,
      firstValid: first.firstValid,
      lastValid: first.lastValid,
      genesisHash: first.genesisHash,
      genesisID: first.genesisID,
    },
    Number(first.firstValid),
    maxFee,
    phase,
  );
  if (transactions.some((transaction, index) => transaction.txID() !== expected[index].txID()))
    throw new Error('Bitcoin escrow funding does not match the agreed atomic payments.');
}
