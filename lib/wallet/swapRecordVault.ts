import algosdk from 'algosdk';
import { browser } from 'wxt/browser';
import { bytesToHex } from '@noble/hashes/utils.js';
import { getNetworkSettings } from '../network/networkStore';
import { connectVerifiedAlgod } from '../algorand/verifiedAlgod';
import { bytesToBase64, base64ToBytes } from '../provider/base64';
import { swapOrigin } from '../provider/swapOrigin.ts';
import type { ZebgenSavedLeakSwap, ZebgenSaveLeakSwapParams } from '../provider/types';
import { deriveActiveSeedAlgoAddressAtIndex } from './algoWallet';
import {
  getMoneroWalletState,
  loadMoneroCombinedContext,
  saveMoneroCombinedContext,
  unlockMoneroWallet,
} from './moneroVault';
import { computeCombinedAddressWithPrivateAndPublic } from './moneroWallet';
import { hasBitcoinAgreement, loadAcceptedSwap, resolveSwapWalletId } from './swapHandshakeVault';
import { saveBitcoinSwapApplication } from '../bitcoin/wallet/swapLifecycle';
import { assertAgreementState } from 'leakswap-utils/dist/swapAgreement.js';
import {
  checkAgreementTransaction,
  checkAgreementEscrowPayment,
  checkAgreementSponsorPayment,
  assertSafeSigningRequest,
  checkAgreementAssetTransfer,
  agreementEscrowFunded,
  assertAgreementEscrowFunding,
  signedMoneroRestoreHeight,
} from './swapAgreementTransactions';
import type { ZebgenSignAlgorandTransactionsParams } from '../provider/types';
import { agreementSponsorAddress, assertAgreementPrograms } from './swapAgreementArtifact';
import {
  listSignedTransactions,
  listSwapRecords,
  saveSignedTransactions,
  saveSwapRecord,
  swapRecordKey,
  type SignedTransactionRecord,
  type SwapRecord,
} from './swapRecords';
import { openRecord, sealRecord } from './seedVault';
import {
  reserveAgreementUse,
  type AgreementUse,
  type AgreementUseIdentity,
} from './swapAgreementUse';
import { verifiedSwapSettlement } from './swapSettlement';
import { assertSwapFundingTime } from './swapTimingPolicy';
import { contractActionMethod } from '../swap/contractActions';
import { assertRoundDeadlines } from 'leakswap-utils/dist/swapTiming.js';

async function reserveUse(
  identity: AgreementUseIdentity,
  use: AgreementUse,
  secret: string,
): Promise<void> {
  await reserveAgreementUse(
    {
      withLock: async (action) => await navigator.locks.request('leakswap-agreement-use', action),
      read: async (key) => {
        const envelope = (await browser.storage.local.get(key))[key];
        if (envelope === undefined) return null;
        return openRecord(envelope, secret, 'Invalid encrypted agreement use record.');
      },
      write: async (key, record) => {
        await browser.storage.local.set({ [key]: await sealRecord(record, secret) });
      },
      savedAppIds: async (binding) =>
        (await listSwapRecords(browser.storage.local, secret))
          .filter(
            (record) =>
              record.genesisHash === binding.genesisHash &&
              record.agreementDigest === binding.digest,
          )
          .map((record) => record.appId),
    },
    identity,
    use,
  );
}

const chain = () => connectVerifiedAlgod({ mismatch: 'Algod did not return its genesis hash.' });

