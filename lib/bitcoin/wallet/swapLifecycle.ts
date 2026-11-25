import algosdk from 'algosdk';
import { browser } from 'wxt/browser';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import {
  leakySignSecp256k1,
  secp256k1SettlementDigest,
  combineSecp256k1PrivateKeys,
} from 'leakswap-utils/dist/secp256k1.js';
import { Transaction as BitcoinTransaction } from '@scure/btc-signer';
import { getNetworkSettings } from '../../network/networkStore';
import { verifyAlgorandGenesis } from '../../network/chainIdentity';
import { assertConnectionAccounts } from '../../provider/connectionApproval';
import { swapOrigin } from '../../provider/swapOrigin';
import { bytesToBase64, base64ToBytes } from '../../provider/base64';
import {
  deriveActiveSeedAlgoAddressAtIndex,
  signRawTransactions,
} from '../../algorand/wallet/algoWallet';
import { unlockBitcoinSwapShare } from '../../wallet/bitcoinSwapShareVault';
import { loadAcceptedBitcoinSwap } from '../../wallet/swapHandshakeVault';
import { assertBitcoinSwapApplication } from '../deployment';
import { bitcoinSwapSponsor } from '../funding';
import {
  bitcoinSwapDeposit,
  inspectBitcoinSwapDeposit,
  prepareBitcoinSwapDeposit,
  buildBitcoinContractAction,
  assertBitcoinContractActionPolicy,
  extractBitcoinRecoveryShare,
  verifyBitcoinSettlement,
  prepareBitcoinRecoveryPayment,
  assertBitcoinLifecycleJournal,
  assertBitcoinContractRecord,
  bitcoinContractActionFeeUnits,
  assertBitcoinRecoveredControl,
  type BitcoinRecoveredControl,
  type BitcoinContractAction,
} from '../swapLifecycle';
import {
  defaultBitcoinMaxFee,
  parseBitcoinFeeRate,
  resolveBitcoinFeeRate,
  signBitcoinPayment,
  type BitcoinPaymentReview,
} from '../transactions';
import { decryptSeed, encryptSeed } from '../../wallet/seedVault';
import { createConfiguredBitcoinCore, getBitcoinCoreSettings } from '../core/connection';
import type { BitcoinCore } from '../core/client';
import { getBitcoinBackend, getBitcoinEndpoint } from '../networkConnection';
import { createBitcoinWalletClient, resolveBitcoinBackend } from './walletClient';
import { listBitcoinWallets, loadBitcoinWallet, withBitcoinWalletSigningKey } from './walletVault';
import { loadConfirmedBitcoinDeployment } from './deploySwap';

export type BitcoinLifecycleAction =
  | 'deposit'
  | 'confirmations'
  | 'ready'
  | 'claim'
  | 'refund'
  | 'punish'
  | 'inspect'
  | 'recover';
export interface BitcoinLifecycleResult {
  agreementDigest: string;
  appId: string;
  action: BitcoinLifecycleAction;
  txid?: string | null;
  txId?: string;
  txIds?: string[];
  status?: 'missing' | 'pending' | 'confirmed';
  confirmations?: number;
  requiredConfirmations?: number;
  confirmedRound?: string;
  address?: string;
  amount?: string;
  outputIndex?: number | null;
  height?: number;
  blockHash?: string;
  retained?: boolean;
  settlement?: { kind: 'claim' | 'refund' | 'punish'; txId: string; confirmedRound: string };
}
export interface BitcoinLifecycleParams {
  agreementDigest: string;
  appId: string;
  action: BitcoinLifecycleAction;
  maxFeeSatoshis: string;
  feeRate: string;
  maxFeeMicroAlgos: string;
  settlementTxId?: string;
  retain?: true;
}
const options = () => ({ signal: AbortSignal.timeout(15_000) });

async function context(params: BitcoinLifecycleParams, secret: string, origin: string) {
  if (
    !params ||
    !/^[0-9a-f]{64}$/.test(params.agreementDigest) ||
    !/^[1-9][0-9]{0,19}$/.test(params.appId) ||
    BigInt(params.appId) > 0xffffffffffffffffn ||
    ![
      'deposit',
      'confirmations',
      'ready',
      'claim',
      'refund',
      'punish',
      'inspect',
      'recover',
    ].includes(params.action) ||
    (params.maxFeeSatoshis !== 'auto' && !/^[1-9][0-9]{0,7}$/.test(params.maxFeeSatoshis)) ||
    (params.feeRate !== 'auto' &&
      (!/^[1-9][0-9]{0,4}$/.test(params.feeRate) || BigInt(params.feeRate) > 10_000n)) ||
    !/^[1-9][0-9]{0,6}$/.test(params.maxFeeMicroAlgos) ||
    BigInt(params.maxFeeMicroAlgos) > 1_000_000n ||
    (params.retain !== undefined && (params.action !== 'recover' || params.retain !== true)) ||
    (params.settlementTxId !== undefined && !/^[A-Z2-7]{52}$/.test(params.settlementTxId))
  )
    throw new Error('Invalid Bitcoin swap lifecycle request.');
  const site = swapOrigin(origin);
  await assertConnectionAccounts(site, params);
  const agreement = await loadAcceptedBitcoinSwap(params.agreementDigest, secret, site);
  const { algoAddress } = await deriveActiveSeedAlgoAddressAtIndex(secret, 0);
  const role =
    algoAddress === agreement.offer.payload.aliAlgoAddress ? ('ali' as const) : ('xin' as const);
  if (
    ((params.action === 'deposit' || params.action === 'claim') && role !== 'xin') ||
    (['ready', 'refund', 'punish'].includes(params.action) && role !== 'ali')
  )
    throw new Error('The active wallet is not the agreed party for this Bitcoin operation.');
  const settings = await getNetworkSettings();
  const endpoint = settings.algorand.algod;
  const algod = new algosdk.Algodv2(endpoint.token, endpoint.server, endpoint.port);
  const suggested = await algod.getTransactionParams().do(undefined, options());
  verifyAlgorandGenesis(settings.algorand.network, suggested.genesisID ?? '', endpoint.server);
  if (
    !suggested.genesisHash ||
    bytesToBase64(suggested.genesisHash) !== agreement.offer.payload.algoGenesisHash
  )
    throw new Error('Algorand node does not match the Bitcoin swap agreement.');
  const deposit = bitcoinSwapDeposit(agreement);
  const backend = await getBitcoinBackend(deposit.network.network);
  const endpointBtc =
    backend === 'esplora' ? await getBitcoinEndpoint(deposit.network.network) : null;
  const queriesBitcoin = !['refund', 'punish', 'inspect'].includes(params.action);
  if (queriesBitcoin) await resolveBitcoinBackend(deposit.network.network);
  const coreSettings =
    backend === 'core' ? await getBitcoinCoreSettings(deposit.network.network) : null;
  if (queriesBitcoin && backend === 'core')
    await createConfiguredBitcoinCore(deposit.network.network);
  return {
    params: { ...params },
    site,
    agreement,
    algoAddress,
    role,
    algod,
    suggested,
    deposit,
    backend,
    endpointBtc,
    settings: JSON.stringify([settings, backend, endpointBtc, coreSettings]),
  };
}

