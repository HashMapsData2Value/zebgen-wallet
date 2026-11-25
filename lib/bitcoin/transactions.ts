import { Address, p2wpkh, selectUTXO, SigHash, Transaction } from '@scure/btc-signer';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { hex } from '@scure/base';
import type { UtxoChainData, UtxoOutput, UtxoSnapshot } from '../chains/contracts.ts';
import { bitcoinNetwork, type BitcoinNetworkIdentity } from './network.ts';

const MAX_MONEY = 21_000_000n * 100_000_000n;
const MAX_INPUTS = 500;
const DUST = 546n;
const hashPattern = /^[0-9a-f]{64}$/;
const sameBytes = (left: Uint8Array, right: Uint8Array) =>
  left.length === right.length && left.every((byte, index) => byte === right[index]);

export interface BitcoinPaymentRequest {
  readonly publicKey: Uint8Array;
  readonly recipient: string;
  readonly amount: bigint;
  readonly feeRate: bigint;
  readonly maxFee: bigint;
  readonly minConfirmations: number;
}

export interface BitcoinPaymentReview {
  readonly network: BitcoinNetworkIdentity;
  readonly sender: string;
  readonly recipient: string;
  readonly amount: bigint;
  readonly fee: bigint;
  readonly change: bigint;
  readonly feeRate: bigint;
  readonly maxFee: bigint;
  readonly psbt: Uint8Array;
}

function money(amount: bigint): void {
  if (typeof amount !== 'bigint' || amount < 0n || amount > MAX_MONEY)
    throw new Error('Invalid Bitcoin amount.');
}

export function validateBitcoinOutput(output: UtxoOutput, script: Uint8Array) {
  money(output.amount);
  if (
    !hashPattern.test(output.txid) ||
    !Number.isSafeInteger(output.index) ||
    output.index < 0 ||
    !(output.previousTransaction instanceof Uint8Array) ||
    output.previousTransaction.length > 4_000_000
  )
    throw new Error('Invalid Bitcoin previous output.');
  const previous = Transaction.fromRaw(output.previousTransaction, {
    allowUnknownInputs: true,
    allowUnknownOutputs: true,
  });
  if (previous.id !== output.txid || output.index >= previous.outputsLength)
    throw new Error('Bitcoin previous transaction does not match its outpoint.');
  const actual = previous.getOutput(output.index);
  if (!actual.script || actual.amount !== output.amount || !sameBytes(actual.script, script))
    throw new Error('Bitcoin previous output does not match its amount or owner.');
  const first = previous.getInput(0);
  const coinbase =
    previous.inputsLength === 1 &&
    first.index === 0xffffffff &&
    first.txid?.every((byte) => byte === 0) === true;
  return { coinbase, previous };
}

function validateSnapshot(snapshot: UtxoSnapshot<BitcoinNetworkIdentity>) {
  bitcoinNetwork(snapshot.network);
  if (
    !Number.isSafeInteger(snapshot.height) ||
    snapshot.height < 0 ||
    !hashPattern.test(snapshot.blockHash) ||
    snapshot.outputs.length > MAX_INPUTS
  )
    throw new Error('Invalid Bitcoin UTXO snapshot.');
}

export function bitcoinBalance(
  snapshot: UtxoSnapshot<BitcoinNetworkIdentity>,
  publicKey: Uint8Array,
  minConfirmations: number,
) {
  validateSnapshot(snapshot);
  if (!Number.isSafeInteger(minConfirmations) || minConfirmations < 1)
    throw new Error('Bitcoin spending requires at least one confirmation.');
  if (
    !(publicKey instanceof Uint8Array) ||
    publicKey.length !== 33 ||
    (publicKey[0] !== 2 && publicKey[0] !== 3)
  )
    throw new Error('Bitcoin P2WPKH requires a compressed public key.');
  const owner = p2wpkh(publicKey, bitcoinNetwork(snapshot.network));
  if (owner.address !== snapshot.address)
    throw new Error('Bitcoin snapshot belongs to another key.');
  let confirmed = 0n;
  let unconfirmed = 0n;
  let spendable = 0n;
  const available: UtxoOutput[] = [];
  const outpoints = new Set<string>();
  for (const output of snapshot.outputs) {
    const id = `${output.txid}:${output.index}`;
    if (outpoints.has(id)) throw new Error('Duplicate Bitcoin outpoint.');
    outpoints.add(id);
    const { coinbase } = validateBitcoinOutput(output, owner.script);
    if (
      output.blockHeight !== undefined &&
      (!Number.isSafeInteger(output.blockHeight) ||
        output.blockHeight < 0 ||
        output.blockHeight > snapshot.height)
    )
      throw new Error('Invalid Bitcoin confirmation height.');
    const confirmations =
      output.blockHeight === undefined ? 0 : snapshot.height - output.blockHeight + 1;
    if (confirmations === 0) unconfirmed += output.amount;
    else confirmed += output.amount;
    if (confirmations >= minConfirmations && (!coinbase || confirmations >= 100)) {
      spendable += output.amount;
      available.push(output);
    }
  }
  money(confirmed + unconfirmed);
  return { confirmed, unconfirmed, spendable, available };
}