export async function saveVerifiedLeakSwap(
  params: ZebgenSaveLeakSwapParams,
  secret: string,
  origin?: string,
): Promise<{ appId: string }> {
  if (await hasBitcoinAgreement(params.agreementDigest, secret)) {
    if (params.settlementTxId || !origin)
      throw new Error('Bitcoin swap settlements are recorded by their lifecycle approvals.');
    await saveBitcoinSwapApplication(params.agreementDigest, params.appId, secret, origin);
    return { appId: params.appId };
  }
  const { settings, algod, genesisHash } = await chain();
  const { algoAddress } = await deriveActiveSeedAlgoAddressAtIndex(secret, 0);
  const walletId = await resolveSwapWalletId(params.agreementDigest, secret);
  if (walletId === null) throw new Error('Open the original Monero wallet first.');
  const owner = await unlockMoneroWallet(secret, settings.monero.networkType, walletId);
  if (!owner) throw new Error('Original Monero wallet is unavailable.');
  if (params.settlementTxId) {
    const records = (await listSwapRecords(browser.storage.local, secret)).filter(
      (record) =>
        record.genesisHash === genesisHash &&
        record.appId === params.appId &&
        record.algoAddress === algoAddress &&
        record.context.walletId === walletId &&
        record.context.network === settings.monero.network &&
        record.agreementDigest === params.agreementDigest,
    );
    if (records.length !== 1)
      throw new Error('A matching saved swap is required before recording settlement.');
    const pending = await algod.pendingTransactionInformation(params.settlementTxId).do();
    const settlement = verifiedSwapSettlement(
      pending.txn.txn,
      pending.confirmedRound ?? 0n,
      params.settlementTxId,
      records[0],
      owner.publicSpendKey,
    );
    await navigator.locks.request(swapRecordKey(records[0]), () =>
      saveSwapRecord(browser.storage.local, { ...records[0], settlement }, secret),
    );
    return { appId: params.appId };
  }
  const { offer, acceptance } = await loadAcceptedSwap(params.agreementDigest, secret);
  const ali = algoAddress === offer.payload.aliAlgoAddress;
  const context = await loadMoneroCombinedContext(
    {
      walletId,
      network: settings.monero.network,
      combinedAddress: computeCombinedAddressWithPrivateAndPublic(
        owner.privateSpendKey,
        owner.privateViewKey,
        ali ? acceptance.payload.xinPrivateViewKey : offer.payload.aliPrivateViewKey,
        ali ? acceptance.payload.xinPublicSpendKey : offer.payload.aliPublicSpendKey,
        settings.monero.networkType,
      ).combinedAddress,
    },
    secret,
  );
  if (!context) throw new Error('Compute and save the combined address before saving this swap.');
  const app = await algod.getApplicationByID(BigInt(params.appId)).do();
  const state = app.params?.globalState ?? [];
  const value = (name: string) => {
    const entry = state.find((entry) => new TextDecoder().decode(entry.key) === name);
    if (!entry) throw new Error(`Swap is missing ${name}.`);
    return entry.value;
  };
  const aliAddress = algosdk.encodeAddress(value('aliAlgoAddr').bytes);
  const xinAddress = algosdk.encodeAddress(value('xinAlgoAddr').bytes);
  const role = algoAddress === aliAddress ? 'ali' : algoAddress === xinAddress ? 'xin' : null;
  if (!role) throw new Error('This Algorand wallet is not a party to the swap.');
  if (
    bytesToHex(value(role === 'ali' ? 'aliXternalPK' : 'xinXternalPK').bytes) !==
      owner.publicSpendKey ||
    bytesToHex(value(role === 'ali' ? 'xinXternalPK' : 'aliXternalPK').bytes) !==
      context.counterpartyPublicSpendKey
  ) {
    throw new Error('On-chain Monero keys do not match the saved combined address.');
  }
  const agreement = await verifyAgreementApplication(
    params.agreementDigest,
    BigInt(params.appId),
    secret,
  );
  if (agreement.offer.payload.algoGenesisHash !== genesisHash)
    throw new Error('Saved swap genesis does not match the agreement.');
  const record: SwapRecord = {
    ...(origin ? { origin } : {}),
    version: 1,
    genesisHash,
    appId: params.appId,
    appAddress: algosdk.getApplicationAddress(BigInt(params.appId)).toString(),
    role,
    algoAddress,
    aliAddress,
    xinAddress,
    t0: Number(value('t0').uint),
    t1: Number(value('t1').uint),
    agreementDigest: params.agreementDigest,
    context: {
      ...context,
      restoreHeight: Math.min(
        context.restoreHeight,
        signedMoneroRestoreHeight(agreement.offer.payload),
      ),
    },
    createdRound: agreement.offer.payload.createdRound,
    ...('asset' in agreement.offer.payload
      ? { contract: 'asa' as const, asset: { ...agreement.offer.payload.asset } }
      : {}),
  };
  await saveMoneroCombinedContext(record.context, secret);
  if (role === 'xin') {
    const escrow = await algod
      .accountInformation(algosdk.getApplicationAddress(BigInt(params.appId)))
      .do();
    assertAgreementEscrowFunding(escrow, agreement);
  }
  await navigator.locks.request(swapRecordKey(record), () =>
    saveSwapRecord(browser.storage.local, record, secret),
  );
  return { appId: params.appId };
}

