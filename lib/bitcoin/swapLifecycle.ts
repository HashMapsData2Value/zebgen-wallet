import { p2wpkh, p2pkh, Transaction as BitcoinTransaction } from '@scure/btc-signer';
import algosdk from 'algosdk';
import { ed25519 } from '@noble/curves/ed25519.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import {
  combineSecp256k1PublicKeys,
  secp256k1SettlementDigest,
  verifySecp256k1Signature,
  SECP256K1_LEAKY_R_HEX,
  extractScalarFromLeakySecp256k1Signature,
} from 'leakswap-utils/dist/secp256k1.js';
import {
  verifyBitcoinSwapAgreement,
  bitcoinOfferDigest,
  type BitcoinSwapAgreement,
} from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import type { UtxoSnapshot } from '../chains/contracts.ts';
import { bitcoinNetwork, type BitcoinNetworkIdentity } from './network.ts';
import {
  bitcoinBalance,
  prepareBitcoinPayment,
  assertBitcoinPaymentReview,
  type BitcoinPaymentReview,
} from './transactions.ts';
import { bitcoinSwapSponsor } from './funding.ts';
import { bytesToBase64, base64ToBytes } from '../provider/base64.ts';

export function bitcoinSwapDeposit(agreement: BitcoinSwapAgreement) {
  verifyBitcoinSwapAgreement(agreement);
  const offer = agreement.offer.payload;
  const publicKey = secp256k1.Point.fromBytes(
    Uint8Array.from([
      4,
      ...combineSecp256k1PublicKeys(
        hexToBytes(offer.aliPublicKey),
        hexToBytes(agreement.acceptance.payload.xinPublicKey),
      ),
    ]),
  ).toBytes(true);
  const network = { ...offer.bitcoin, signetChallenge: '' };
  const output = p2wpkh(publicKey, bitcoinNetwork(network));
  if (bytesToHex(output.script) !== agreement.acceptance.payload.fundingScript)
    throw new Error('Bitcoin deposit script does not match the accepted agreement.');
  return { publicKey, network, address: output.address!, script: output.script };
}

export function prepareBitcoinSwapDeposit(
  agreement: BitcoinSwapAgreement,
  snapshot: UtxoSnapshot<BitcoinNetworkIdentity>,
  publicKey: Uint8Array,
  feeRate: bigint,
  maxFee: bigint,
) {
  const deposit = bitcoinSwapDeposit(agreement);
  if (
    snapshot.network.network !== deposit.network.network ||
    snapshot.network.genesisHash !== deposit.network.genesisHash
  )
    throw new Error('Bitcoin funding wallet is on a different network than the agreement.');
  return prepareBitcoinPayment(snapshot, {
    publicKey,
    recipient: deposit.address,
    amount: BigInt(agreement.offer.payload.satoshis),
    feeRate,
    maxFee,
    minConfirmations: agreement.offer.payload.policy.confirmations,
  });
}

export function inspectBitcoinSwapDeposit(
  agreement: BitcoinSwapAgreement,
  snapshot: UtxoSnapshot<BitcoinNetworkIdentity>,
) {
  const deposit = bitcoinSwapDeposit(agreement);
  if (
    snapshot.network.network !== deposit.network.network ||
    snapshot.network.genesisHash !== deposit.network.genesisHash
  )
    throw new Error('Bitcoin confirmation snapshot is on the wrong network.');
  const requiredConfirmations = agreement.offer.payload.policy.confirmations;
  bitcoinBalance(snapshot, deposit.publicKey, requiredConfirmations);
  const candidates = snapshot.outputs.filter(
    (output) => output.amount === BigInt(agreement.offer.payload.satoshis),
  );
  if (candidates.length > 1)
    throw new Error('Multiple Bitcoin deposits match this agreement; funding is ambiguous.');
  const output = candidates[0];
  const confirmations =
    !output || output.blockHeight === undefined ? 0 : snapshot.height - output.blockHeight + 1;
  return {
    address: deposit.address,
    amount: agreement.offer.payload.satoshis,
    status: !output
      ? ('missing' as const)
      : confirmations >= requiredConfirmations
        ? ('confirmed' as const)
        : ('pending' as const),
    txid: output?.txid ?? null,
    outputIndex: output?.index ?? null,
    confirmations,
    requiredConfirmations,
    height: snapshot.height,
    blockHash: snapshot.blockHash,
  };
}