async function fundedApplication(owner: Awaited<ReturnType<typeof context>>) {
  const appId = BigInt(owner.params.appId);
  const app = await owner.algod.getApplicationByID(appId).do(undefined, options());
  const ready = assertBitcoinSwapApplication(app, appId, owner.agreement);
  const [escrow, sponsor] = await Promise.all([
    owner.algod.accountInformation(algosdk.getApplicationAddress(appId)).do(undefined, options()),
    owner.algod
      .accountInformation(bitcoinSwapSponsor(appId, owner.agreement).address())
      .do(undefined, options()),
  ]);
  const terms = owner.agreement.offer.payload.escrow;
  let recipientOptIn = false;
  let asa: { assetId: string; amount: string } | null = null;
  if (terms.contract === 'asa-secp256k1') {
    const assetId = BigInt(terms.asset.id);
    const asset = await owner.algod.getAssetByID(assetId).do(undefined, options());
    const holding = escrow.assets?.find((entry) => entry.assetId === assetId);
    const initialized =
      app.params?.globalState?.find(
        (entry) => new TextDecoder().decode(entry.key) === 'initialized',
      )?.value.uint === 1n;
    if (
      !initialized ||
      asset.index !== assetId ||
      !asset.params ||
      asset.params.decimals !== terms.asset.decimals ||
      asset.params.defaultFrozen ||
      !holding ||
      holding.isFrozen ||
      escrow.amount < 200_000n ||
      (['deposit', 'confirmations', 'ready', 'claim'].includes(owner.params.action) &&
        holding.amount !== BigInt(terms.asset.amount))
    )
      throw new Error('The agreed ASA escrow, parameters or unfrozen funding are unavailable.');
    asa = { assetId: terms.asset.id, amount: String(holding.amount) };
    const action = owner.params.action;
    if (action === 'claim' || action === 'refund' || action === 'punish') {
      const recipient = await owner.algod
        .accountInformation(owner.algoAddress)
        .do(undefined, options());
      const recipientHolding = recipient.assets?.find((entry) => entry.assetId === assetId);
      if (recipientHolding?.isFrozen)
        throw new Error('The ASA settlement recipient holding is frozen.');
      recipientOptIn = !recipientHolding;
      const fee =
        BigInt(owner.suggested.minFee) *
        bitcoinContractActionFeeUnits(owner.agreement, action, recipientOptIn);
      const minimum = recipient.minBalance > 0n ? recipient.minBalance : 100_000n;
      if (recipient.amount + sponsor.amount < minimum + (recipientOptIn ? 100_000n : 0n) + fee)
        throw new Error(
          'Insufficient ALGO for the ASA recipient minimum balance, opt-in and settlement fees.',
        );
    }
  }
  if (
    (terms.contract === 'algo-secp256k1' && escrow.amount !== BigInt(terms.amount)) ||
    sponsor.amount < (ready ? 100_000n : 200_000n) + owner.suggested.minFee * (ready ? 2n : 10n)
  )
    throw new Error('The agreed ALGO escrow or sponsor is not correctly funded.');
  const round = (await owner.algod.status().do(undefined, options())).lastRound;
  return { ready, round, recipientOptIn, asa };
}

async function bitcoinClient(
  owner: Awaited<ReturnType<typeof context>>,
  secret: string,
  ordinaryWalletId?: number,
) {
  const client = await createBitcoinWalletClient(
    owner.deposit.network.network,
    ordinaryWalletId === undefined ? undefined : { lockSecret: secret, walletId: ordinaryWalletId },
  );
  if (owner.backend === 'core')
    await (client as BitcoinCore).watchSwapPublicKey(owner.deposit.publicKey);
  return client;
}

export async function prepareBitcoinLifecycle(
  params: BitcoinLifecycleParams,
  secret: string,
  origin: string,
) {
  const owner = await context(params, secret, origin);
  const saved = await readJournal(owner, secret);
  const priorAction = saved.actions?.[params.action as BitcoinContractAction];
  const funding =
    ['recover', 'inspect'].includes(params.action) || priorAction
      ? null
      : await fundedApplication(owner);
  const needsWallet =
    params.action === 'deposit' || (params.action === 'recover' && !params.retain);
  const inventory = needsWallet ? await listBitcoinWallets() : null;
  const wallet = inventory?.activeWalletId
    ? await loadBitcoinWallet(inventory.activeWalletId, secret)
    : null;
  if (needsWallet && (!wallet || wallet.network !== owner.deposit.network.network))
    throw new Error('Select an ordinary Bitcoin wallet on the agreement network in Zebgen.');
  if (
    funding &&
    (params.action === 'ready' || (params.action === 'deposit' && !saved.deposit)) &&
    (funding.ready ||
      funding.round + BigInt(owner.agreement.offer.payload.policy.fundingSafetyRounds) >=
        BigInt(owner.agreement.offer.payload.t0))
  )
    throw new Error(
      'Funding or Ready is unsafe: the escrow is already Ready or its funding margin has elapsed.',
    );
  return {
    params: { ...params },
    agreement: owner.agreement,
    origin: owner.site,
    settings: owner.settings,
    role: owner.role,
    backend: owner.backend,
    endpoint: owner.endpointBtc,
    wallet,
    depositAddress: owner.deposit.address,
    funding,
    reservedAction: priorAction?.unsigned ?? null,
  };
}