export async function verifyAgreementApplication(digest: string, appId: bigint, secret: string) {
  const agreement = await loadAcceptedSwap(digest, secret);
  const { settings, algod, genesisHash } = await chain();
  assertRoundDeadlines(agreement.offer.payload);
  const app = await algod.getApplicationByID(appId).do();
  if (!app.params) throw new Error('Swap application is unavailable.');
  assertAgreementPrograms(app.params.approvalProgram, app.params.clearStateProgram, agreement);
  const globals = app.params?.globalState ?? [];
  const value = (name: string) => {
    const entry = globals.find((entry) => new TextDecoder().decode(entry.key) === name);
    if (!entry) throw new Error(`Swap is missing ${name}.`);
    return entry.value;
  };
  assertAgreementState(agreement, {
    deadlineUnit: agreement.offer.payload.deadlineUnit,
    genesisHash,
    moneroNetwork: settings.monero.network,
    aliAddress: algosdk.encodeAddress(value('aliAlgoAddr').bytes),
    xinAddress: algosdk.encodeAddress(value('xinAlgoAddr').bytes),
    aliPublicSpendKey: bytesToHex(value('aliXternalPK').bytes),
    xinPublicSpendKey: bytesToHex(value('xinXternalPK').bytes),
    t0: Number(value('t0').uint),
    t1: Number(value('t1').uint),
    ...('asset' in agreement.offer.payload
      ? {
          contract: 'asa' as const,
          asset: {
            id: value('swapAsset').uint.toString(),
            amount: value('quantity').uint.toString(),
            decimals: agreement.offer.payload.asset.decimals,
          },
        }
      : {}),
  });
  await reserveUse({ genesisHash, digest }, { appId: appId.toString() }, secret);
  return agreement;
}

