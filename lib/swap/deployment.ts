import algosdk from 'algosdk';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  bitcoinOfferDigest,
  verifyBitcoinSwapAgreement,
  type BitcoinSwapAgreement,
} from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import { offerDigest } from 'leakswap-utils/dist/swapHandshake.js';
import type { SwapAgreement } from 'leakswap-utils/dist/swapAgreement.js';
import {
  assertRoundDeadlines,
  MIN_CLAIM_WINDOW_ROUNDS,
  MIN_DEPOSIT_WINDOW_ROUNDS,
} from 'leakswap-utils/dist/swapTiming.js';
import { bitcoinContractArtifact } from '../bitcoin/deployment.ts';
import moneroArtifact from '../contracts/LeakSwap.arc56.json' with { type: 'json' };
import moneroAsaArtifact from '../contracts/AsaLeakSwap.json' with { type: 'json' };

// Everything the escrow creation needs from a signed agreement, independent of the curve family.
export interface SwapDeployTerms {
  digest: string;
  journalPrefix: string;
  genesisHash: string;
  ali: string;
  xin: string;
  aliPublicKey: string;
  xinPublicKey: string;
  t0: number;
  t1: number;
  createdRound: number;
  /** The creation must be submitted before this round. */
  fundingDeadline: number;
  feeUnits: bigint;
  asset?: { id: string; amount: string; decimals: number };
  algoAmount?: string;
  chain: {
    name: 'Monero' | 'Bitcoin';
    symbol: 'XMR' | 'BTC';
    network: string;
    amount: string;
    decimals: number;
    confirmations?: number;
  };
  artifact: {
    approval: string;
    clear: string;
    globalInts: number;
    globalBytes: number;
    extraPages: number;
  };
}

export function bitcoinDeployTerms(agreement: BitcoinSwapAgreement): SwapDeployTerms {
  verifyBitcoinSwapAgreement(agreement);
  const offer = agreement.offer.payload;
  const contract = bitcoinContractArtifact(offer.escrow.contract);
  return {
    digest: bitcoinOfferDigest(offer),
    journalPrefix: 'leakswapBitcoinDeployment',
    genesisHash: offer.algoGenesisHash,
    ali: offer.aliAlgoAddress,
    xin: agreement.acceptance.payload.xinAlgoAddress,
    aliPublicKey: offer.aliPublicKey,
    xinPublicKey: agreement.acceptance.payload.xinPublicKey,
    t0: offer.t0,
    t1: offer.t1,
    createdRound: offer.createdRound,
    fundingDeadline: offer.t0 - offer.policy.fundingSafetyRounds,
    feeUnits: 8n,
    ...(offer.escrow.contract === 'asa-secp256k1'
      ? { asset: offer.escrow.asset }
      : { algoAmount: offer.escrow.amount }),
    chain: {
      name: 'Bitcoin',
      symbol: 'BTC',
      network: offer.bitcoin.network,
      amount: offer.satoshis,
      decimals: 8,
      confirmations: offer.policy.confirmations,
    },
    artifact: {
      approval: contract.approvalProgram,
      clear: contract.clearProgram,
      globalInts: contract.globalInts,
      globalBytes: contract.globalBytes,
      extraPages: contract.extraPages,
    },
  };
}

export async function moneroDeployTerms(agreement: SwapAgreement): Promise<SwapDeployTerms> {
  const offer = agreement.offer.payload;
  assertRoundDeadlines(offer);
  if (offer.t1 - offer.t0 < MIN_CLAIM_WINDOW_ROUNDS)
    throw new Error('The agreed ALGO claim window is shorter than 60 minutes.');
  const contract = 'asset' in offer ? moneroAsaArtifact : moneroArtifact;
  const schema = 'schema' in contract ? contract.schema : contract.state.schema;
  const size = decode(contract.byteCode.approval).length + decode(contract.byteCode.clear).length;
  return {
    digest: await offerDigest(offer),
    journalPrefix: 'leakswapDeployment',
    genesisHash: offer.algoGenesisHash,
    ali: offer.aliAlgoAddress,
    xin: agreement.acceptance.payload.xinAlgoAddress,
    aliPublicKey: offer.aliPublicSpendKey,
    xinPublicKey: agreement.acceptance.payload.xinPublicSpendKey,
    t0: offer.t0,
    t1: offer.t1,
    createdRound: offer.createdRound,
    fundingDeadline: offer.t0 - MIN_DEPOSIT_WINDOW_ROUNDS + 1,
    feeUnits: 1n,
    ...('asset' in offer ? { asset: offer.asset } : { algoAmount: offer.algoAmount }),
    chain: {
      name: 'Monero',
      symbol: 'XMR',
      network: offer.moneroNetwork,
      amount: offer.xmrAmount,
      decimals: 12,
    },
    artifact: {
      approval: contract.byteCode.approval,
      clear: contract.byteCode.clear,
      globalInts: schema.global.ints,
      globalBytes: schema.global.bytes,
      extraPages: Math.max(0, Math.ceil(size / 2048) - 1),
    },
  };
}