export type PreparedBitcoinLifecycle = Awaited<ReturnType<typeof prepareBitcoinLifecycle>>;

type StoredPayment = Omit<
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
interface LifecycleJournal {
  version: 1;
  agreementDigest: string;
  algoGenesisHash: string;
  algoAddress: string;
  origin: string;
  appId: string;
  deposit?: { walletId: number; payment: StoredPayment; signed: string };
  actions?: Partial<Record<BitcoinContractAction, ContractRecord>>;
  control?: BitcoinRecoveredControl;
  recovery?: { walletId: number; payment: StoredPayment; signed: string; settlementTxId: string };
}
interface ContractRecord {
  round: string;
  ready: boolean;
  unsigned: string[];
  signed: string[];
}
const journalKey = (owner: Awaited<ReturnType<typeof context>>) =>
  `leakswapBitcoinLifecycle:${owner.agreement.offer.payload.algoGenesisHash}:${owner.params.agreementDigest}:${owner.algoAddress}`;

function storePayment(payment: BitcoinPaymentReview): StoredPayment {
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

function restorePayment(payment: StoredPayment): BitcoinPaymentReview {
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

async function readJournal(
  owner: Awaited<ReturnType<typeof context>>,
  secret: string,
): Promise<LifecycleJournal> {
  const binding: LifecycleJournal = {
    version: 1,
    agreementDigest: owner.params.agreementDigest,
    algoGenesisHash: owner.agreement.offer.payload.algoGenesisHash,
    algoAddress: owner.algoAddress,
    origin: owner.site,
    appId: owner.params.appId,
  };
  const envelope = (await browser.storage.local.get(journalKey(owner)))[journalKey(owner)] as
    | Record<string, unknown>
    | undefined;
  if (envelope === undefined) return binding;
  const bytes = (value: unknown, min: number, max = min): value is number[] =>
    Array.isArray(value) &&
    value.length >= min &&
    value.length <= max &&
    value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255);
  if (
    !envelope ||
    Object.keys(envelope).sort().join(',') !== 'ciphertext,iv,salt,version' ||
    envelope.version !== 1 ||
    !bytes(envelope.ciphertext, 16, 8_000_000) ||
    !bytes(envelope.iv, 12) ||
    !bytes(envelope.salt, 16)
  )
    throw new Error('Invalid encrypted Bitcoin lifecycle journal.');
  const plaintext = await decryptSeed(
    new Uint8Array(envelope.ciphertext).buffer,
    secret,
    new Uint8Array(envelope.salt),
    new Uint8Array(envelope.iv),
  );
  try {
    const saved = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(plaintext),
    ) as LifecycleJournal;
    if (saved.control && ['claim', 'refund'].includes(owner.params.action))
      throw new Error(
        'Recovered Bitcoin is retained under this key. Revealing your share is forbidden.',
      );
    return assertBitcoinLifecycleJournal(
      saved,
      owner.agreement,
      owner.site,
      owner.algoAddress,
      BigInt(owner.params.appId),
    );
  } finally {
    plaintext.fill(0);
  }
}

async function writeJournal(
  owner: Awaited<ReturnType<typeof context>>,
  journal: LifecycleJournal,
  secret: string,
) {
  const plaintext = new TextEncoder().encode(JSON.stringify(journal));
  try {
    const sealed = await encryptSeed(plaintext, secret);
    await browser.storage.local.set({
      [journalKey(owner)]: {
        version: 1,
        ciphertext: Array.from(new Uint8Array(sealed.encryptedSeed)),
        salt: Array.from(sealed.salt),
        iv: Array.from(sealed.iv),
      },
    });
  } finally {
    plaintext.fill(0);
  }
}

async function assertPrepared(prepared: PreparedBitcoinLifecycle, secret: string, origin: string) {
  const owner = await context(prepared.params, secret, origin);
  if (
    owner.site !== prepared.origin ||
    owner.settings !== prepared.settings ||
    owner.role !== prepared.role ||
    owner.deposit.address !== prepared.depositAddress
  )
    throw new Error('Bitcoin swap settings or active party changed. Review the request again.');
  if (prepared.wallet) {
    const inventory = await listBitcoinWallets();
    const wallet = inventory.activeWalletId
      ? await loadBitcoinWallet(inventory.activeWalletId, secret)
      : null;
    if (!wallet || JSON.stringify(wallet) !== JSON.stringify(prepared.wallet))
      throw new Error('The active Bitcoin funding wallet changed. Review the request again.');
  }
  return owner;
}