export async function validateAgreementSigning(
  params: ZebgenSignAlgorandTransactionsParams,
  secret: string,
): Promise<void> {
  const txns = params.txns.map((bytes) => algosdk.decodeUnsignedTransaction(base64ToBytes(bytes)));
  const records = await listSwapRecords(browser.storage.local, secret);
  const bindings = records.filter(
    (record) =>
      record.agreementDigest &&
      txns.some(
        (txn) =>
          bytesToBase64(txn.genesisHash ?? new Uint8Array()) === record.genesisHash &&
          (txn.applicationCall?.appIndex === BigInt(record.appId) ||
            txn.payment?.receiver.toString() === record.appAddress ||
            txn.assetTransfer?.receiver.toString() === record.appAddress),
      ),
  );
  const digests = new Set(bindings.map((record) => record.agreementDigest!));
  if (
    digests.size > 1 ||
    (params.agreementDigest && digests.size && !digests.has(params.agreementDigest))
  )
    throw new Error('Conflicting saved agreement binding.');
  const digest = params.agreementDigest ?? bindings[0]?.agreementDigest;
  if (!digest) {
    if (txns.some((txn) => txn.applicationCall))
      throw new Error('Application calls can only be signed for a saved swap agreement.');
    assertSafeSigningRequest(txns, params.indexesToSign);
    return;
  }
  if ((params.addressIndex ?? 0) !== 0) throw new Error('Agreement signing requires account zero.');
  const agreement = await loadAcceptedSwap(digest, secret);
  assertSafeSigningRequest(txns, params.indexesToSign, agreement);
  const asa = 'asset' in agreement.offer.payload;
  const settings = await getNetworkSettings();
  for (const index of params.indexesToSign)
    checkAgreementTransaction(txns[index], agreement, settings.monero.network);
  const creates = txns.filter((txn) => txn.applicationCall?.appIndex === 0n);
  if (creates.length) {
    if (
      txns.length !== 1 ||
      creates[0].applicationCall?.onComplete !== algosdk.OnApplicationComplete.NoOpOC ||
      params.indexesToSign.length !== 1 ||
      params.indexesToSign[0] !== 0
    )
      throw new Error('Invalid agreement deployment.');
    assertAgreementPrograms(
      creates[0].applicationCall!.approvalProgram!,
      creates[0].applicationCall!.clearProgram!,
      agreement,
    );
    const { algod } = await chain();
    assertSwapFundingTime(agreement.offer.payload, Number((await algod.status().do()).lastRound));
    await reserveUse(
      { genesisHash: agreement.offer.payload.algoGenesisHash, digest },
      { deploymentTxId: creates[0].txID() },
      secret,
    );
    return;
  }
  const appIdText = params.agreementAppId ?? bindings[0]?.appId;
  if (!appIdText || !/^[1-9][0-9]*$/.test(appIdText))
    throw new Error('Agreement application ID is required.');
  const appId = BigInt(appIdText);
  if (bindings.some((record) => record.appId !== appIdText))
    throw new Error('Application ID conflicts with the saved agreement binding.');
  await verifyAgreementApplication(digest, appId, secret);
  const { algod } = await chain();
  const sponsor = agreementSponsorAddress(appId, agreement);
  const calls = txns.filter((txn) => txn.applicationCall);
  if (calls.length) {
    const selector = bytesToHex(calls[0].applicationCall!.appArgs[0]);
    // Ready, claim, refund and punish are built, checked and signed only by settleLeakSwap.
    if (
      !asa ||
      selector !==
        bytesToHex(algosdk.ABIMethod.fromSignature('initializeEscrow(pay)void').getSelector())
    )
      throw new Error(
        'Agreement contract actions must use settleLeakSwap; generic signing is disabled.',
      );
    if (
      txns.length !== 2 ||
      calls.length !== 1 ||
      txns[1] !== calls[0] ||
      calls[0].applicationCall!.appIndex !== appId ||
      calls[0].applicationCall!.onComplete !== algosdk.OnApplicationComplete.NoOpOC ||
      calls[0].sender.toString() !== agreement.offer.payload.aliAlgoAddress ||
      params.indexesToSign.join(',') !== '0,1'
    )
      throw new Error('Unexpected ASA escrow initialization group.');
    checkAgreementEscrowPayment(txns[0], agreement, appId);
    assertSwapFundingTime(agreement.offer.payload, Number((await algod.status().do()).lastRound));
    return;
  }
  if (
    txns.length !== 2 ||
    (asa
      ? !txns[0].assetTransfer || !txns[1].payment || params.indexesToSign.join(',') !== '0,1'
      : txns.some((txn) => !txn.payment))
  )
    throw new Error('Expected atomic escrow and sponsor funding.');
  if (asa) checkAgreementAssetTransfer(txns[0], agreement, appId);
  else checkAgreementEscrowPayment(txns[0], agreement, appId);
  checkAgreementSponsorPayment(txns[1], agreement, sponsor);
  const escrow = await algod.accountInformation(algosdk.getApplicationAddress(appId)).do();
  if (agreementEscrowFunded(escrow, agreement))
    throw new Error('Escrow is already funded. Check the chain before retrying.');
  const status = await algod.status().do();
  assertSwapFundingTime(agreement.offer.payload, Number(status.lastRound));
}