export function prepareBitcoinPayment(
  snapshot: UtxoSnapshot<BitcoinNetworkIdentity>,
  request: BitcoinPaymentRequest,
): BitcoinPaymentReview {
  money(request.amount);
  money(request.maxFee);
  if (
    request.amount < DUST ||
    request.maxFee === 0n ||
    typeof request.feeRate !== 'bigint' ||
    request.feeRate < 1n ||
    request.feeRate > 10_000n
  )
    throw new Error('Invalid Bitcoin amount or fee policy.');
  const network = bitcoinNetwork(snapshot.network);
  const recipient = Address(network).decode(request.recipient);
  if (!['pkh', 'sh', 'wpkh', 'wsh', 'tr'].includes(recipient.type))
    throw new Error('Unsupported Bitcoin recipient script.');
  if (request.recipient === snapshot.address)
    throw new Error('Bitcoin recipient must differ from change.');
  const balance = bitcoinBalance(snapshot, request.publicKey, request.minConfirmations);
  const owner = p2wpkh(request.publicKey, network);
  const inputs = balance.available.map((output) => ({
    txid: output.txid,
    index: output.index,
    nonWitnessUtxo: output.previousTransaction.slice(),
    witnessUtxo: { script: owner.script, amount: output.amount },
    sighashType: SigHash.ALL,
    sequence: 0xffffffff,
  }));
  const selected = selectUTXO(
    inputs,
    [{ address: request.recipient, amount: request.amount }],
    'default',
    {
      changeAddress: snapshot.address,
      feePerByte: request.feeRate,
      network,
      createTx: true,
      bip69: false,
      dust: DUST,
      strictPrevoutValidation: true,
    },
  );
  if (!selected?.tx) throw new Error('Insufficient confirmed Bitcoin funds including fees.');
  const tx = selected.tx;
  if (tx.fee > request.maxFee) throw new Error('Bitcoin fee exceeds the approved maximum.');
  const change =
    balance.available
      .filter((output) =>
        selected.inputs.some(
          (input) =>
            input.txid && hex.encode(input.txid) === output.txid && input.index === output.index,
        ),
      )
      .reduce((sum, output) => sum + output.amount, 0n) -
    request.amount -
    tx.fee;
  return {
    network: { ...snapshot.network },
    sender: snapshot.address,
    recipient: request.recipient,
    amount: request.amount,
    fee: tx.fee,
    change,
    feeRate: request.feeRate,
    maxFee: request.maxFee,
    psbt: tx.toPSBT(),
  };
}