export async function reviewBitcoinLifecycle(
  prepared: PreparedBitcoinLifecycle,
  secret: string,
  origin: string,
  feeRate?: string,
) {
  if (feeRate !== undefined) {
    if (prepared.params.feeRate !== 'auto')
      throw new Error('This request already specifies a Bitcoin fee rate.');
    parseBitcoinFeeRate(feeRate);
    prepared = { ...prepared, params: { ...prepared.params, feeRate } };
  }
  const owner = await assertPrepared(prepared, secret, origin);
  const saved = await readJournal(owner, secret);
  const priorAction = saved.actions?.[owner.params.action as BitcoinContractAction];
  const priorReceipt = priorAction
    ? await contractReceipt(
        owner,
        assertContractRecord(priorAction, owner, owner.params.action as BitcoinContractAction),
      )
    : null;
  const funding =
    priorReceipt || ['recover', 'inspect'].includes(owner.params.action)
      ? null
      : await fundedApplication(owner);
  const query =
    ['deposit', 'confirmations', 'ready', 'claim', 'recover'].includes(owner.params.action) &&
    !priorReceipt;
  const client = query ? await bitcoinClient(owner, secret, prepared.wallet?.id) : null;
  const snapshot = client ? await client.getSnapshot(owner.deposit.address) : null;
  const evidence = snapshot ? inspectBitcoinSwapDeposit(owner.agreement, snapshot) : null;
  let payment: BitcoinPaymentReview | null = null;
  let control: BitcoinRecoveredControl | null = null;
  const settlement =
    owner.params.action === 'inspect'
      ? await verifiedSettlementReceipt(owner, saved, secret)
      : null;
  const maximumFee = () =>
    owner.params.maxFeeSatoshis !== 'auto'
      ? BigInt(owner.params.maxFeeSatoshis)
      : defaultBitcoinMaxFee(BigInt(owner.agreement.offer.payload.satoshis));
  const estimatedRate = () => resolveBitcoinFeeRate(client, owner.params.feeRate, options().signal);
  if (owner.params.action === 'deposit') {
    if (!prepared.wallet || !snapshot || !client || !funding)
      throw new Error('A Bitcoin funding wallet and funded app are required.');
    if (saved.deposit) {
      if (saved.deposit.walletId !== prepared.wallet.id)
        throw new Error('Select the original Bitcoin deposit wallet to resume.');
      payment = restorePayment(saved.deposit.payment);
      if (payment.fee > maximumFee())
        throw new Error('Saved Bitcoin funding fee exceeds this approval.');
    } else {
      if (snapshot.outputs.length !== 0)
        throw new Error('This swap already has Bitcoin funds; a second deposit is forbidden.');
      if (
        funding.ready ||
        funding.round + BigInt(owner.agreement.offer.payload.policy.fundingSafetyRounds) >=
          BigInt(owner.agreement.offer.payload.t0)
      )
        throw new Error('The Bitcoin funding safety margin has elapsed.');
      const source = await client.getSnapshot(prepared.wallet.address);
      const rate = await estimatedRate();
      payment = await withBitcoinWalletSigningKey(
        prepared.wallet.id,
        secret,
        async (_wallet, privateKey) =>
          prepareBitcoinSwapDeposit(
            owner.agreement,
            source,
            secp256k1.getPublicKey(privateKey, true),
            rate,
            maximumFee(),
          ),
      );
    }
  }
  if (
    ['ready', 'claim'].includes(owner.params.action) &&
    !priorAction &&
    evidence?.status !== 'confirmed'
  )
    throw new Error(
      'Bitcoin funding is missing, spent, reorged or does not yet have the agreed confirmations.',
    );
  if (owner.params.action === 'recover' && owner.params.retain) {
    if (saved.actions?.claim || saved.actions?.refund || saved.recovery)
      throw new Error(
        'This swap has a reserved disclosure or transfer. Resume it instead of retaining the shared output.',
      );
    if (evidence?.status !== 'confirmed')
      throw new Error('Recovering control requires the agreed confirmed, unspent Bitcoin deposit.');
    const settlement = await verifiedRecoverySettlement(owner, saved, secret);
    control = {
      round: String(settlement.round),
      transaction: bytesToHex(settlement.transaction.toByte()),
      txId: settlement.txId,
    };
    assertBitcoinRecoveredControl(control, owner.agreement, BigInt(owner.params.appId), owner.role);
  } else if (owner.params.action === 'recover') {
    if (!prepared.wallet || !snapshot) throw new Error('Select the Bitcoin recovery wallet.');
    if (saved.recovery) {
      if (
        saved.recovery.walletId !== prepared.wallet.id ||
        saved.recovery.payment.recipient !== prepared.wallet.address ||
        (owner.params.settlementTxId &&
          owner.params.settlementTxId !== saved.recovery.settlementTxId)
      )
        throw new Error('Resume recovery using the original wallet and settlement transaction.');
      payment = restorePayment(saved.recovery.payment);
      if (payment.fee > maximumFee()) throw new Error('Saved recovery fee exceeds this approval.');
    } else {
      const settlement = await verifiedRecoverySettlement(owner, saved, secret);
      const recovered = extractBitcoinRecoveryShare(
        owner.agreement,
        BigInt(owner.params.appId),
        owner.role,
        settlement.transaction,
        settlement.round,
        settlement.txId,
      );
      recovered.fill(0);
      payment = prepareBitcoinRecoveryPayment(
        owner.agreement,
        snapshot,
        prepared.wallet.address,
        await estimatedRate(),
        maximumFee(),
      );
    }
  }
  return {
    prepared,
    payment,
    control,
    settlement,
    evidence,
    recipientOptIn: funding?.recipientOptIn ?? priorAction?.unsigned.length === 3,
    asa: funding?.asa ?? null,
    reserved: Boolean(
      owner.params.action === 'deposit'
        ? saved.deposit
        : owner.params.action === 'recover'
          ? (saved.recovery ?? saved.control)
          : priorAction,
    ),
  };
}

