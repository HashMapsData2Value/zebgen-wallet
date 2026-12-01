import algosdk from 'algosdk';
import { browser } from 'wxt/browser';
import type { BitcoinSwapAgreement } from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import type { SwapAgreement } from 'leakswap-utils/dist/swapAgreement.js';
import { getNetworkSettings } from '../network/networkStore';
import { connectVerifiedAlgod } from '../algorand/verifiedAlgod';
import { assertConnectionAccounts } from '../provider/connectionApproval';
import { swapOrigin } from '../provider/swapOrigin';
import { bytesToBase64, base64ToBytes } from '../provider/base64';
import {
  deriveActiveSeedAlgoAddressAtIndex,
  signRawTransactions,
} from '../algorand/wallet/algoWallet';
import {
  hasBitcoinAgreement,
  loadAcceptedBitcoinSwap,
  loadAcceptedSwap,
} from '../wallet/swapHandshakeVault';
import { openRecord, sealRecord } from '../wallet/seedVault';
import { agreementUseKey } from '../wallet/swapAgreementUse';
import {
  assertDeploymentJournal as assertJournal,
  assertDeploymentTransaction,
  assertDeploymentResources,
  bitcoinDeployTerms,
  buildSwapDeployment,
  deploymentJournalKey as journalKey,
  moneroDeployTerms,
  MAX_DEPLOYMENT_FEE,
  type DeploymentJournal,
  type SwapDeployTerms,
} from './deployment';

export interface DeploySwapParams {
  agreementDigest: string;
  maxFeeMicroAlgos: string;
}
export interface DeploySwapReceipt {
  agreementDigest: string;
  deploymentTxId: string;
  appId: string;
  appAddress: string;
  confirmedRound: string;
}
export interface PreparedSwapDeployment {
  terms: SwapDeployTerms;
  params: DeploySwapParams;
  origin: string;
  settings: string;
  unsigned: Uint8Array;
  reserved: boolean;
}

const options = () => ({ signal: AbortSignal.timeout(15_000) });

async function readJournal(key: string, secret: string): Promise<DeploymentJournal | null> {
  const envelope = (await browser.storage.local.get(key))[key];
  if (envelope === undefined) return null;
  return openRecord<DeploymentJournal>(envelope, secret, 'Invalid encrypted deployment journal.');
}

async function writeJournal(key: string, record: DeploymentJournal, secret: string) {
  await browser.storage.local.set({ [key]: await sealRecord(record, secret) });
}

async function context(params: DeploySwapParams, secret: string, origin: string) {
  if (
    !params ||
    !/^[0-9a-f]{64}$/.test(params.agreementDigest) ||
    !/^[1-9][0-9]{0,6}$/.test(params.maxFeeMicroAlgos) ||
    BigInt(params.maxFeeMicroAlgos) > MAX_DEPLOYMENT_FEE
  )
    throw new Error('Invalid swap deployment request.');
  const site = swapOrigin(origin);
  await assertConnectionAccounts(site, params);
  const agreement: BitcoinSwapAgreement | SwapAgreement = (await hasBitcoinAgreement(
    params.agreementDigest,
    secret,
  ))
    ? await loadAcceptedBitcoinSwap(params.agreementDigest, secret, site)
    : await loadAcceptedSwap(params.agreementDigest, secret);
  const terms =
    'escrow' in agreement.offer.payload
      ? bitcoinDeployTerms(agreement as BitcoinSwapAgreement)
      : await moneroDeployTerms(agreement as SwapAgreement);
  if (terms.digest !== params.agreementDigest)
    throw new Error('Saved agreement does not match the requested digest.');
  if ((await deriveActiveSeedAlgoAddressAtIndex(secret, 0)).algoAddress !== terms.ali)
    throw new Error(`Only the agreed ${terms.asset ? 'ASA' : 'ALGO'} holder may deploy this swap.`);
  const { settings, algod, suggested } = await connectVerifiedAlgod({
    ...options(),
    expectedGenesisHash: terms.genesisHash,
    mismatch: 'Swap deployment node does not match the agreed Algorand network.',
  });
  return { agreement, terms, site, settings: JSON.stringify(settings), algod, suggested };
}

async function assertResources(owner: Awaited<ReturnType<typeof context>>, fee: bigint) {
  const [account, asset] = await Promise.all([
    owner.algod.accountInformation(owner.terms.ali).do(undefined, options()),
    owner.terms.asset
      ? owner.algod.getAssetByID(BigInt(owner.terms.asset.id)).do(undefined, options())
      : undefined,
  ]);
  assertDeploymentResources(owner.terms, fee, account, asset);
}

