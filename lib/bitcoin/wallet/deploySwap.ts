import algosdk from 'algosdk';
import { browser } from 'wxt/browser';
import {
  bitcoinOfferDigest,
  type BitcoinSwapAgreement,
} from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import { getNetworkSettings } from '../../network/networkStore';
import { verifyAlgorandGenesis } from '../../network/chainIdentity';
import { assertConnectionAccounts } from '../../provider/connectionApproval';
import { swapOrigin } from '../../provider/swapOrigin';
import { bytesToBase64, base64ToBytes } from '../../provider/base64';
import {
  deriveActiveSeedAlgoAddressAtIndex,
  signRawTransactions,
} from '../../algorand/wallet/algoWallet';
import { loadAcceptedBitcoinSwap } from '../../wallet/swapHandshakeVault';
import { decryptSeed, encryptSeed } from '../../wallet/seedVault';
import {
  assertBitcoinDeploymentJournal as assertJournal,
  assertBitcoinDeploymentTransaction,
  assertBitcoinDeploymentResources,
  buildBitcoinSwapDeployment,
  type BitcoinDeploymentJournal as DeploymentJournal,
} from '../deployment';

export interface BitcoinDeploymentParams {
  agreementDigest: string;
  maxFeeMicroAlgos: string;
}
export interface BitcoinDeploymentReceipt {
  agreementDigest: string;
  deploymentTxId: string;
  appId: string;
  appAddress: string;
  confirmedRound: string;
}
export interface PreparedBitcoinDeployment {
  agreement: BitcoinSwapAgreement;
  params: BitcoinDeploymentParams;
  origin: string;
  settings: string;
  unsigned: Uint8Array;
  reserved: boolean;
}

const options = () => ({ signal: AbortSignal.timeout(15_000) });
const journalKey = (agreement: BitcoinSwapAgreement) =>
  `leakswapBitcoinDeployment:${agreement.offer.payload.algoGenesisHash}:${bitcoinOfferDigest(agreement.offer.payload)}`;

async function readJournal(key: string, secret: string): Promise<DeploymentJournal | null> {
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
    !bytes(envelope.ciphertext, 16, 50000) ||
    !bytes(envelope.salt, 16) ||
    !bytes(envelope.iv, 12)
  )
    throw new Error('Invalid encrypted Bitcoin deployment journal.');
  const plaintext = await decryptSeed(
    new Uint8Array(envelope.ciphertext).buffer,
    secret,
    new Uint8Array(envelope.salt),
    new Uint8Array(envelope.iv),
  );
  try {
    const record = JSON.parse(new TextDecoder().decode(plaintext)) as DeploymentJournal;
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
      key !== `leakswapBitcoinDeployment:${record.algoGenesisHash}:${record.agreementDigest}`
    )
      throw new Error('Invalid Bitcoin deployment journal binding.');
    return record;
  } finally {
    plaintext.fill(0);
  }
}