async function verifiedRecoverySettlement(
  owner: Awaited<ReturnType<typeof context>>,
  saved: LifecycleJournal,
  secret: string,
) {
  if (!saved.deposit && !Object.keys(saved.actions ?? {}).length) {
    if (owner.role !== 'ali')
      throw new Error(
        'Original verified app context is unavailable. Restore the original Bitcoin swap backup.',
      );
    const deployment = await loadConfirmedBitcoinDeployment(
      owner.params.agreementDigest,
      secret,
      owner.site,
    );
    if (deployment.appId !== BigInt(owner.params.appId))
      throw new Error('Recovery app does not match the confirmed wallet deployment.');
  }
  const terminal = saved.actions?.claim ?? saved.actions?.refund ?? saved.actions?.punish;
  const terminalBytes = owner.params.action === 'inspect' ? terminal?.unsigned.at(-1) : undefined;
  const txId =
    owner.params.settlementTxId ??
    saved.control?.txId ??
    saved.recovery?.settlementTxId ??
    (terminalBytes
      ? algosdk.decodeUnsignedTransaction(base64ToBytes(terminalBytes)).txID()
      : undefined);
  if (!txId) throw new Error('Provide the confirmed counterparty settlement transaction ID.');
  if (saved.control?.txId === txId) {
    assertBitcoinRecoveredControl(
      saved.control,
      owner.agreement,
      BigInt(owner.params.appId),
      owner.role,
    );
    return {
      transaction: algosdk.decodeUnsignedTransaction(hexToBytes(saved.control.transaction)),
      round: BigInt(saved.control.round),
      txId,
    };
  }
  let round: bigint | undefined;
  try {
    const pending = await owner.algod.pendingTransactionInformation(txId).do(undefined, options());
    if (pending.poolError || pending.txn.txn.txID() !== txId)
      throw new Error('Settlement receipt does not match the requested transaction.');
    round = pending.confirmedRound;
  } catch (failure) {
    if (!failure || typeof failure !== 'object' || !('status' in failure) || failure.status !== 404)
      throw failure;
    const settings = await getNetworkSettings();
    const endpoint = settings.algorand.indexer;
    const history = await new algosdk.Indexer(endpoint.token, endpoint.server, endpoint.port)
      .lookupTransactionByID(txId)
      .do(undefined, options());
    if (history.transaction.id !== txId)
      throw new Error('Settlement history returned a different transaction.');
    round = history.transaction.confirmedRound;
  }
  if (!round || round > (await owner.algod.status().do(undefined, options())).lastRound)
    throw new Error('Bitcoin recovery requires a confirmed Algorand settlement.');
  const { block } = await owner.algod.block(round).do(undefined, options());
  if (
    block.header.round !== round ||
    bytesToBase64(block.header.genesisHash) !== owner.agreement.offer.payload.algoGenesisHash
  )
    throw new Error('Settlement block does not match the agreed Algorand network and round.');
  for (const entry of block.payset) {
    const stored = entry.signedTxn.signedTxn.txn;
    const encoded = new Map(stored.toEncodingData());
    if (!stored.genesisHash) encoded.set('gh', block.header.genesisHash);
    if (entry.hasGenesisID) encoded.set('gen', block.header.genesisID);
    const transaction = algosdk.Transaction.fromEncodingData(encoded);
    if (transaction.txID() === txId) return { transaction, round, txId };
  }
  throw new Error('Settlement transaction was not included in its claimed confirmed block.');
}

async function verifiedSettlementReceipt(
  owner: Awaited<ReturnType<typeof context>>,
  saved: LifecycleJournal,
  secret: string,
) {
  const confirmed = await verifiedRecoverySettlement(owner, saved, secret);
  const kind = verifyBitcoinSettlement(
    owner.agreement,
    BigInt(owner.params.appId),
    confirmed.transaction,
    confirmed.round,
    confirmed.txId,
  );
  return { kind, txId: confirmed.txId, confirmedRound: String(confirmed.round) };
}