export type BitcoinContractAction = 'ready' | 'claim' | 'refund' | 'punish';

export function bitcoinContractActionFeeUnits(
  agreement: BitcoinSwapAgreement,
  action: BitcoinContractAction,
  recipientOptIn = false,
): bigint {
  if (action === 'ready') return 2n;
  const claimFee =
    agreement.offer.payload.escrow.contract === 'asa-secp256k1' && action === 'claim' ? 1n : 0n;
  return 8n + claimFee + (recipientOptIn ? 1n : 0n);
}

export function bitcoinContractMethod(
  agreement: BitcoinSwapAgreement,
  action: BitcoinContractAction,
) {
  return algosdk.ABIMethod.fromSignature(
    action === 'ready'
      ? 'setReady(pay)void'
      : agreement.offer.payload.escrow.contract === 'asa-secp256k1'
        ? {
            claim: 'leakyClaim(byte[])void',
            refund: 'leakyRefund(byte[])void',
            punish: 'punishRefund()void',
          }[action]
        : {
            claim: 'leakyClaim(byte[],pay)void',
            refund: 'leakyRefund(byte[],pay)void',
            punish: 'punishRefund(pay)void',
          }[action],
  );
}

export function assertBitcoinContractActionPolicy(
  agreement: BitcoinSwapAgreement,
  appId: bigint,
  action: BitcoinContractAction,
  suggested: algosdk.SuggestedParams,
  round: bigint,
  ready: boolean,
  maxFee: bigint,
  recipientOptIn = false,
) {
  verifyBitcoinSwapAgreement(agreement);
  const offer = agreement.offer.payload;
  if (
    typeof recipientOptIn !== 'boolean' ||
    (recipientOptIn && (offer.escrow.contract !== 'asa-secp256k1' || action === 'ready')) ||
    appId <= 0n ||
    appId > 0xffffffffffffffffn ||
    !['ready', 'claim', 'refund', 'punish'].includes(action) ||
    !suggested.genesisHash ||
    bytesToBase64(suggested.genesisHash) !== offer.algoGenesisHash ||
    suggested.minFee <= 0n ||
    maxFee <= 0n ||
    maxFee > 1_000_000n
  )
    throw new Error('Invalid Bitcoin swap contract action.');
  if (
    (action === 'ready' &&
      (ready || round + BigInt(offer.policy.fundingSafetyRounds) >= BigInt(offer.t0))) ||
    (action === 'claim' &&
      ((!ready && round <= BigInt(offer.t0)) ||
        round + BigInt(offer.policy.claimSafetyRounds) >= BigInt(offer.t1))) ||
    (action === 'refund' && (ready || round >= BigInt(offer.t0))) ||
    (action === 'punish' && round < BigInt(offer.t1))
  )
    throw new Error('Bitcoin swap action is outside the agreed readiness or safety window.');
  const firstValid =
    BigInt(suggested.firstValid) > round ? BigInt(suggested.firstValid) : round + 1n;
  const deadline =
    action === 'ready'
      ? BigInt(offer.t0 - offer.policy.fundingSafetyRounds - 1)
      : action === 'refund'
        ? BigInt(offer.t0)
        : action === 'claim'
          ? BigInt(offer.t1 - 1)
          : firstValid + 19n;
  const lastValid = [BigInt(suggested.lastValid), firstValid + 19n, deadline].reduce(
    (minimum, value) => (value < minimum ? value : minimum),
  );
  const fee =
    BigInt(suggested.minFee) * bitcoinContractActionFeeUnits(agreement, action, recipientOptIn);
  if (lastValid < firstValid || fee > maxFee)
    throw new Error('Bitcoin action validity or fee exceeds the approved policy.');
  return { firstValid, lastValid, fee };
}