export function deploymentCreatorReserve(artifact: SwapDeployTerms['artifact']): bigint {
  return (
    100_000n * (1n + BigInt(artifact.extraPages)) +
    28_500n * BigInt(artifact.globalInts) +
    50_000n * BigInt(artifact.globalBytes)
  );
}

export function assertDeploymentResources(
  terms: SwapDeployTerms,
  fee: bigint,
  account: Pick<algosdk.modelsv2.Account, 'amount' | 'minBalance' | 'assets'>,
  asset?: algosdk.modelsv2.Asset,
): void {
  if (account.amount < account.minBalance + fee + deploymentCreatorReserve(terms.artifact))
    throw new Error('Insufficient ALGO for deployment fee and creator minimum balance.');
  if (terms.asset) {
    const assetId = BigInt(terms.asset.id);
    const holding = account.assets?.find((entry) => entry.assetId === assetId);
    if (
      !asset ||
      asset.index !== assetId ||
      !asset.params ||
      asset.params.decimals !== terms.asset.decimals ||
      asset.params.decimals !== 6 ||
      asset.params.defaultFrozen ||
      !holding ||
      holding.isFrozen ||
      holding.amount < BigInt(terms.asset.amount)
    )
      throw new Error('Agreed ASA parameters or holder balance are unavailable or frozen.');
  }
}

const decode = (value: string) =>
  Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
const publicKey = (value: string) =>
  Uint8Array.from(value.match(/../g)!, (byte) => parseInt(byte, 16));
const equal = (left: Uint8Array, right: Uint8Array) =>
  left.length === right.length && left.every((byte, index) => byte === right[index]);

export const MAX_DEPLOYMENT_FEE = 1_000_000n;

export interface DeploymentJournal {
  version: 1;
  agreementDigest: string;
  algoGenesisHash: string;
  algoAddress: string;
  origin: string;
  unsigned: string;
  signed?: string;
}

export const deploymentJournalKey = (terms: SwapDeployTerms) =>
  `${terms.journalPrefix}:${terms.genesisHash}:${terms.digest}`;

export function assertDeploymentJournal(
  record: DeploymentJournal,
  terms: SwapDeployTerms,
  origin: string,
  maxFee: bigint,
): algosdk.Transaction {
  if (
    !record ||
    record.version !== 1 ||
    Object.keys(record).sort().join(',') !==
      (record.signed === undefined
        ? 'agreementDigest,algoAddress,algoGenesisHash,origin,unsigned,version'
        : 'agreementDigest,algoAddress,algoGenesisHash,origin,signed,unsigned,version') ||
    typeof record.unsigned !== 'string' ||
    record.unsigned.length > 20000 ||
    (record.signed !== undefined &&
      (typeof record.signed !== 'string' || record.signed.length > 20000)) ||
    record.agreementDigest !== terms.digest ||
    record.algoGenesisHash !== terms.genesisHash ||
    record.algoAddress !== terms.ali ||
    record.origin !== origin
  )
    throw new Error('Deployment journal does not match the accepted agreement and origin.');
  const transaction = algosdk.decodeUnsignedTransaction(decode(record.unsigned));
  assertDeploymentTransaction(transaction, terms, maxFee);
  if (record.signed) {
    const signed = algosdk.decodeSignedTransaction(decode(record.signed));
    if (
      signed.txn.txID() !== transaction.txID() ||
      signed.sgnr ||
      signed.msig ||
      signed.lsig ||
      !signed.sig ||
      !ed25519.verify(signed.sig, transaction.bytesToSign(), transaction.sender.publicKey)
    )
      throw new Error('Signed deployment journal does not match the reserved transaction.');
  }
  return transaction;
}