export async function executeBitcoinRecovery(
  reviewed: ReviewedBitcoinLifecycle,
  secret: string,
  origin: string,
) {
  return navigator.locks.request(
    `leakswap-bitcoin-lifecycle:${reviewed.prepared.params.agreementDigest}`,
    async () => {
      const owner = await assertPrepared(reviewed.prepared, secret, origin);
      if (owner.params.action === 'recover' && owner.params.retain) {
        if (!reviewed.control || !reviewed.evidence)
          throw new Error('Review recovered Bitcoin control before approval.');
        const saved = await readJournal(owner, secret);
        if (saved.actions?.claim || saved.actions?.refund || saved.recovery)
          throw new Error('A disclosure or transfer is already reserved for this swap.');
        const client = await bitcoinClient(owner, secret);
        const evidence = inspectBitcoinSwapDeposit(
          owner.agreement,
          await client.getSnapshot(owner.deposit.address),
        );
        if (
          evidence.status !== 'confirmed' ||
          evidence.txid !== reviewed.evidence.txid ||
          evidence.outputIndex !== reviewed.evidence.outputIndex
        )
          throw new Error(
            'The recovered Bitcoin output changed or is no longer confirmed and unspent.',
          );
        const settlement = await verifiedRecoverySettlement(owner, saved, secret);
        const control = {
          round: String(settlement.round),
          transaction: bytesToHex(settlement.transaction.toByte()),
          txId: settlement.txId,
        };
        if (JSON.stringify(control) !== JSON.stringify(reviewed.control))
          throw new Error('The recovery settlement changed after review.');
        if (saved.control)
          return {
            ...evidence,
            agreementDigest: owner.params.agreementDigest,
            appId: owner.params.appId,
            action: 'recover',
            retained: true,
          };
        const recovered = extractBitcoinRecoveryShare(
          owner.agreement,
          BigInt(owner.params.appId),
          owner.role,
          settlement.transaction,
          settlement.round,
          settlement.txId,
        );
        let ownShare: Uint8Array | undefined;
        let combined: Uint8Array | undefined;
        try {
          ownShare = await unlockBitcoinSwapShare(
            owner.agreement.offer.payload,
            owner.role,
            owner.site,
            owner.role === 'ali'
              ? owner.agreement.offer.payload.aliPublicKey
              : owner.agreement.acceptance.payload.xinPublicKey,
            secret,
          );
          combined = combineSecp256k1PrivateKeys(ownShare, recovered);
          if (
            bytesToHex(secp256k1.getPublicKey(combined, true)) !==
            bytesToHex(owner.deposit.publicKey)
          )
            throw new Error('Recovered control does not match the agreed Bitcoin output.');
          saved.control = control;
          await assertPrepared(reviewed.prepared, secret, origin);
          await writeJournal(owner, saved, secret);
        } finally {
          recovered.fill(0);
          ownShare?.fill(0);
          combined?.fill(0);
        }
        return {
          ...evidence,
          agreementDigest: owner.params.agreementDigest,
          appId: owner.params.appId,
          action: 'recover',
          retained: true,
        };
      }
      const wallet = reviewed.prepared.wallet;
      if (owner.params.action !== 'recover' || !wallet || !reviewed.payment)
        throw new Error('Review Bitcoin recovery before approval.');
      const saved = await readJournal(owner, secret);
      const client = await bitcoinClient(owner, secret, wallet.id);
      if (saved.recovery) {
        if (
          saved.recovery.walletId !== wallet.id ||
          JSON.stringify(saved.recovery.payment) !== JSON.stringify(storePayment(reviewed.payment))
        )
          throw new Error(
            'Recovery retries must use the exact saved payment and destination wallet.',
          );
        const signed = BitcoinTransaction.fromRaw(hexToBytes(saved.recovery.signed));
        const received = await client.getSnapshot(wallet.address);
        const output = received.outputs.find(
          (candidate) =>
            candidate.txid === signed.id &&
            candidate.index === 0 &&
            candidate.amount === reviewed.payment!.amount,
        );
        if (output)
          return {
            agreementDigest: owner.params.agreementDigest,
            appId: owner.params.appId,
            action: 'recover',
            txid: signed.id,
            status: output.blockHeight === undefined ? 'pending' : 'confirmed',
            confirmations:
              output.blockHeight === undefined ? 0 : received.height - output.blockHeight + 1,
          };
      }
      const snapshot = await client.getSnapshot(owner.deposit.address);
      const evidence = inspectBitcoinSwapDeposit(owner.agreement, snapshot);
      if (
        evidence.status !== 'confirmed' ||
        !reviewed.evidence ||
        evidence.txid !== reviewed.evidence.txid ||
        evidence.outputIndex !== reviewed.evidence.outputIndex
      )
        throw new Error(
          'Recovery deposit is spent, reorged or no longer matches the reviewed outpoint. Do not replace uncertain recovery.',
        );
      const settlement = await verifiedRecoverySettlement(owner, saved, secret);
      if (!saved.recovery) {
        const recovered = extractBitcoinRecoveryShare(
          owner.agreement,
          BigInt(owner.params.appId),
          owner.role,
          settlement.transaction,
          settlement.round,
          settlement.txId,
        );
        let ownShare: Uint8Array | undefined;
        let combined: Uint8Array | undefined;
        try {
          ownShare = await unlockBitcoinSwapShare(
            owner.agreement.offer.payload,
            owner.role,
            owner.site,
            owner.role === 'ali'
              ? owner.agreement.offer.payload.aliPublicKey
              : owner.agreement.acceptance.payload.xinPublicKey,
            secret,
          );
          combined = combineSecp256k1PrivateKeys(ownShare, recovered);
          if (
            bytesToHex(secp256k1.getPublicKey(combined, true)) !==
              bytesToHex(owner.deposit.publicKey) ||
            reviewed.payment.recipient !== wallet.address ||
            reviewed.payment.sender !== owner.deposit.address ||
            reviewed.payment.change !== 0n ||
            reviewed.payment.amount + reviewed.payment.fee !==
              BigInt(owner.agreement.offer.payload.satoshis)
          )
            throw new Error(
              'Recovery key or destination does not match the agreed deposit and active Bitcoin wallet.',
            );
          const signed = signBitcoinPayment(reviewed.payment, combined);
          saved.recovery = {
            walletId: wallet.id,
            payment: storePayment(reviewed.payment),
            signed: bytesToHex(signed.transaction),
            settlementTxId: settlement.txId,
          };
          await writeJournal(owner, saved, secret);
        } finally {
          recovered.fill(0);
          ownShare?.fill(0);
          combined?.fill(0);
        }
      }
      await assertPrepared(reviewed.prepared, secret, origin);
      const final = inspectBitcoinSwapDeposit(
        owner.agreement,
        await client.getSnapshot(owner.deposit.address),
      );
      if (
        final.status !== 'confirmed' ||
        final.txid !== evidence.txid ||
        final.outputIndex !== evidence.outputIndex
      )
        throw new Error(
          'Bitcoin deposit changed before recovery broadcast. Resume only the saved recovery transaction.',
        );
      const raw = hexToBytes(saved.recovery.signed);
      const txid = BitcoinTransaction.fromRaw(raw).id;
      try {
        if ((await client.broadcast(raw)) !== txid)
          throw new Error('Bitcoin node returned a different recovery transaction ID.');
      } catch (failure) {
        console.error(
          'Bitcoin swap recovery broadcast outcome is uncertain',
          { txid, settlementTxId: settlement.txId },
          failure,
        );
        throw new Error(
          `Bitcoin recovery outcome is uncertain (${txid}). Resume only this saved transaction.`,
          { cause: failure },
        );
      }
      return {
        agreementDigest: owner.params.agreementDigest,
        appId: owner.params.appId,
        action: 'recover',
        txid,
        status: 'pending',
        confirmations: 0,
      };
    },
  );
}
export type ReviewedBitcoinLifecycle = Awaited<ReturnType<typeof reviewBitcoinLifecycle>>;