export function buildBitcoinContractAction(
  agreement: BitcoinSwapAgreement,
  appId: bigint,
  action: BitcoinContractAction,
  suggested: algosdk.SuggestedParams,
  round: bigint,
  ready: boolean,
  maxFee: bigint,
  signature?: Uint8Array,
  recipientOptIn = false,
) {
  const { firstValid, lastValid, fee } = assertBitcoinContractActionPolicy(
    agreement,
    appId,
    action,
    suggested,
    round,
    ready,
    maxFee,
    recipientOptIn,
  );
  const offer = agreement.offer.payload;
  const revealing = action === 'claim' || action === 'refund';
  const publicKey =
    action === 'claim' ? agreement.acceptance.payload.xinPublicKey : offer.aliPublicKey;
  if (
    revealing
      ? !signature ||
        bytesToHex(signature.slice(0, 32)) !== SECP256K1_LEAKY_R_HEX ||
        !verifySecp256k1Signature(
          signature,
          secp256k1SettlementDigest(algosdk.getApplicationAddress(appId).publicKey),
          hexToBytes(publicKey),
        )
      : signature !== undefined
  )
    throw new Error('Bitcoin settlement signature does not match the agreed party or action.');
  const sender =
    action === 'claim' ? agreement.acceptance.payload.xinAlgoAddress : offer.aliAlgoAddress;
  const sponsor = bitcoinSwapSponsor(appId, agreement);
  const payment = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: sponsor.address(),
    receiver: sender,
    amount: action === 'ready' ? 100_000n + 2n * BigInt(suggested.minFee) : 0n,
    ...(action === 'ready' ? {} : { closeRemainderTo: sender }),
    suggestedParams: { ...suggested, firstValid, lastValid, flatFee: true, fee: 0n },
  });
  const composer = new algosdk.AtomicTransactionComposer();
  const asaTerminal = offer.escrow.contract === 'asa-secp256k1' && action !== 'ready';
  if (asaTerminal) {
    composer.addTransaction({
      txn: payment,
      signer: algosdk.makeLogicSigAccountTransactionSigner(sponsor),
    });
    if (recipientOptIn && offer.escrow.contract === 'asa-secp256k1')
      composer.addTransaction({
        txn: algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
          sender,
          receiver: sender,
          amount: 0n,
          assetIndex: BigInt(offer.escrow.asset.id),
          suggestedParams: { ...suggested, firstValid, lastValid, flatFee: true, fee: 0n },
        }),
        signer: algosdk.makeEmptyTransactionSigner(),
      });
  }
  composer.addMethodCall({
    appID: appId,
    sender,
    signer: async () => [],
    method: bitcoinContractMethod(agreement, action),
    methodArgs: [
      ...(signature ? [signature] : []),
      ...(asaTerminal
        ? []
        : [{ txn: payment, signer: algosdk.makeLogicSigAccountTransactionSigner(sponsor) }]),
    ],
    onComplete:
      action === 'ready'
        ? algosdk.OnApplicationComplete.NoOpOC
        : algosdk.OnApplicationComplete.DeleteApplicationOC,
    appAccounts:
      action === 'ready'
        ? undefined
        : [
            offer.aliAlgoAddress,
            agreement.acceptance.payload.xinAlgoAddress,
            'KMRBWAK47LNYSDWH2FW3Q7BLZFXKHXURZG3SVUONHBHG5MPBNB2PIZKZBA',
          ],
    appForeignAssets:
      offer.escrow.contract === 'asa-secp256k1' ? [BigInt(offer.escrow.asset.id)] : undefined,
    suggestedParams: { ...suggested, firstValid, lastValid, flatFee: true, fee },
  });
  return composer.buildGroup().map((entry) => entry.txn);
}

