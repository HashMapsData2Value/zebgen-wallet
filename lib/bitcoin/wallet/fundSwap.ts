import algosdk from 'algosdk';
import { browser } from 'wxt/browser';
import type { BitcoinSwapAgreement } from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import { bytesToBase64, base64ToBytes } from '../../provider/base64';
import { swapOrigin } from '../../provider/swapOrigin';
import { assertConnectionAccounts } from '../../provider/connectionApproval';
import { getNetworkSettings } from '../../network/networkStore';
import {
  deriveActiveSeedAlgoAddressAtIndex,
  signRawTransactions,
} from '../../algorand/wallet/algoWallet';
import { decryptSeed, encryptSeed } from '../../wallet/seedVault';
import { loadConfirmedBitcoinDeployment } from './deploySwap';
import { assertBitcoinSwapApplication } from '../deployment';
import {
  assertBitcoinFundingJournal,
  assertBitcoinSwapFunding,
  bitcoinSwapSponsor,
  buildBitcoinSwapFunding,
  type BitcoinFundingJournal,
  type BitcoinFundingPhase,
} from '../funding';

export interface BitcoinFundingParams {
  agreementDigest: string;
  maxFeeMicroAlgos: string;
}
export interface BitcoinFundingReceipt {
  phase: BitcoinFundingPhase;
  agreementDigest: string;
  appId: string;
  appAddress: string;
  sponsorAddress: string;
  fundingTxIds: string[];
  confirmedRound: string;
}
export interface PreparedBitcoinFunding {
  phase: BitcoinFundingPhase;
  agreement: BitcoinSwapAgreement;
  params: BitcoinFundingParams;
  origin: string;
  settings: string;
  appId: string;
  deploymentTxId: string;
  unsigned: Uint8Array[];
  reserved: boolean;
}
const options = () => ({ signal: AbortSignal.timeout(15_000) });
const keyFor = (
  agreement: BitcoinSwapAgreement,
  digest: string,
  phase: BitcoinFundingPhase = 'fund',
) =>
  `${phase === 'initialize' ? 'leakswapBitcoinInitialization' : 'leakswapBitcoinFunding'}:${agreement.offer.payload.algoGenesisHash}:${digest}`;

async function readJournal(key: string, secret: string): Promise<BitcoinFundingJournal | null> {
  const envelope = (await browser.storage.local.get(key))[key] as
    | Record<string, unknown>
    | undefined;
  if (envelope === undefined) return null;
  const bytes = (value: unknown, min: number, max = min): value is number[] =>
    Array.isArray(value) &&
    value.length >= min &&
    value.length <= max &&
    value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255);
  if (
    !envelope ||
    typeof envelope !== 'object' ||
    Object.keys(envelope).sort().join(',') !== 'ciphertext,iv,salt,version' ||
    envelope.version !== 1 ||
    !bytes(envelope.ciphertext, 16, 100000) ||
    !bytes(envelope.salt, 16) ||
    !bytes(envelope.iv, 12)
  )
    throw new Error('Invalid encrypted Bitcoin funding journal.');
  const plaintext = await decryptSeed(
    new Uint8Array(envelope.ciphertext).buffer,
    secret,
    new Uint8Array(envelope.salt),
    new Uint8Array(envelope.iv),
  );
  try {
    return JSON.parse(new TextDecoder().decode(plaintext)) as BitcoinFundingJournal;
  } finally {
    plaintext.fill(0);
  }
}

async function writeJournal(key: string, record: BitcoinFundingJournal, secret: string) {
  const plaintext = new TextEncoder().encode(JSON.stringify(record));
  try {
    const encrypted = await encryptSeed(plaintext, secret);
    await browser.storage.local.set({
      [key]: {
        version: 1,
        ciphertext: Array.from(new Uint8Array(encrypted.encryptedSeed)),
        salt: Array.from(encrypted.salt),
        iv: Array.from(encrypted.iv),
      },
    });
  } finally {
    plaintext.fill(0);
  }
}

async function context(params: BitcoinFundingParams, secret: string, origin: string) {
  if (
    !params ||
    !/^[0-9a-f]{64}$/.test(params.agreementDigest) ||
    !/^[1-9][0-9]{0,6}$/.test(params.maxFeeMicroAlgos) ||
    BigInt(params.maxFeeMicroAlgos) > 1_000_000n
  )
    throw new Error('Invalid Bitcoin escrow funding request.');
  return loadConfirmedBitcoinDeployment(params.agreementDigest, secret, swapOrigin(origin));
}