export async function executeBitcoinDeposit(
  reviewed: ReviewedBitcoinLifecycle,
  secret: string,
  origin: string,
) {
  return navigator.locks.request(
    `leakswap-bitcoin-lifecycle:${reviewed.prepared.params.agreementDigest}`,
    async () => {
      const owner = await assertPrepared(reviewed.prepared, secret, origin);
      if (owner.params.action !== 'deposit' || !reviewed.prepared.wallet || !reviewed.payment)
        throw new Error('Review Bitcoin deposit funding before approval.');
      const wallet = reviewed.prepared.wallet;
      const funding = await fundedApplication(owner);
      const saved = await readJournal(owner, secret);
      const client = await bitcoinClient(owner, secret, wallet.id);
      const destination = await client.getSnapshot(owner.deposit.address);
      if (saved.deposit) {
        if (
          saved.deposit.walletId !== wallet.id ||
          JSON.stringify(saved.deposit.payment) !== JSON.stringify(storePayment(reviewed.payment))
        )
          throw new Error('Bitcoin deposit retry must use the exact reserved payment.');
        const transaction = BitcoinTransaction.fromRaw(hexToBytes(saved.deposit.signed));
        const evidence = inspectBitcoinSwapDeposit(owner.agreement, destination);
        if (evidence.txid === transaction.id)
          return {
            ...evidence,
            agreementDigest: owner.params.agreementDigest,
            appId: owner.params.appId,
          };
        if (destination.outputs.length !== 0)
          throw new Error('A different Bitcoin deposit exists. Do not send another transaction.');
      } else if (destination.outputs.length !== 0)
        throw new Error('A second Bitcoin deposit is forbidden.');
      if (
        funding.ready ||
        funding.round + BigInt(owner.agreement.offer.payload.policy.fundingSafetyRounds) >=
          BigInt(owner.agreement.offer.payload.t0)
      )
        throw new Error('The escrow can no longer safely accept a Bitcoin deposit.');
      const source = await client.getSnapshot(wallet.address);
      const tx = BitcoinTransaction.fromPSBT(reviewed.payment.psbt);
      for (let index = 0; index < tx.inputsLength; index++) {
        const input = tx.getInput(index);
        const output = source.outputs.find(
          (candidate) =>
            candidate.txid === bytesToHex(input.txid!) && candidate.index === input.index,
        );
        if (
          !output ||
          output.amount !== input.witnessUtxo?.amount ||
          output.blockHeight === undefined ||
          source.height - output.blockHeight + 1 <
            owner.agreement.offer.payload.policy.confirmations
        )
          throw new Error(
            'A reviewed Bitcoin input was spent, reorged or is no longer mature. Do not replace uncertain funding.',
          );
      }
      if (!saved.deposit) {
        const signed = await withBitcoinWalletSigningKey(
          wallet.id,
          secret,
          async (current, privateKey) => {
            if (current.address !== reviewed.payment!.sender)
              throw new Error('Bitcoin deposit sender changed.');
            if (
              reviewed.payment!.recipient !== owner.deposit.address ||
              reviewed.payment!.amount !== BigInt(owner.agreement.offer.payload.satoshis)
            )
              throw new Error('Bitcoin deposit recipient or amount does not match the agreement.');
            return signBitcoinPayment(reviewed.payment!, privateKey);
          },
        );
        saved.deposit = {
          walletId: wallet.id,
          payment: storePayment(reviewed.payment),
          signed: bytesToHex(signed.transaction),
        };
        await writeJournal(owner, saved, secret);
      }
      await assertPrepared(reviewed.prepared, secret, origin);
      await fundedApplication(owner);
      const signed = hexToBytes(saved.deposit.signed);
      const txid = BitcoinTransaction.fromRaw(signed).id;
      try {
        if ((await client.broadcast(signed)) !== txid)
          throw new Error('Bitcoin node returned a different transaction ID.');
      } catch (failure) {
        console.error('Bitcoin swap deposit broadcast outcome is uncertain', { txid }, failure);
        throw new Error(
          `Bitcoin deposit outcome is uncertain (${txid}). Resume only this saved transaction; do not create another deposit.`,
          { cause: failure },
        );
      }
      return {
        ...inspectBitcoinSwapDeposit(
          owner.agreement,
          await client.getSnapshot(owner.deposit.address),
        ),
        txid,
        agreementDigest: owner.params.agreementDigest,
        appId: owner.params.appId,
      };
    },
  );
}

function assertContractRecord(
  record: ContractRecord,
  owner: Awaited<ReturnType<typeof context>>,
  action: BitcoinContractAction,
) {
  return assertBitcoinContractRecord(record, owner.agreement, BigInt(owner.params.appId), action);
}

async function contractReceipt(
  owner: Awaited<ReturnType<typeof context>>,
  transactions: algosdk.Transaction[],
) {
  const txIds = transactions.map((transaction) => transaction.txID());
  const pending = await Promise.all(
    txIds.map(async (txid) => {
      try {
        return await owner.algod.pendingTransactionInformation(txid).do(undefined, options());
      } catch (failure) {
        if (failure && typeof failure === 'object' && 'status' in failure && failure.status === 404)
          return null;
        throw failure;
      }
    }),
  );
  if (!pending.some((entry) => entry?.confirmedRound)) return null;
  const round = pending[0]?.confirmedRound;
  if (
    !round ||
    pending.some(
      (entry, index) =>
        !entry ||
        entry.confirmedRound !== round ||
        entry.poolError ||
        entry.txn.txn.txID() !== txIds[index] ||
        round < transactions[index].firstValid ||
        round > transactions[index].lastValid,
    )
  )
    throw new Error('Bitcoin action confirmation does not match the saved atomic group.');
  return {
    agreementDigest: owner.params.agreementDigest,
    appId: owner.params.appId,
    action: owner.params.action,
    txIds,
    txId: txIds.at(-1),
    confirmedRound: String(round),
  };
}