export function buildSwapDeployment(
  terms: SwapDeployTerms,
  suggestedParams: algosdk.SuggestedParams,
  currentRound: number,
  maxFee: bigint,
): algosdk.Transaction {
  if (
    !Number.isSafeInteger(currentRound) ||
    currentRound < terms.createdRound ||
    currentRound >= terms.fundingDeadline
  )
    throw new Error('Insufficient remaining swap funding safety window.');
  if (
    !suggestedParams.genesisHash ||
    !equal(suggestedParams.genesisHash, decode(terms.genesisHash))
  )
    throw new Error('Swap deployment network does not match the agreement.');
  const minFee = BigInt(suggestedParams.minFee);
  const fee = minFee * terms.feeUnits;
  if (minFee <= 0n || maxFee <= 0n || maxFee > MAX_DEPLOYMENT_FEE || fee > maxFee)
    throw new Error('Swap deployment exceeds the approved fee limit.');
  const composer = new algosdk.AtomicTransactionComposer();
  composer.addMethodCall({
    appID: 0n,
    sender: terms.ali,
    signer: algosdk.makeEmptyTransactionSigner(),
    method: algosdk.ABIMethod.fromSignature(
      terms.asset
        ? 'createApplication(byte[],account,byte[],uint64,uint64,asset,uint64)void'
        : 'createApplication(byte[],account,byte[],uint64,uint64)void',
    ),
    methodArgs: [
      publicKey(terms.aliPublicKey),
      terms.xin,
      publicKey(terms.xinPublicKey),
      BigInt(terms.t0),
      BigInt(terms.t1),
      ...(terms.asset ? [BigInt(terms.asset.id), BigInt(terms.asset.amount)] : []),
    ],
    approvalProgram: decode(terms.artifact.approval),
    clearProgram: decode(terms.artifact.clear),
    numGlobalInts: terms.artifact.globalInts,
    numGlobalByteSlices: terms.artifact.globalBytes,
    numLocalInts: 0,
    numLocalByteSlices: 0,
    extraPages: terms.artifact.extraPages,
    suggestedParams: {
      ...suggestedParams,
      flatFee: true,
      fee,
      firstValid: currentRound,
      lastValid: Math.min(currentRound + 20, terms.fundingDeadline),
    },
  });
  const group = composer.buildGroup();
  if (group.length !== 1) throw new Error('Unexpected swap deployment transaction group.');
  return group[0].txn;
}

export function assertDeploymentTransaction(
  transaction: algosdk.Transaction,
  terms: SwapDeployTerms,
  maxFee: bigint,
): void {
  if (transaction.fee % terms.feeUnits !== 0n) throw new Error('Invalid swap deployment fee.');
  const expected = buildSwapDeployment(
    terms,
    {
      minFee: transaction.fee / terms.feeUnits,
      fee: 0n,
      firstValid: transaction.firstValid,
      lastValid: transaction.lastValid,
      genesisHash: transaction.genesisHash,
      genesisID: transaction.genesisID,
    },
    Number(transaction.firstValid),
    maxFee,
  );
  if (
    !equal(
      algosdk.encodeUnsignedTransaction(transaction),
      algosdk.encodeUnsignedTransaction(expected),
    )
  )
    throw new Error('Swap deployment transaction does not match the signed agreement.');
}

// Swap escrows are only ever created through deploySwap, never through generic signing.
export function rejectGenericDeployment(value: unknown): void {
  const txns = (value as { txns?: unknown } | null)?.txns;
  if (!Array.isArray(txns)) return;
  for (const encoded of txns) {
    if (typeof encoded !== 'string' || encoded.length > 100_000)
      throw new Error('Invalid Algorand transaction.');
    if (algosdk.decodeUnsignedTransaction(decode(encoded)).applicationCall?.appIndex === 0n)
      throw new Error('Swap deployment requires deploySwap and its wallet-owned agreement review.');
  }
}