export async function listVerifiedLeakSwaps(
  secret: string,
  origin?: string,
): Promise<{ swaps: ZebgenSavedLeakSwap[] }> {
  const requestedOrigin = origin === undefined ? undefined : swapOrigin(origin);
  const { settings, genesisHash, algod } = await chain();
  const { algoAddress } = await deriveActiveSeedAlgoAddressAtIndex(secret, 0);
  const moneroState = await getMoneroWalletState();
  const walletId = moneroState.activeWalletId;
  const records = (await listSwapRecords(browser.storage.local, secret)).filter(
    (record) =>
      (requestedOrigin === undefined || swapOrigin(record.origin) === requestedOrigin) &&
      record.genesisHash === genesisHash &&
      record.algoAddress === algoAddress &&
      (record.context.walletId === walletId || record.context.walletId < 0) &&
      record.context.network === settings.monero.network,
  );
  const journal = records.length ? await listSignedTransactions(browser.storage.local, secret) : [];
  const swaps: ZebgenSavedLeakSwap[] = [];
  for (const record of records) {
    const context = await loadMoneroCombinedContext(record.context, secret);
    const owner = await unlockMoneroWallet(
      secret,
      settings.monero.networkType,
      record.context.walletId,
    );
    if (!context || !owner)
      throw new Error('Saved swap original wallet or scan context is unavailable.');
    const combined = computeCombinedAddressWithPrivateAndPublic(
      owner.privateSpendKey,
      owner.privateViewKey,
      context.counterpartyPrivateViewKey,
      context.counterpartyPublicSpendKey,
      settings.monero.networkType,
    );
    const signedTransactions = journal
      .filter((entry) => entry.genesisHash === genesisHash && entry.sender === algoAddress)
      .flatMap((entry) => {
        const txn = algosdk.decodeUnsignedTransaction(base64ToBytes(entry.unsignedTransaction));
        if (
          txn.applicationCall?.appIndex !== BigInt(record.appId) &&
          txn.payment?.receiver.toString() !== record.appAddress &&
          txn.assetTransfer?.receiver.toString() !== record.appAddress
        )
          return [];
        const selector = txn.applicationCall?.appArgs[0];
        const asa = record.contract === 'asa';
        const method = [
          ...(['ready', 'claim', 'refund', 'punish'] as const).map((action) =>
            contractActionMethod(action, asa),
          ),
          ...(asa ? [algosdk.ABIMethod.fromSignature('initializeEscrow(pay)void')] : []),
        ].find((method) => selector && bytesToHex(method.getSelector()) === bytesToHex(selector));
        return [{ txId: entry.txId, method: method?.name ?? null }];
      });
    if (!record.settlement) {
      for (const candidate of signedTransactions.filter((entry) =>
        ['leakyClaim', 'leakyRefund', 'punishRefund'].includes(entry.method ?? ''),
      )) {
        try {
          const pending = await algod.pendingTransactionInformation(candidate.txId).do();
          if (!pending.confirmedRound) continue;
          const settlement = verifiedSwapSettlement(
            pending.txn.txn,
            pending.confirmedRound,
            candidate.txId,
            record,
            owner.publicSpendKey,
          );
          await navigator.locks.request(swapRecordKey(record), () =>
            saveSwapRecord(browser.storage.local, { ...record, settlement }, secret),
          );
          record.settlement = settlement;
          break;
        } catch (error) {
          console.error('Unable to reconcile saved LeakSwap settlement', candidate.txId, error);
        }
      }
    }
    swaps.push({
      chain: 'XMR',
      agreementDigest: record.agreementDigest,
      ...(record.origin ? { origin: record.origin } : {}),
      appId: record.appId,
      appAddress: record.appAddress,
      genesisHash,
      role: record.role,
      algoAddress,
      counterpartyAlgoAddress: record.role === 'ali' ? record.xinAddress : record.aliAddress,
      t0: record.t0,
      t1: record.t1,
      restoreHeight: context.restoreHeight,
      createdRound: record.createdRound,
      counterpartyPublicSpendKey: context.counterpartyPublicSpendKey,
      counterpartyPrivateViewKey: context.counterpartyPrivateViewKey,
      shareInfo: {
        address: owner.address,
        publicSpendKey: owner.publicSpendKey,
        privateViewKey: owner.privateViewKey,
      },
      combined,
      signedTransactions,
      moneroRecovered: moneroState.wallets.some(
        (wallet) => wallet.address === combined.combinedAddress,
      ),
      agreement: await loadAcceptedSwap(record.agreementDigest, secret),
      ...(record.settlement ? { settlement: record.settlement } : {}),
    });
  }
  return { swaps };
}

export async function journalSignedAlgorandTransactions(
  txns: Uint8Array[],
  origin: string,
  secret: string,
): Promise<void> {
  const records: SignedTransactionRecord[] = txns.map((bytes) => {
    const txn = algosdk.decodeUnsignedTransaction(bytes);
    if (!txn.genesisHash) throw new Error('Cannot journal a transaction without a genesis hash.');
    return {
      version: 1,
      genesisHash: bytesToBase64(txn.genesisHash),
      txId: txn.txID(),
      sender: txn.sender.toString(),
      origin,
      firstValid: txn.firstValid.toString(),
      lastValid: txn.lastValid.toString(),
      unsignedTransaction: bytesToBase64(bytes),
      signedAt: new Date().toISOString(),
    };
  });
  await saveSignedTransactions(browser.storage.local, records, secret);
}