export async function executeBitcoinContractAction(
  reviewed: ReviewedBitcoinLifecycle,
  secret: string,
  origin: string,
) {
  return navigator.locks.request(
    `leakswap-bitcoin-lifecycle:${reviewed.prepared.params.agreementDigest}`,
    async () => {
      const owner = await assertPrepared(reviewed.prepared, secret, origin);
      const action = owner.params.action as BitcoinContractAction;
      if (!['ready', 'claim', 'refund', 'punish'].includes(action))
        throw new Error('Invalid Bitcoin contract operation.');
      const saved = await readJournal(owner, secret);
      let record = saved.actions?.[action];
      let transactions = record ? assertContractRecord(record, owner, action) : null;
      if (transactions) {
        if (transactions.at(-1)!.fee > BigInt(owner.params.maxFeeMicroAlgos))
          throw new Error('Saved action fee exceeds this approval.');
        const receipt = await contractReceipt(owner, transactions);
        if (receipt) return receipt;
      }
      const active = async () => {
        await assertPrepared(reviewed.prepared, secret, origin);
        const funding = await fundedApplication(owner);
        if (
          funding.recipientOptIn !== reviewed.recipientOptIn ||
          (funding.asa && funding.asa.amount !== reviewed.asa?.amount)
        )
          throw new Error('ASA funding or recipient opt-in changed after review.');
        if (
          transactions &&
          (funding.round >= transactions[0].lastValid ||
            funding.round + 1n < transactions[0].firstValid)
        )
          throw new Error(
            'Saved Bitcoin action validity expired. Inspect its transaction IDs; no replacement is allowed.',
          );
        if (action === 'ready' || action === 'claim') {
          const client = await bitcoinClient(owner, secret);
          const evidence = inspectBitcoinSwapDeposit(
            owner.agreement,
            await client.getSnapshot(owner.deposit.address),
          );
          if (
            evidence.status !== 'confirmed' ||
            !reviewed.evidence ||
            evidence.txid !== reviewed.evidence.txid ||
            evidence.outputIndex !== reviewed.evidence.outputIndex
          )
            throw new Error('Bitcoin funding changed, was spent or reorged after review.');
        }
        return funding;
      };
      const funding = await active();
      if (!record) {
        if (action !== 'ready' && Object.keys(saved.actions ?? {}).some((key) => key !== 'ready'))
          throw new Error(
            'A terminal Bitcoin settlement is already reserved. Resume that exact operation.',
          );
        assertBitcoinContractActionPolicy(
          owner.agreement,
          BigInt(owner.params.appId),
          action,
          owner.suggested,
          funding.round,
          funding.ready,
          BigInt(owner.params.maxFeeMicroAlgos),
          funding.recipientOptIn,
        );
        let signature: Uint8Array | undefined;
        try {
          if (action === 'claim' || action === 'refund') {
            const share = await unlockBitcoinSwapShare(
              owner.agreement.offer.payload,
              owner.role,
              owner.site,
              owner.role === 'ali'
                ? owner.agreement.offer.payload.aliPublicKey
                : owner.agreement.acceptance.payload.xinPublicKey,
              secret,
            );
            try {
              signature = leakySignSecp256k1(
                secp256k1SettlementDigest(
                  algosdk.getApplicationAddress(BigInt(owner.params.appId)).publicKey,
                ),
                share,
              );
            } finally {
              share.fill(0);
            }
          }
          transactions = buildBitcoinContractAction(
            owner.agreement,
            BigInt(owner.params.appId),
            action,
            owner.suggested,
            funding.round,
            funding.ready,
            BigInt(owner.params.maxFeeMicroAlgos),
            signature,
            funding.recipientOptIn,
          );
          const sponsor = bitcoinSwapSponsor(BigInt(owner.params.appId), owner.agreement);
          const signed = [
            algosdk.signLogicSigTransactionObject(transactions[0], sponsor).blob,
            ...(await signRawTransactions(
              secret,
              0,
              transactions.slice(1).map((transaction) => transaction.toByte()),
            )),
          ];
          record = {
            round: String(funding.round),
            ready: funding.ready,
            unsigned: transactions.map((txn) => bytesToBase64(txn.toByte())),
            signed: signed.map(bytesToBase64),
          };
          assertContractRecord(record, owner, action);
          saved.actions ??= {};
          saved.actions[action] = record;
          await writeJournal(owner, saved, secret);
        } finally {
          signature?.fill(0);
        }
      }
      if (!transactions || !record) throw new Error('Bitcoin action journal is unavailable.');
      await active();
      const simulation = await owner.algod
        .simulateTransactions(
          new algosdk.modelsv2.SimulateRequest({
            txnGroups: [
              new algosdk.modelsv2.SimulateRequestTransactionGroup({
                txns: record.signed.map((value) =>
                  algosdk.decodeSignedTransaction(base64ToBytes(value)),
                ),
              }),
            ],
          }),
        )
        .do(undefined, options());
      if (simulation.txnGroups.length !== 1 || simulation.txnGroups[0].failureMessage)
        throw new Error(
          `Bitcoin action simulation failed${action === 'claim' || action === 'refund' ? '; treat the dedicated swap share as disclosed to the node' : ''}.`,
        );
      await active();
      try {
        await owner.algod
          .sendRawTransaction(record.signed.map(base64ToBytes))
          .do(undefined, options());
        await algosdk.waitForConfirmation(owner.algod, transactions.at(-1)!.txID(), 4);
        const receipt = await contractReceipt(owner, transactions);
        if (!receipt) throw new Error('Bitcoin action confirmation is unavailable.');
        return receipt;
      } catch (failure) {
        console.error(
          'Bitcoin swap contract submission or confirmation is uncertain',
          { txIds: transactions.map((txn) => txn.txID()), action },
          failure,
        );
        throw new Error(
          'Bitcoin action outcome is uncertain. Resume only the saved signed group; inspect its transaction IDs before any other action.',
          { cause: failure },
        );
      }
    },
  );
}

export async function executeBitcoinLifecycle(
  reviewed: ReviewedBitcoinLifecycle,
  secret: string,
  origin: string,
): Promise<BitcoinLifecycleResult> {
  const action = reviewed.prepared.params.action;
  if (action === 'inspect') {
    const owner = await assertPrepared(reviewed.prepared, secret, origin);
    const settlement = await verifiedSettlementReceipt(
      owner,
      await readJournal(owner, secret),
      secret,
    );
    if (!reviewed.settlement || JSON.stringify(settlement) !== JSON.stringify(reviewed.settlement))
      throw new Error('The confirmed settlement changed. Review it again.');
    return {
      agreementDigest: owner.params.agreementDigest,
      appId: owner.params.appId,
      action,
      settlement,
    };
  }
  if (action === 'confirmations') {
    const owner = await assertPrepared(reviewed.prepared, secret, origin);
    const client = await bitcoinClient(owner, secret);
    return {
      ...inspectBitcoinSwapDeposit(
        owner.agreement,
        await client.getSnapshot(owner.deposit.address),
      ),
      agreementDigest: owner.params.agreementDigest,
      appId: owner.params.appId,
      action,
    };
  }
  if (action === 'deposit')
    return { ...(await executeBitcoinDeposit(reviewed, secret, origin)), action };
  if (action === 'recover')
    return {
      ...(await executeBitcoinRecovery(reviewed, secret, origin)),
      action,
    } as BitcoinLifecycleResult;
  return { ...(await executeBitcoinContractAction(reviewed, secret, origin)), action };
}