async function confirmedRound(
  owner: Awaited<ReturnType<typeof context>>,
  transactions: algosdk.Transaction[],
) {
  const pending = await Promise.all(
    transactions.map(async (transaction) => {
      try {
        return await owner.algod
          .pendingTransactionInformation(transaction.txID())
          .do(undefined, options());
      } catch (error) {
        if (error && typeof error === 'object' && 'status' in error && error.status === 404)
          return null;
        throw error;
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
        entry.txn.txn.txID() !== transactions[index].txID() ||
        round < transactions[index].firstValid ||
        round > transactions[index].lastValid ||
        Boolean(entry.poolError),
    )
  )
    throw new Error('Bitcoin funding confirmation does not match the reserved atomic group.');
  return round;
}

async function initializedFunding(owner: Awaited<ReturnType<typeof context>>, secret: string) {
  const saved = await readJournal(
    keyFor(owner.agreement, owner.agreement.acceptance.payload.offerDigest, 'initialize'),
    secret,
  );
  if (!saved) return false;
  const transactions = assertBitcoinFundingJournal(
    saved,
    owner.agreement,
    owner.site,
    owner.appId,
    owner.deploymentTxId,
    1_000_000n,
    'initialize',
  );
  const round = await confirmedRound(owner, transactions);
  if (round && !saved.signed)
    throw new Error('Confirmed ASA initialization is missing its signed journal.');
  return Boolean(round);
}

async function assertUnfunded(
  owner: Awaited<ReturnType<typeof context>>,
  phase: BitcoinFundingPhase,
) {
  const app = await owner.algod.getApplicationByID(owner.appId).do(undefined, options());
  if (assertBitcoinSwapApplication(app, owner.appId, owner.agreement))
    throw new Error('A Ready Bitcoin escrow cannot be funded again.');
  const appAddress = algosdk.getApplicationAddress(owner.appId);
  const sponsor = bitcoinSwapSponsor(owner.appId, owner.agreement).address();
  const [escrow, reserve] = await Promise.all([
    owner.algod.accountInformation(appAddress).do(undefined, options()),
    owner.algod.accountInformation(sponsor).do(undefined, options()),
  ]);
  const terms = owner.agreement.offer.payload.escrow;
  if (terms.contract === 'asa-secp256k1') {
    const initialized =
      app.params?.globalState?.find(
        (entry) => new TextDecoder().decode(entry.key) === 'initialized',
      )?.value.uint === 1n;
    const assetId = BigInt(terms.asset.id);
    const asset = await owner.algod.getAssetByID(assetId).do(undefined, options());
    const source = await owner.algod
      .accountInformation(owner.agreement.offer.payload.aliAlgoAddress)
      .do(undefined, options());
    const holding = source.assets?.find((entry) => entry.assetId === assetId);
    const escrowHolding = escrow.assets?.find((entry) => entry.assetId === assetId);
    if (
      asset.index !== assetId ||
      !asset.params ||
      asset.params.decimals !== 6 ||
      asset.params.defaultFrozen ||
      !holding ||
      holding.isFrozen ||
      holding.amount < BigInt(terms.asset.amount)
    )
      throw new Error('Agreed ASA parameters or holder balance are unavailable or frozen.');
    if (
      phase === 'initialize'
        ? initialized || Boolean(escrowHolding) || Boolean(escrow.assets?.length)
        : !initialized ||
          !escrowHolding ||
          escrowHolding.isFrozen ||
          escrowHolding.amount !== 0n ||
          escrow.assets?.length !== 1
    )
      throw new Error(
        'ASA escrow initialization or holding changed; a second deposit is forbidden.',
      );
  }
  if (
    escrow.amount !== (terms.contract === 'asa-secp256k1' && phase === 'fund' ? 200_000n : 0n) ||
    reserve.amount !== 0n
  )
    throw new Error(
      'This Bitcoin escrow or sponsor already has funds. Inspect its history; a second funding group is forbidden.',
    );
}

export async function prepareBitcoinSwapFunding(
  params: BitcoinFundingParams,
  secret: string,
  origin: string,
): Promise<PreparedBitcoinFunding> {
  const owner = await context(params, secret, origin);
  const phase: BitcoinFundingPhase =
    owner.agreement.offer.payload.escrow.contract === 'asa-secp256k1' &&
    !(await initializedFunding(owner, secret))
      ? 'initialize'
      : 'fund';
  if (
    phase === 'initialize' &&
    (await readJournal(keyFor(owner.agreement, params.agreementDigest), secret))
  )
    throw new Error('ASA funding requires its confirmed initialization journal.');
  const saved = await readJournal(keyFor(owner.agreement, params.agreementDigest, phase), secret);
  if (!saved) await assertUnfunded(owner, phase);
  const transactions = saved
    ? assertBitcoinFundingJournal(
        saved,
        owner.agreement,
        owner.site,
        owner.appId,
        owner.deploymentTxId,
        BigInt(params.maxFeeMicroAlgos),
        phase,
      )
    : buildBitcoinSwapFunding(
        owner.agreement,
        owner.appId,
        owner.suggested,
        Number((await owner.algod.status().do(undefined, options())).lastRound),
        BigInt(params.maxFeeMicroAlgos),
        phase,
      );
  return {
    phase,
    agreement: owner.agreement,
    params: { ...params },
    origin: owner.site,
    settings: owner.settings,
    appId: owner.appId.toString(),
    deploymentTxId: owner.deploymentTxId,
    unsigned: transactions.map((transaction) => transaction.toByte()),
    reserved: Boolean(saved),
  };
}

export async function fundBitcoinSwap(
  prepared: PreparedBitcoinFunding,
  secret: string,
  origin: string,
): Promise<BitcoinFundingReceipt> {
  return navigator.locks.request(
    `leakswap-bitcoin-fund:${prepared.params.agreementDigest}`,
    async () => {
      const owner = await context(prepared.params, secret, origin);
      if (
        prepared.origin !== owner.site ||
        prepared.settings !== owner.settings ||
        prepared.appId !== owner.appId.toString() ||
        prepared.deploymentTxId !== owner.deploymentTxId
      )
        throw new Error('Bitcoin funding context changed after review.');
      const transactions = prepared.unsigned.map((value) =>
        algosdk.decodeUnsignedTransaction(value),
      );
      assertBitcoinSwapFunding(
        transactions,
        owner.agreement,
        owner.appId,
        BigInt(prepared.params.maxFeeMicroAlgos),
        prepared.phase,
      );
      const key = keyFor(owner.agreement, prepared.params.agreementDigest, prepared.phase);
      let record = await readJournal(key, secret);
      if (record) {
        const reserved = assertBitcoinFundingJournal(
          record,
          owner.agreement,
          owner.site,
          owner.appId,
          owner.deploymentTxId,
          BigInt(prepared.params.maxFeeMicroAlgos),
          prepared.phase,
        );
        if (
          reserved.some((transaction, index) => transaction.txID() !== transactions[index].txID())
        )
          throw new Error(
            'This agreement already has a different reserved funding group. Reopen its review.',
          );
      }
      const txIds = transactions.map((transaction) => transaction.txID());
      const receipt = (
        pending: algosdk.modelsv2.PendingTransactionResponse[],
      ): BitcoinFundingReceipt => {
        if (
          pending.length !== 2 ||
          !pending[0].confirmedRound ||
          pending.some(
            (value, index) =>
              !value.confirmedRound ||
              value.confirmedRound !== pending[0].confirmedRound ||
              value.txn.txn.txID() !== txIds[index] ||
              value.confirmedRound < transactions[index].firstValid ||
              value.confirmedRound > transactions[index].lastValid ||
              Boolean(value.poolError),
          )
        )
          throw new Error('Bitcoin funding confirmation does not match the reserved atomic group.');
        return {
          phase: prepared.phase,
          agreementDigest: prepared.params.agreementDigest,
          appId: owner.appId.toString(),
          appAddress: algosdk.getApplicationAddress(owner.appId).toString(),
          sponsorAddress: bitcoinSwapSponsor(owner.appId, owner.agreement).address().toString(),
          fundingTxIds: txIds,
          confirmedRound: pending[0].confirmedRound.toString(),
        };
      };
      if (record) {
        try {
          const pending = await Promise.all(
            txIds.map((txId) =>
              owner.algod.pendingTransactionInformation(txId).do(undefined, options()),
            ),
          );
          if (pending.some((value) => value.confirmedRound)) return receipt(pending);
        } catch (error) {
          if (!error || typeof error !== 'object' || !('status' in error) || error.status !== 404)
            throw error;
        }
      }
      const assertActive = async () => {
        await assertConnectionAccounts(owner.site, prepared.params);
        if (
          (await deriveActiveSeedAlgoAddressAtIndex(secret, 0)).algoAddress !==
            owner.agreement.offer.payload.aliAlgoAddress ||
          JSON.stringify(await getNetworkSettings()) !== prepared.settings
        )
          throw new Error('Wallet or network changed during Bitcoin escrow funding.');
        const round = (await owner.algod.status().do(undefined, options())).lastRound;
        if (
          round < transactions[0].firstValid ||
          round >= transactions[0].lastValid ||
          BigInt(owner.agreement.offer.payload.t0) - round <=
            BigInt(owner.agreement.offer.payload.policy.fundingSafetyRounds)
        )
          throw new Error(
            `Reserved funding validity or safety window expired. Check transactions ${txIds.join(', ')}; a second funding group is forbidden.`,
          );
        if (
          owner.agreement.offer.payload.escrow.contract === 'asa-secp256k1' &&
          prepared.phase === 'fund' &&
          !(await initializedFunding(owner, secret))
        )
          throw new Error('ASA funding requires its confirmed initialization journal.');
        await assertUnfunded(owner, prepared.phase);
      };
      await assertActive();
      const balance = await owner.algod
        .accountInformation(transactions[0].sender)
        .do(undefined, options());
      const total = transactions.reduce(
        (amount, transaction) => amount + (transaction.payment?.amount ?? 0n) + transaction.fee,
        0n,
      );
      if (balance.amount - balance.minBalance < total)
        throw new Error(
          'Insufficient ALGO for the agreed escrow, sponsor reserve and funding fees.',
        );
      const simulation = await owner.algod
        .simulateTransactions(
          new algosdk.modelsv2.SimulateRequest({
            allowEmptySignatures: true,
            txnGroups: [
              new algosdk.modelsv2.SimulateRequestTransactionGroup({
                txns: transactions.map((txn) => new algosdk.SignedTransaction({ txn })),
              }),
            ],
          }),
        )
        .do(undefined, options());
      if (simulation.txnGroups.length !== 1 || simulation.txnGroups[0].failureMessage)
        throw new Error(
          `Bitcoin funding simulation rejected: ${simulation.txnGroups[0]?.failureMessage ?? 'missing result'}`,
        );
      await assertActive();
      record ??= {
        version: 1,
        agreementDigest: prepared.params.agreementDigest,
        algoGenesisHash: owner.agreement.offer.payload.algoGenesisHash,
        algoAddress: owner.agreement.offer.payload.aliAlgoAddress,
        origin: owner.site,
        appId: owner.appId.toString(),
        deploymentTxId: owner.deploymentTxId,
        unsigned: prepared.unsigned.map(bytesToBase64),
      };
      await writeJournal(key, record, secret);
      if (!record.signed) {
        record.signed = (await signRawTransactions(secret, 0, prepared.unsigned)).map(
          bytesToBase64,
        );
        assertBitcoinFundingJournal(
          record,
          owner.agreement,
          owner.site,
          owner.appId,
          owner.deploymentTxId,
          BigInt(prepared.params.maxFeeMicroAlgos),
          prepared.phase,
        );
        await writeJournal(key, record, secret);
      }
      await assertActive();
      try {
        await owner.algod
          .sendRawTransaction(record.signed.map(base64ToBytes))
          .do(undefined, options());
        await algosdk.waitForConfirmation(owner.algod, txIds[0], 4);
        return receipt(
          await Promise.all(
            txIds.map((txId) =>
              owner.algod.pendingTransactionInformation(txId).do(undefined, options()),
            ),
          ),
        );
      } catch (error) {
        console.error('Bitcoin escrow funding submission or confirmation failed', { txIds }, error);
        throw new Error(
          `Bitcoin funding submission is uncertain. Check transactions ${txIds.join(', ')}; retrying can only resume the same funding group.`,
        );
      }
    },
  );
}