async function writeJournal(key: string, record: DeploymentJournal, secret: string) {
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

async function context(params: BitcoinDeploymentParams, secret: string, origin: string) {
  if (
    !params ||
    !/^[0-9a-f]{64}$/.test(params.agreementDigest) ||
    !/^[1-9][0-9]{0,6}$/.test(params.maxFeeMicroAlgos) ||
    BigInt(params.maxFeeMicroAlgos) > 1_000_000n
  )
    throw new Error('Invalid Bitcoin deployment request.');
  const site = swapOrigin(origin);
  await assertConnectionAccounts(site, params);
  const agreement = await loadAcceptedBitcoinSwap(params.agreementDigest, secret, site);
  if (
    (await deriveActiveSeedAlgoAddressAtIndex(secret, 0)).algoAddress !==
    agreement.offer.payload.aliAlgoAddress
  )
    throw new Error(
      agreement.offer.payload.escrow.contract === 'asa-secp256k1'
        ? 'Only the agreed ASA holder may deploy this Bitcoin swap.'
        : 'Only the agreed ALGO holder may deploy this Bitcoin swap.',
    );
  const settings = await getNetworkSettings();
  const endpoint = settings.algorand.algod;
  const algod = new algosdk.Algodv2(endpoint.token, endpoint.server, endpoint.port);
  const suggested = await algod.getTransactionParams().do(undefined, options());
  verifyAlgorandGenesis(settings.algorand.network, suggested.genesisID ?? '', endpoint.server);
  if (
    !suggested.genesisHash ||
    bytesToBase64(suggested.genesisHash) !== agreement.offer.payload.algoGenesisHash
  )
    throw new Error('Bitcoin deployment node does not match the agreed Algorand network.');
  return { agreement, site, settings: JSON.stringify(settings), algod, suggested };
}

async function assertResources(owner: Awaited<ReturnType<typeof context>>, fee: bigint) {
  const terms = owner.agreement.offer.payload.escrow;
  const [account, asset] = await Promise.all([
    owner.algod
      .accountInformation(owner.agreement.offer.payload.aliAlgoAddress)
      .do(undefined, options()),
    terms.contract === 'asa-secp256k1'
      ? owner.algod.getAssetByID(BigInt(terms.asset.id)).do(undefined, options())
      : undefined,
  ]);
  assertBitcoinDeploymentResources(owner.agreement, fee, account, asset);
}

export async function prepareBitcoinSwapDeployment(
  params: BitcoinDeploymentParams,
  secret: string,
  origin: string,
): Promise<PreparedBitcoinDeployment> {
  const owner = await context(params, secret, origin);
  const saved = await readJournal(journalKey(owner.agreement), secret);
  const transaction = saved
    ? assertJournal(saved, owner.agreement, owner.site, BigInt(params.maxFeeMicroAlgos))
    : buildBitcoinSwapDeployment(
        owner.agreement,
        owner.suggested,
        Number((await owner.algod.status().do(undefined, options())).lastRound),
        BigInt(params.maxFeeMicroAlgos),
      );
  if (!saved) await assertResources(owner, transaction.fee);
  return {
    agreement: owner.agreement,
    params: { ...params },
    origin: owner.site,
    settings: owner.settings,
    unsigned: transaction.toByte(),
    reserved: Boolean(saved),
  };
}

export async function loadConfirmedBitcoinDeployment(
  agreementDigest: string,
  secret: string,
  origin: string,
) {
  const owner = await context({ agreementDigest, maxFeeMicroAlgos: '1000000' }, secret, origin);
  const record = await readJournal(journalKey(owner.agreement), secret);
  if (!record?.signed) throw new Error('Deploy and confirm this agreement before funding it.');
  const transaction = assertJournal(record, owner.agreement, owner.site, 1_000_000n);
  const pending = await owner.algod
    .pendingTransactionInformation(transaction.txID())
    .do(undefined, options());
  if (
    !pending.confirmedRound ||
    !pending.applicationIndex ||
    pending.txn.txn.txID() !== transaction.txID()
  )
    throw new Error(
      'Bitcoin swap deployment is not confirmed or does not match the reserved transaction.',
    );
  return { ...owner, appId: pending.applicationIndex, deploymentTxId: transaction.txID() };
}

export async function deployBitcoinSwap(
  prepared: PreparedBitcoinDeployment,
  secret: string,
  origin: string,
): Promise<BitcoinDeploymentReceipt> {
  const site = swapOrigin(origin);
  return navigator.locks.request(
    `leakswap-bitcoin-deploy:${prepared.params.agreementDigest}`,
    async () => {
      const owner = await context(prepared.params, secret, site);
      if (
        owner.settings !== prepared.settings ||
        site !== prepared.origin ||
        bitcoinOfferDigest(prepared.agreement.offer.payload) !== prepared.params.agreementDigest
      )
        throw new Error('Bitcoin deployment context changed after review.');
      const key = journalKey(owner.agreement);
      let record = await readJournal(key, secret);
      const transaction = algosdk.decodeUnsignedTransaction(prepared.unsigned);
      assertBitcoinDeploymentTransaction(
        transaction,
        owner.agreement,
        BigInt(prepared.params.maxFeeMicroAlgos),
      );
      if (
        record &&
        assertJournal(
          record,
          owner.agreement,
          site,
          BigInt(prepared.params.maxFeeMicroAlgos),
        ).txID() !== transaction.txID()
      )
        throw new Error(
          'This agreement already has a different reserved deployment. Reopen its review.',
        );
      const txId = transaction.txID();
      const receipt = (
        pending: algosdk.modelsv2.PendingTransactionResponse,
      ): BitcoinDeploymentReceipt => {
        if (!pending.confirmedRound || !pending.applicationIndex || pending.txn.txn.txID() !== txId)
          throw new Error(
            'Bitcoin deployment confirmation does not match the reserved transaction.',
          );
        return {
          agreementDigest: prepared.params.agreementDigest,
          deploymentTxId: txId,
          appId: pending.applicationIndex.toString(),
          appAddress: algosdk.getApplicationAddress(pending.applicationIndex).toString(),
          confirmedRound: pending.confirmedRound.toString(),
        };
      };
      if (record) {
        try {
          const pending = await owner.algod
            .pendingTransactionInformation(txId)
            .do(undefined, options());
          if (pending.confirmedRound) return receipt(pending);
        } catch (error) {
          if (!error || typeof error !== 'object' || !('status' in error) || error.status !== 404)
            throw error;
        }
      }
      const assertActive = async () => {
        await assertConnectionAccounts(site, prepared.params);
        if (
          (await deriveActiveSeedAlgoAddressAtIndex(secret, 0)).algoAddress !==
            transaction.sender.toString() ||
          JSON.stringify(await getNetworkSettings()) !== prepared.settings
        )
          throw new Error('Wallet or network changed during Bitcoin deployment.');
        const round = (await owner.algod.status().do(undefined, options())).lastRound;
        if (
          round < transaction.firstValid ||
          round >= transaction.lastValid ||
          BigInt(owner.agreement.offer.payload.t0) - round <=
            BigInt(owner.agreement.offer.payload.policy.fundingSafetyRounds)
        )
          throw new Error(
            `Reserved deployment validity or funding window expired. Check transaction ${txId}; a second deployment is forbidden.`,
          );
        await assertResources(owner, transaction.fee);
      };
      await assertActive();
      if (owner.agreement.offer.payload.escrow.contract === 'asa-secp256k1')
        throw new Error('ASA/BTC deployment is not supported by this operation.');
      const simulation = await owner.algod
        .simulateTransactions(
          new algosdk.modelsv2.SimulateRequest({
            allowEmptySignatures: true,
            txnGroups: [
              new algosdk.modelsv2.SimulateRequestTransactionGroup({
                txns: [new algosdk.SignedTransaction({ txn: transaction })],
              }),
            ],
          }),
        )
        .do(undefined, options());
      if (simulation.txnGroups.length !== 1 || simulation.txnGroups[0].failureMessage)
        throw new Error(
          `Bitcoin deployment simulation rejected: ${simulation.txnGroups[0]?.failureMessage ?? 'missing result'}`,
        );
      await assertActive();
      record ??= {
        version: 1,
        agreementDigest: prepared.params.agreementDigest,
        algoGenesisHash: owner.agreement.offer.payload.algoGenesisHash,
        algoAddress: transaction.sender.toString(),
        origin: site,
        unsigned: bytesToBase64(prepared.unsigned),
      };
      await writeJournal(key, record, secret);
      if (!record.signed) {
        const [signed] = await signRawTransactions(secret, 0, [prepared.unsigned]);
        record.signed = bytesToBase64(signed);
        assertJournal(record, owner.agreement, site, BigInt(prepared.params.maxFeeMicroAlgos));
        await writeJournal(key, record, secret);
      }
      await assertActive();
      try {
        await owner.algod.sendRawTransaction(base64ToBytes(record.signed)).do(undefined, options());
        return receipt(await algosdk.waitForConfirmation(owner.algod, txId, 4));
      } catch (error) {
        console.error('Bitcoin deployment submission or confirmation failed', { txId }, error);
        throw new Error(
          `Bitcoin deployment submission is uncertain. Check transaction ${txId}; retrying this agreement can only resume the same deployment.`,
        );
      }
    },
  );
}
