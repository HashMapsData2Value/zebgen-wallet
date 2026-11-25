import algosdk from 'algosdk';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  bitcoinOfferDigest,
  verifyBitcoinSwapAgreement,
  type BitcoinSwapAgreement,
} from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import artifact from './contracts/NativeLeakSwap.json' with { type: 'json' };
import asaArtifact from './contracts/AsaLeakSwap.json' with { type: 'json' };

export function bitcoinContractArtifact(
  contract: BitcoinSwapAgreement['offer']['payload']['escrow']['contract'],
) {
  if (contract === 'algo-secp256k1') return artifact;
  if (contract === 'asa-secp256k1') return asaArtifact;
  throw new Error('Unsupported Bitcoin escrow contract.');
}

export function bitcoinDeploymentCreatorReserve(
  contract: BitcoinSwapAgreement['offer']['payload']['escrow']['contract'],
): bigint {
  const pinned = bitcoinContractArtifact(contract);
  return (
    100_000n * (1n + BigInt(pinned.extraPages)) +
    28_500n * BigInt(pinned.globalInts) +
    50_000n * BigInt(pinned.globalBytes)
  );
}

export function assertBitcoinDeploymentResources(
  agreement: BitcoinSwapAgreement,
  fee: bigint,
  account: Pick<algosdk.modelsv2.Account, 'amount' | 'minBalance' | 'assets'>,
  asset?: algosdk.modelsv2.Asset,
): void {
  const terms = agreement.offer.payload.escrow;
  if (account.amount < account.minBalance + fee + bitcoinDeploymentCreatorReserve(terms.contract))
    throw new Error('Insufficient ALGO for deployment fee and creator minimum balance.');
  if (terms.contract === 'asa-secp256k1') {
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

export const MAX_BITCOIN_DEPLOYMENT_FEE = 1_000_000n;

export interface BitcoinDeploymentJournal {
  version: 1;
  agreementDigest: string;
  algoGenesisHash: string;
  algoAddress: string;
  origin: string;
  unsigned: string;
  signed?: string;
}

export function assertBitcoinDeploymentJournal(
  record: BitcoinDeploymentJournal,
  agreement: BitcoinSwapAgreement,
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
    record.agreementDigest !== bitcoinOfferDigest(agreement.offer.payload) ||
    record.algoGenesisHash !== agreement.offer.payload.algoGenesisHash ||
    record.algoAddress !== agreement.offer.payload.aliAlgoAddress ||
    record.origin !== origin
  )
    throw new Error('Bitcoin deployment journal does not match the accepted agreement and origin.');
  const transaction = algosdk.decodeUnsignedTransaction(decode(record.unsigned));
  assertBitcoinDeploymentTransaction(transaction, agreement, maxFee);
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
      throw new Error('Signed Bitcoin deployment journal does not match the reserved transaction.');
  }
  return transaction;
}

export function buildBitcoinSwapDeployment(
  agreement: BitcoinSwapAgreement,
  suggestedParams: algosdk.SuggestedParams,
  currentRound: number,
  maxFee: bigint,
): algosdk.Transaction {
  verifyBitcoinSwapAgreement(agreement);
  const offer = agreement.offer.payload;
  const contract = bitcoinContractArtifact(offer.escrow.contract);
  if (
    !Number.isSafeInteger(currentRound) ||
    currentRound < offer.createdRound ||
    offer.t0 - currentRound <= offer.policy.fundingSafetyRounds
  )
    throw new Error('Insufficient remaining Bitcoin funding safety window.');
  if (
    !suggestedParams.genesisHash ||
    !equal(suggestedParams.genesisHash, decode(offer.algoGenesisHash))
  )
    throw new Error('Bitcoin swap deployment network does not match the agreement.');
  const minFee = BigInt(suggestedParams.minFee);
  const fee = minFee * 8n;
  if (minFee <= 0n || maxFee <= 0n || maxFee > MAX_BITCOIN_DEPLOYMENT_FEE || fee > maxFee)
    throw new Error('Bitcoin swap deployment exceeds the approved fee limit.');
  const composer = new algosdk.AtomicTransactionComposer();
  composer.addMethodCall({
    appID: 0n,
    sender: offer.aliAlgoAddress,
    signer: algosdk.makeEmptyTransactionSigner(),
    method: algosdk.ABIMethod.fromSignature(
      offer.escrow.contract === 'asa-secp256k1'
        ? 'createApplication(byte[],account,byte[],uint64,uint64,asset,uint64)void'
        : 'createApplication(byte[],account,byte[],uint64,uint64)void',
    ),
    methodArgs: [
      publicKey(offer.aliPublicKey),
      agreement.acceptance.payload.xinAlgoAddress,
      publicKey(agreement.acceptance.payload.xinPublicKey),
      BigInt(offer.t0),
      BigInt(offer.t1),
      ...(offer.escrow.contract === 'asa-secp256k1'
        ? [BigInt(offer.escrow.asset.id), BigInt(offer.escrow.asset.amount)]
        : []),
    ],
    approvalProgram: decode(contract.approvalProgram),
    clearProgram: decode(contract.clearProgram),
    numGlobalInts: contract.globalInts,
    numGlobalByteSlices: contract.globalBytes,
    numLocalInts: 0,
    numLocalByteSlices: 0,
    extraPages: contract.extraPages,
    suggestedParams: {
      ...suggestedParams,
      flatFee: true,
      fee,
      firstValid: currentRound,
      lastValid: Math.min(currentRound + 20, offer.t0 - offer.policy.fundingSafetyRounds),
    },
  });
  const group = composer.buildGroup();
  if (group.length !== 1) throw new Error('Unexpected Bitcoin deployment transaction group.');
  return group[0].txn;
}