export async function prepareSwapDeployment(
  params: DeploySwapParams,
  secret: string,
  origin: string,
): Promise<PreparedSwapDeployment> {
  const owner = await context(params, secret, origin);
  const saved = await readJournal(journalKey(owner.terms), secret);
  const transaction = saved
    ? assertJournal(saved, owner.terms, owner.site, BigInt(params.maxFeeMicroAlgos))
    : buildSwapDeployment(
        owner.terms,
        owner.suggested,
        Number((await owner.algod.status().do(undefined, options())).lastRound),
        BigInt(params.maxFeeMicroAlgos),
      );
  if (!saved) {
    // An agreement already bound to an application must never get a second escrow.
    const bindings = [
      agreementUseKey({ genesisHash: owner.terms.genesisHash, digest: owner.terms.digest }),
      `leakswapBitcoinLifecycle:${owner.terms.genesisHash}:${owner.terms.digest}:${owner.terms.ali}`,
    ];
    for (const key of bindings)
      if ((await browser.storage.local.get(key))[key] !== undefined)
        throw new Error(
          'This agreement is already bound to an application; a second deployment is forbidden.',
        );
    await assertResources(owner, transaction.fee);
  }
  return {
    terms: owner.terms,
    params: { ...params },
    origin: owner.site,
    settings: owner.settings,
    unsigned: transaction.toByte(),
    reserved: Boolean(saved),
  };
}

export async function loadConfirmedDeployment(
  agreementDigest: string,
  secret: string,
  origin: string,
) {
  const owner = await context(
    { agreementDigest, maxFeeMicroAlgos: MAX_DEPLOYMENT_FEE.toString() },
    secret,
    origin,
  );
  const record = await readJournal(journalKey(owner.terms), secret);
  if (!record?.signed) throw new Error('Deploy and confirm this agreement before funding it.');
  const transaction = assertJournal(record, owner.terms, owner.site, MAX_DEPLOYMENT_FEE);
  const pending = await owner.algod
    .pendingTransactionInformation(transaction.txID())
    .do(undefined, options());
  if (
    !pending.confirmedRound ||
    !pending.applicationIndex ||
    pending.txn.txn.txID() !== transaction.txID()
  )
    throw new Error('Swap deployment is not confirmed or does not match the reserved transaction.');
  return { ...owner, appId: pending.applicationIndex, deploymentTxId: transaction.txID() };
}

export async function deploySwap(
  prepared: PreparedSwapDeployment,
  secret: string,
  origin: string,
): Promise<DeploySwapReceipt> {
  const site = swapOrigin(origin);
  return navigator.locks.request(`leakswap-deploy:${prepared.params.agreementDigest}`, async () => {
    const owner = await context(prepared.params, secret, site);
    if (
      owner.settings !== prepared.settings ||
      site !== prepared.origin ||
      prepared.terms.digest !== prepared.params.agreementDigest
    )
      throw new Error('Swap deployment context changed after review.');
    const key = journalKey(owner.terms);
    let record = await readJournal(key, secret);
    const transaction = algosdk.decodeUnsignedTransaction(prepared.unsigned);
    const maxFee = BigInt(prepared.params.maxFeeMicroAlgos);
    assertDeploymentTransaction(transaction, owner.terms, maxFee);
    if (record && assertJournal(record, owner.terms, site, maxFee).txID() !== transaction.txID())
      throw new Error(
        'This agreement already has a different reserved deployment. Reopen its review.',
      );
    const txId = transaction.txID();
    const receipt = (pending: algosdk.modelsv2.PendingTransactionResponse): DeploySwapReceipt => {
      if (!pending.confirmedRound || !pending.applicationIndex || pending.txn.txn.txID() !== txId)
        throw new Error('Swap deployment confirmation does not match the reserved transaction.');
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
        throw new Error('Wallet or network changed during swap deployment.');
      const round = (await owner.algod.status().do(undefined, options())).lastRound;
      if (
        round < transaction.firstValid ||
        round >= transaction.lastValid ||
        round >= BigInt(owner.terms.fundingDeadline)
      )
        throw new Error(
          `Reserved deployment validity or funding window expired. Check transaction ${txId}; a second deployment is forbidden.`,
        );
      await assertResources(owner, transaction.fee);
    };
    await assertActive();
    if (owner.terms.asset && owner.terms.chain.symbol === 'BTC')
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
        `Swap deployment simulation rejected: ${simulation.txnGroups[0]?.failureMessage ?? 'missing result'}`,
      );
    await assertActive();
    record ??= {
      version: 1,
      agreementDigest: prepared.params.agreementDigest,
      algoGenesisHash: owner.terms.genesisHash,
      algoAddress: transaction.sender.toString(),
      origin: site,
      unsigned: bytesToBase64(prepared.unsigned),
    };
    await writeJournal(key, record, secret);
    if (!record.signed) {
      const [signed] = await signRawTransactions(secret, 0, [prepared.unsigned]);
      record.signed = bytesToBase64(signed);
      assertJournal(record, owner.terms, site, maxFee);
      await writeJournal(key, record, secret);
    }
    await assertActive();
    try {
      await owner.algod.sendRawTransaction(base64ToBytes(record.signed)).do(undefined, options());
      return receipt(await algosdk.waitForConfirmation(owner.algod, txId, 4));
    } catch (error) {
      console.error('Swap deployment submission or confirmation failed', { txId }, error);
      throw new Error(
        `Swap deployment submission is uncertain. Check transaction ${txId}; retrying this agreement can only resume the same deployment.`,
      );
    }
  });
}