export function verifyBitcoinSettlement(
  agreement: BitcoinSwapAgreement,
  appId: bigint,
  transaction: algosdk.Transaction,
  confirmedRound: bigint,
  txId: string,
) {
  verifyBitcoinSwapAgreement(agreement);
  const call = transaction.applicationCall;
  const action = (['claim', 'refund', 'punish'] as const).find(
    (candidate) =>
      bytesToHex(call?.appArgs[0] ?? new Uint8Array()) ===
      bytesToHex(bitcoinContractMethod(agreement, candidate).getSelector()),
  );
  const sender =
    action === 'claim'
      ? agreement.acceptance.payload.xinAlgoAddress
      : agreement.offer.payload.aliAlgoAddress;
  if (
    appId <= 0n ||
    !action ||
    !call ||
    call.appIndex !== appId ||
    transaction.txID() !== txId ||
    transaction.sender.toString() !== sender ||
    !transaction.genesisHash ||
    bytesToBase64(transaction.genesisHash) !== agreement.offer.payload.algoGenesisHash ||
    call.onComplete !== algosdk.OnApplicationComplete.DeleteApplicationOC ||
    transaction.rekeyTo ||
    !transaction.group ||
    call.appArgs.length !== (action === 'punish' ? 1 : 2) ||
    confirmedRound <= 0n ||
    confirmedRound < transaction.firstValid ||
    confirmedRound > transaction.lastValid ||
    (action === 'claim'
      ? confirmedRound >= BigInt(agreement.offer.payload.t1)
      : action === 'refund'
        ? confirmedRound > BigInt(agreement.offer.payload.t0)
        : confirmedRound < BigInt(agreement.offer.payload.t1))
  )
    throw new Error(
      'Recovery requires a confirmed counterparty settlement on the agreed app and network, not an own-share settlement.',
    );
  return action;
}

export function extractBitcoinRecoveryShare(
  agreement: BitcoinSwapAgreement,
  appId: bigint,
  role: 'ali' | 'xin',
  transaction: algosdk.Transaction,
  confirmedRound: bigint,
  txId: string,
) {
  const action = verifyBitcoinSettlement(agreement, appId, transaction, confirmedRound, txId);
  if (action === 'punish')
    throw new Error(
      'Punish reveals no Bitcoin recovery share. BTC remains locked; there is no automatic Bitcoin refund.',
    );
  if (action !== (role === 'ali' ? 'claim' : 'refund'))
    throw new Error(
      'Recovery requires a confirmed counterparty settlement on the agreed app and network, not an own-share settlement.',
    );
  const call = transaction.applicationCall!;
  const encoded = Uint8Array.from(call.appArgs[1]);
  if (encoded.length !== 66 || encoded[0] !== 0 || encoded[1] !== 64)
    throw new Error('Invalid confirmed Bitcoin recovery signature encoding.');
  const signature = Uint8Array.from(algosdk.ABIType.from('byte[]').decode(encoded) as number[]);
  return extractScalarFromLeakySecp256k1Signature(
    signature,
    secp256k1SettlementDigest(algosdk.getApplicationAddress(appId).publicKey),
    hexToBytes(
      role === 'ali'
        ? agreement.acceptance.payload.xinPublicKey
        : agreement.offer.payload.aliPublicKey,
    ),
  );
}

export function prepareBitcoinRecoveryPayment(
  agreement: BitcoinSwapAgreement,
  snapshot: UtxoSnapshot<BitcoinNetworkIdentity>,
  recipient: string,
  feeRate: bigint,
  maxFee: bigint,
) {
  const evidence = inspectBitcoinSwapDeposit(agreement, snapshot);
  if (evidence.status !== 'confirmed')
    throw new Error('Bitcoin recovery requires the mature unspent agreed deposit.');
  const output = snapshot.outputs.find(
    (candidate) => candidate.txid === evidence.txid && candidate.index === evidence.outputIndex,
  )!;
  const deposit = bitcoinSwapDeposit(agreement);
  const selected = { ...snapshot, outputs: [output] };
  const request = {
    publicKey: deposit.publicKey,
    recipient,
    feeRate,
    maxFee,
    minConfirmations: agreement.offer.payload.policy.confirmations,
  };
  const estimate = prepareBitcoinPayment(selected, { ...request, amount: 546n });
  const payment = prepareBitcoinPayment(selected, {
    ...request,
    amount: output.amount - estimate.fee,
  });
  if (payment.change !== 0n)
    throw new Error('Bitcoin recovery must not leave change under the shared key.');
  return payment;
}

export type StoredBitcoinPayment = Omit<
  BitcoinPaymentReview,
  'amount' | 'fee' | 'change' | 'feeRate' | 'maxFee' | 'psbt'