export function assertBitcoinPaymentReview(review: BitcoinPaymentReview, publicKey: Uint8Array) {
  const network = bitcoinNetwork(review.network);
  const owner = p2wpkh(publicKey, network);
  if (owner.address !== review.sender)
    throw new Error('Bitcoin signing key does not match the review.');
  money(review.amount);
  money(review.fee);
  money(review.change);
  money(review.maxFee);
  if (
    review.amount < DUST ||
    review.maxFee === 0n ||
    review.fee > review.maxFee ||
    typeof review.feeRate !== 'bigint' ||
    review.feeRate < 1n ||
    review.feeRate > 10_000n ||
    (review.change > 0n && review.change < DUST) ||
    review.recipient === review.sender
  )
    throw new Error('Invalid Bitcoin payment review.');
  const tx = Transaction.fromPSBT(review.psbt, {
    strictPrevoutValidation: true,
    unknown: 'strict',
    proprietary: 'strict',
  });
  if (tx.version !== 2 || tx.lockTime !== 0 || tx.inputsLength < 1 || tx.inputsLength > MAX_INPUTS)
    throw new Error('Unexpected Bitcoin transaction policy.');
  const outpoints = new Set<string>();
  for (let index = 0; index < tx.inputsLength; index++) {
    const input = tx.getInput(index);
    const id = `${input.txid && hex.encode(input.txid)}:${input.index}`;
    if (
      outpoints.has(id) ||
      input.sighashType !== SigHash.ALL ||
      input.sequence !== 0xffffffff ||
      !input.nonWitnessUtxo ||
      !input.witnessUtxo ||
      !sameBytes(input.witnessUtxo.script, owner.script) ||
      input.partialSig?.length ||
      input.finalScriptWitness !== undefined ||
      input.finalScriptSig?.length
    )
      throw new Error('Unexpected Bitcoin input or signing policy.');
    outpoints.add(id);
  }
  const destination = Address(network).decode(review.recipient);
  const expected = new Transaction();
  expected.addOutputAddress(review.recipient, review.amount, network);
  if (review.change > 0n) expected.addOutputAddress(review.sender, review.change, network);
  if (
    !['pkh', 'sh', 'wpkh', 'wsh', 'tr'].includes(destination.type) ||
    tx.outputsLength !== expected.outputsLength
  )
    throw new Error('Bitcoin outputs do not match the approved review.');
  for (let index = 0; index < tx.outputsLength; index++) {
    const output = tx.getOutput(index);
    const approved = expected.getOutput(index);
    if (
      output.amount !== approved.amount ||
      !output.script ||
      !approved.script ||
      !sameBytes(output.script, approved.script)
    )
      throw new Error('Bitcoin outputs do not match the approved review.');
  }
  if (tx.fee !== review.fee) throw new Error('Bitcoin fee does not match the approved review.');
  return tx;
}

export function signBitcoinPayment(review: BitcoinPaymentReview, privateKey: Uint8Array) {
  const key = privateKey.slice();
  try {
    const tx = assertBitcoinPaymentReview(review, secp256k1.getPublicKey(key, true));
    tx.sign(key);
    tx.finalize();
    if (tx.fee < BigInt(tx.vsize) * review.feeRate)
      throw new Error('Bitcoin fee is below the approved fee rate.');
    return { txid: tx.id, transaction: tx.extract(), fee: tx.fee, vsize: tx.vsize };
  } finally {
    key.fill(0);
  }
}

export function defaultBitcoinMaxFee(amount: bigint): bigint {
  const proportional = amount / 100n;
  return proportional < 1000n ? 1000n : proportional > 100_000n ? 100_000n : proportional;
}

export class BitcoinFeeRateRequiredError extends Error {
  readonly feeRateRequired = true;
  constructor(options?: ErrorOptions) {
    super(
      'The selected Bitcoin node has no fee estimate. Enter a fee rate to review again; no other server was queried.',
      options,
    );
  }
}

export function isBitcoinFeeRateRequired(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { feeRateRequired?: unknown }).feeRateRequired === true
  );
}

export function parseBitcoinFeeRate(value: string): bigint {
  if (!/^[1-9][0-9]{0,4}$/.test(value) || BigInt(value) > 10_000n)
    throw new Error('Fee rate must be a whole number from 1 to 10000 sat/vB.');
  return BigInt(value);
}

export async function resolveBitcoinFeeRate(
  client: Pick<UtxoChainData<BitcoinNetworkIdentity>, 'estimateFeeRate'> | null,
  feeRate: string,
  signal?: AbortSignal,
): Promise<bigint> {
  if (feeRate !== 'auto') return parseBitcoinFeeRate(feeRate);
  if (!client) throw new Error('Authorize the selected Bitcoin backend before estimating fees.');
  try {
    return await client.estimateFeeRate(2, signal);
  } catch (cause) {
    throw new BitcoinFeeRateRequiredError({ cause });
  }
}