export function assertBitcoinDeploymentTransaction(
  transaction: algosdk.Transaction,
  agreement: BitcoinSwapAgreement,
  maxFee: bigint,
): void {
  if (transaction.fee % 8n !== 0n) throw new Error('Invalid Bitcoin deployment fee.');
  const expected = buildBitcoinSwapDeployment(
    agreement,
    {
      minFee: transaction.fee / 8n,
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
    throw new Error('Bitcoin deployment transaction does not match the signed agreement.');
}

export function assertBitcoinDeploymentPrograms(
  approval: Uint8Array,
  clear: Uint8Array,
  kind: BitcoinSwapAgreement['offer']['payload']['escrow']['contract'] = 'algo-secp256k1',
): void {
  const contract = bitcoinContractArtifact(kind);
  if (
    !equal(approval, decode(contract.approvalProgram)) ||
    !equal(clear, decode(contract.clearProgram))
  )
    throw new Error('Application does not match the agreed bundled Bitcoin contract.');
}

export function isBitcoinDeploymentApproval(approval: Uint8Array): boolean {
  return [artifact, asaArtifact].some((contract) =>
    equal(approval, decode(contract.approvalProgram)),
  );
}

export function rejectGenericBitcoinDeployment(value: unknown): void {
  const txns = (value as { txns?: unknown } | null)?.txns;
  if (!Array.isArray(txns)) return;
  for (const encoded of txns) {
    if (typeof encoded !== 'string' || encoded.length > 100_000)
      throw new Error('Invalid Algorand transaction.');
    const transaction = algosdk.decodeUnsignedTransaction(decode(encoded));
    const call = transaction.applicationCall;
    if (
      call?.appIndex === 0n &&
      call.approvalProgram &&
      isBitcoinDeploymentApproval(call.approvalProgram)
    )
      throw new Error(
        'Bitcoin swap deployment requires deployBitcoinSwap and its wallet-owned agreement review.',
      );
  }
}

export function assertBitcoinSwapApplication(
  app: algosdk.modelsv2.Application,
  appId: bigint,
  agreement: BitcoinSwapAgreement,
): boolean {
  verifyBitcoinSwapAgreement(agreement);
  const offer = agreement.offer.payload;
  const contract = bitcoinContractArtifact(offer.escrow.contract);
  const params = app.params;
  if (
    appId <= 0n ||
    app.id !== appId ||
    !params ||
    params.creator.toString() !== offer.aliAlgoAddress ||
    params.globalStateSchema?.numUint !== contract.globalInts ||
    params.globalStateSchema?.numByteSlice !== contract.globalBytes ||
    params.localStateSchema?.numUint !== 0 ||
    params.localStateSchema?.numByteSlice !== 0 ||
    (params.extraProgramPages ?? 0) !== contract.extraPages
  )
    throw new Error('Bitcoin application identity or schema does not match the agreement.');
  assertBitcoinDeploymentPrograms(
    params.approvalProgram,
    params.clearStateProgram,
    offer.escrow.contract,
  );
  const state = params.globalState ?? [];
  const expectedBytes: Record<string, Uint8Array> = {
    aliAlgoAddr: algosdk.decodeAddress(offer.aliAlgoAddress).publicKey,
    xinAlgoAddr: algosdk.decodeAddress(agreement.acceptance.payload.xinAlgoAddress).publicKey,
    aliXternalPK: publicKey(offer.aliPublicKey),
    xinXternalPK: publicKey(agreement.acceptance.payload.xinPublicKey),
  };
  const expectedInts: Record<string, bigint> = { t0: BigInt(offer.t0), t1: BigInt(offer.t1) };
  if (offer.escrow.contract === 'asa-secp256k1') {
    expectedInts.swapAsset = BigInt(offer.escrow.asset.id);
    expectedInts.quantity = BigInt(offer.escrow.asset.amount);
  }
  const seen = new Set<string>();
  let ready = false;
  let initialized = false;
  for (const entry of state) {
    const key = new TextDecoder('utf-8', { fatal: true }).decode(entry.key);
    if (seen.has(key)) throw new Error('Bitcoin application has duplicate state keys.');
    seen.add(key);
    if (Object.hasOwn(expectedBytes, key)) {
      if (entry.value.type !== 1 || !equal(entry.value.bytes, expectedBytes[key]))
        throw new Error('Bitcoin application party or public key does not match the agreement.');
    } else if (Object.hasOwn(expectedInts, key)) {
      if (entry.value.type !== 2 || entry.value.uint !== expectedInts[key])
        throw new Error('Bitcoin application deadline does not match the agreement.');
    } else if (key === 'aliReady') {
      if (entry.value.type !== 2 || ![0n, 1n].includes(entry.value.uint))
        throw new Error('Invalid Bitcoin application readiness.');
      ready = entry.value.uint === 1n;
    } else if (key === 'initialized' && offer.escrow.contract === 'asa-secp256k1') {
      if (entry.value.type !== 2 || ![0n, 1n].includes(entry.value.uint))
        throw new Error('Invalid Bitcoin ASA initialization state.');
      initialized = entry.value.uint === 1n;
    } else throw new Error('Bitcoin application contains unexpected state.');
  }
  if (seen.size !== (offer.escrow.contract === 'asa-secp256k1' ? 10 : 7))
    throw new Error('Bitcoin application is missing agreed state.');
  if (offer.escrow.contract === 'asa-secp256k1' && ready && !initialized)
    throw new Error('Bitcoin ASA escrow cannot be Ready before initialization.');
  return ready;
}