> & {
  amount: string;
  fee: string;
  change: string;
  feeRate: string;
  maxFee: string;
  psbt: string;
};
export interface BitcoinContractRecord {
  round: string;
  ready: boolean;
  unsigned: string[];
  signed: string[];
}
export interface BitcoinRecoveredControl {
  round: string;
  transaction: string;
  txId: string;
}

export function assertBitcoinRecoveredControl(
  record: BitcoinRecoveredControl,
  agreement: BitcoinSwapAgreement,
  appId: bigint,
  role: 'ali' | 'xin',
) {
  if (
    !record ||
    Object.keys(record).sort().join(',') !== 'round,transaction,txId' ||
    typeof record.round !== 'string' ||
    !/^[1-9][0-9]{0,19}$/.test(record.round) ||
    typeof record.transaction !== 'string' ||
    record.transaction.length > 32_000 ||
    !/^(?:[0-9a-f]{2})+$/.test(record.transaction) ||
    typeof record.txId !== 'string' ||
    !/^[A-Z2-7]{52}$/.test(record.txId)
  )
    throw new Error('Invalid recovered Bitcoin control record.');
  const recovered = extractBitcoinRecoveryShare(
    agreement,
    appId,
    role,
    algosdk.decodeUnsignedTransaction(hexToBytes(record.transaction)),
    BigInt(record.round),
    record.txId,
  );
  recovered.fill(0);
}

export interface BitcoinLifecycleJournal {
  version: 1;
  agreementDigest: string;
  algoGenesisHash: string;
  algoAddress: string;
  origin: string;
  appId: string;
  deposit?: { walletId: number; payment: StoredBitcoinPayment; signed: string };
  actions?: Partial<Record<BitcoinContractAction, BitcoinContractRecord>>;
  control?: BitcoinRecoveredControl;
  recovery?: {
    walletId: number;
    payment: StoredBitcoinPayment;
    signed: string;
    settlementTxId: string;
  };
}

export function storeBitcoinPayment(payment: BitcoinPaymentReview): StoredBitcoinPayment {
  return {
    ...payment,
    amount: String(payment.amount),
    fee: String(payment.fee),
    change: String(payment.change),
    feeRate: String(payment.feeRate),
    maxFee: String(payment.maxFee),
    psbt: bytesToHex(payment.psbt),
  };
}

export function restoreBitcoinPayment(payment: StoredBitcoinPayment): BitcoinPaymentReview {
  if (
    !payment ||
    Object.keys(payment).sort().join(',') !==
      'amount,change,fee,feeRate,maxFee,network,psbt,recipient,sender' ||
    ![payment.amount, payment.fee, payment.change, payment.feeRate, payment.maxFee].every(
      (value) => typeof value === 'string' && /^(0|[1-9][0-9]{0,15})$/.test(value),
    ) ||
    typeof payment.psbt !== 'string' ||
    payment.psbt.length > 8_000_000 ||
    !/^(?:[0-9a-f]{2})+$/.test(payment.psbt)
  )
    throw new Error('Invalid Bitcoin lifecycle payment journal.');
  return {
    ...payment,
    amount: BigInt(payment.amount),
    fee: BigInt(payment.fee),
    change: BigInt(payment.change),
    feeRate: BigInt(payment.feeRate),
    maxFee: BigInt(payment.maxFee),
    psbt: hexToBytes(payment.psbt),
  };
}

export function assertBitcoinContractRecord(
  record: BitcoinContractRecord,
  agreement: BitcoinSwapAgreement,
  appId: bigint,
  action: BitcoinContractAction,
) {
  if (
    !['ready', 'claim', 'refund', 'punish'].includes(action) ||
    !record ||
    Object.keys(record).sort().join(',') !== 'ready,round,signed,unsigned' ||
    typeof record.ready !== 'boolean' ||
    !/^(0|[1-9][0-9]{0,15})$/.test(record.round) ||
    !Array.isArray(record.unsigned) ||
    !(
      record.unsigned.length === 2 ||
      (record.unsigned.length === 3 &&
        agreement.offer.payload.escrow.contract === 'asa-secp256k1' &&
        action !== 'ready')
    ) ||
    !Array.isArray(record.signed) ||
    record.signed.length !== record.unsigned.length ||
    [...record.unsigned, ...record.signed].some(
      (value) => typeof value !== 'string' || value.length > 20000,
    )
  )
    throw new Error('Invalid saved Bitcoin contract action.');
  const transactions = record.unsigned.map((value) =>
    algosdk.decodeUnsignedTransaction(base64ToBytes(value)),
  );
  const call = transactions.at(-1)!.applicationCall;
  if (
    (action === 'claim' || action === 'refund') &&
    (!call?.appArgs[1] ||
      call.appArgs[1].length !== 66 ||
      call.appArgs[1][0] !== 0 ||
      call.appArgs[1][1] !== 64)
  )
    throw new Error('Saved Bitcoin action has an invalid signature encoding.');
  const signature =
    action === 'claim' || action === 'refund'
      ? Uint8Array.from(
          algosdk.ABIType.from('byte[]').decode(Uint8Array.from(call!.appArgs[1])) as number[],
        )
      : undefined;
  const expected = buildBitcoinContractAction(
    agreement,
    appId,
    action,
    {
      firstValid: transactions[0].firstValid,
      lastValid: transactions[0].lastValid,
      genesisHash: transactions[0].genesisHash,
      genesisID: transactions[0].genesisID,
      minFee:
        transactions.at(-1)!.fee /
        bitcoinContractActionFeeUnits(agreement, action, transactions.length === 3),
      fee: 0n,
    },
    BigInt(record.round),
    record.ready,
    1_000_000n,
    signature,
    transactions.length === 3,
  );
  if (transactions.some((transaction, index) => transaction.txID() !== expected[index].txID()))
    throw new Error('Saved Bitcoin action differs from the exact agreed sponsored group.');
  const sponsor = bitcoinSwapSponsor(appId, agreement);
  if (
    record.signed[0] !==
    bytesToBase64(algosdk.signLogicSigTransactionObject(transactions[0], sponsor).blob)
  )
    throw new Error('Saved Bitcoin sponsor signature is invalid.');
  for (let index = 1; index < transactions.length; index++) {
    const signed = algosdk.decodeSignedTransaction(base64ToBytes(record.signed[index]));
    if (
      signed.txn.txID() !== transactions[index].txID() ||
      signed.msig ||
      signed.lsig ||
      signed.sgnr ||
      !signed.sig ||
      !ed25519.verify(
        signed.sig,
        transactions[index].bytesToSign(),
        transactions[index].sender.publicKey,
      )
    )
      throw new Error('Saved Bitcoin settlement signature is invalid.');
  }
  return transactions;
}

function assertSignedBitcoinPayment(stored: StoredBitcoinPayment, raw: string) {
  const payment = restoreBitcoinPayment(stored);
  if (typeof raw !== 'string' || raw.length > 800000 || !/^(?:[0-9a-f]{2})+$/.test(raw))
    throw new Error('Invalid saved Bitcoin signed payment.');
  const signed = BitcoinTransaction.fromRaw(hexToBytes(raw));
  const publicKey = signed.getInput(0).finalScriptWitness?.[1];
  if (!publicKey) throw new Error('Bitcoin lifecycle payment has no signing public key.');
  const unsigned = assertBitcoinPaymentReview(payment, publicKey);
  if (
    !signed.isFinal ||
    bytesToHex(signed.unsignedTx) !== bytesToHex(unsigned.unsignedTx) ||
    payment.fee < BigInt(signed.vsize) * payment.feeRate
  )
    throw new Error('Saved Bitcoin signed payment does not match its approved transaction.');
  for (let index = 0; index < signed.inputsLength; index++) {
    const witness = signed.getInput(index).finalScriptWitness;
    const previous = unsigned.getInput(index).witnessUtxo;
    if (
      !witness ||
      witness.length !== 2 ||
      witness[0].at(-1) !== 1 ||
      bytesToHex(witness[1]) !== bytesToHex(publicKey) ||
      !previous ||
      !secp256k1.verify(
        witness[0].slice(0, -1),
        unsigned.preimageWitnessV0(
          index,
          p2pkh(publicKey, bitcoinNetwork(payment.network)).script,
          1,
          previous.amount,
        ),
        publicKey,
        { prehash: false, format: 'der' },
      )
    )
      throw new Error('Saved Bitcoin payment witness signature is invalid.');
  }
  return payment;
}

export function assertBitcoinLifecycleJournal(
  saved: BitcoinLifecycleJournal,
  agreement: BitcoinSwapAgreement,
  origin: string,
  algoAddress: string,
  appId: bigint,
) {
  const deposit = bitcoinSwapDeposit(agreement);
  const role = algoAddress === agreement.offer.payload.aliAlgoAddress ? 'ali' : 'xin';
  if (
    !saved ||
    saved.version !== 1 ||
    saved.agreementDigest !== bitcoinOfferDigest(agreement.offer.payload) ||
    saved.algoGenesisHash !== agreement.offer.payload.algoGenesisHash ||
    saved.algoAddress !== algoAddress ||
    saved.origin !== origin ||
    saved.appId !== String(appId) ||
    appId <= 0n ||
    appId > 0xffffffffffffffffn ||
    ![agreement.offer.payload.aliAlgoAddress, agreement.acceptance.payload.xinAlgoAddress].includes(
      algoAddress,
    ) ||
    Object.keys(saved).some(
      (key) =>
        ![
          'version',
          'agreementDigest',
          'algoGenesisHash',
          'algoAddress',
          'origin',
          'appId',
          'deposit',
          'actions',
          'control',
          'recovery',
        ].includes(key),
    )
  )
    throw new Error(
      'Bitcoin lifecycle journal does not match this agreement, origin, app and wallet.',
    );
  if (saved.deposit) {
    const record = saved.deposit;
    const payment = assertSignedBitcoinPayment(record.payment, record.signed);
    if (
      role !== 'xin' ||
      Object.keys(record).sort().join(',') !== 'payment,signed,walletId' ||
      !Number.isSafeInteger(record.walletId) ||
      record.walletId < 1 ||
      payment.recipient !== deposit.address ||
      payment.amount !== BigInt(agreement.offer.payload.satoshis) ||
      payment.network.network !== deposit.network.network ||
      payment.network.genesisHash !== deposit.network.genesisHash
    )
      throw new Error('Saved Bitcoin deposit does not match this agreement.');
  }
  if (saved.actions) {
    if (typeof saved.actions !== 'object' || Array.isArray(saved.actions))
      throw new Error('Invalid Bitcoin action journal.');
    let terminal = 0;
    for (const [action, record] of Object.entries(saved.actions)) {
      if (action !== 'ready') terminal++;
      if (role === 'ali' ? action === 'claim' : action !== 'claim')
        throw new Error('Bitcoin action journal belongs to a different party.');
      assertBitcoinContractRecord(record!, agreement, appId, action as BitcoinContractAction);
    }
    if (terminal > 1) throw new Error('Bitcoin lifecycle contains conflicting terminal actions.');
  }
  if (saved.recovery) {
    const record = saved.recovery;
    const payment = assertSignedBitcoinPayment(record.payment, record.signed);
    if (
      Object.keys(record).sort().join(',') !== 'payment,settlementTxId,signed,walletId' ||
      !Number.isSafeInteger(record.walletId) ||
      record.walletId < 1 ||
      !/^[A-Z2-7]{52}$/.test(record.settlementTxId) ||
      payment.sender !== deposit.address ||
      payment.change !== 0n ||
      payment.amount + payment.fee !== BigInt(agreement.offer.payload.satoshis) ||
      payment.network.network !== deposit.network.network ||
      payment.network.genesisHash !== deposit.network.genesisHash
    )
      throw new Error('Invalid saved Bitcoin recovery payment.');
  }
  if (saved.control) {
    if (saved.actions?.claim || saved.actions?.refund)
      throw new Error('Retained Bitcoin control conflicts with a disclosed own share.');
    assertBitcoinRecoveredControl(saved.control, agreement, appId, role);
  }
  return saved;
}
