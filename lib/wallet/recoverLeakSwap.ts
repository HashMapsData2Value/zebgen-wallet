import algosdk from 'algosdk';
import { browser } from 'wxt/browser';
import { connectVerifiedAlgod } from '../algorand/verifiedAlgod';
import { base64ToBytes, bytesToBase64 } from '../provider/base64';
import { deriveActiveSeedAlgoAddressAtIndex } from './algoWallet';
import {
  listSwapRecords,
  saveSwapRecord,
  loadSettlementEvidence,
  saveSettlementEvidence,
  swapRecordKey,
  type SettlementEvidence,
} from './swapRecords';
import {
  getMoneroWalletState,
  loadMoneroCombinedContext,
  saveMoneroWallet,
  unlockMoneroWallet,
} from './moneroVault';
import { recoverCombinedWallet } from './combinedRecovery';
import { recoverSettlementScalar } from './settlementRecovery';
import { verifiedSwapSettlement } from './swapSettlement';
import { settlementHistory } from '../swap/settlementHistory';

export interface RecoverLeakSwapParams {
  appId: string;
  settlementTxId?: string;
  inspectOnly?: boolean;
}
export interface RecoverLeakSwapResult {
  combinedAddress?: string;
  settlementTxId: string;
  walletId?: number;
  settlement?: NonNullable<Awaited<ReturnType<typeof listSwapRecords>>[number]['settlement']>;
}

export async function recoverLeakSwap(
  params: RecoverLeakSwapParams,
  secret: string,
): Promise<RecoverLeakSwapResult> {
  const { settings, algod, genesisHash } = await connectVerifiedAlgod({
    mismatch: 'Unable to verify Algorand genesis.',
  });
  const { algoAddress } = await deriveActiveSeedAlgoAddressAtIndex(secret, 0);
  const records = (await listSwapRecords(browser.storage.local, secret)).filter(
    (record) =>
      record.appId === params.appId &&
      record.genesisHash === genesisHash &&
      record.algoAddress === algoAddress &&
      record.context.network === settings.monero.network,
  );
  if (records.length !== 1)
    throw new Error(
      'Open the original Algorand account and load its saved swap before recovering.',
    );
  const record = records[0];
  if (
    params.inspectOnly &&
    record.settlement &&
    (!params.settlementTxId || params.settlementTxId === record.settlement.txId)
  )
    return { settlementTxId: record.settlement.txId, settlement: record.settlement };
  const context = await loadMoneroCombinedContext(record.context, secret);
  if (!context) throw new Error('Original combined address context is unavailable.');
  const owner = await unlockMoneroWallet(secret, settings.monero.networkType, context.walletId);
  if (!owner) throw new Error('Original Monero wallet is unavailable.');
  const method: 'leakyClaim' | 'leakyRefund' = record.role === 'ali' ? 'leakyClaim' : 'leakyRefund';
  const binding = {
    appId: record.appId,
    genesisHash: base64ToBytes(record.genesisHash),
    sender: record.role === 'ali' ? record.xinAddress : record.aliAddress,
    publicSpendKey: context.counterpartyPublicSpendKey,
    contract: record.contract,
    method,
  };
  let found: ({ scalar: string } & SettlementEvidence) | undefined;
  let unavailableReason: string | undefined;
  let verifiedSettlement: RecoverLeakSwapResult['settlement'];
  function inspectSettlement(transaction: algosdk.Transaction, round: bigint) {
    try {
      const settlement = verifiedSwapSettlement(
        transaction,
        round,
        transaction.txID(),
        record,
        owner!.publicSpendKey,
      );
      verifiedSettlement = settlement;
      if (settlement.kind === 'punish') {
        unavailableReason = `Confirmed Punish Refund (${settlement.txId}). No Monero recovery share was revealed; this settlement cannot recover the combined wallet. Retrying your PIN will not change this.`;
      } else if (
        (record.role === 'ali' && settlement.kind === 'refund') ||
        (record.role === 'xin' && settlement.kind === 'claim')
      ) {
        unavailableReason = `Confirmed ${settlement.kind === 'refund' ? 'Leaky Refund' : 'Leaky Claim'} (${settlement.txId}). This reveals your own share, not your counterparty's. Only the ${record.role === 'ali' ? 'XMR holder' : 'ALGO holder'} can recover the combined Monero wallet from this settlement. Your PIN was accepted; retrying it will not change the settlement.`;
      }
    } catch {
      return;
    }
  }
  const savedEvidence = await loadSettlementEvidence(browser.storage.local, record, secret);
  const cached =
    savedEvidence && (!params.settlementTxId || params.settlementTxId === savedEvidence.txId)
      ? savedEvidence
      : null;
  if (cached) {
    const transaction = algosdk.decodeUnsignedTransaction(base64ToBytes(cached.transaction));
    if (transaction.txID() !== cached.txId)
      throw new Error('Saved settlement transaction ID mismatch.');
    inspectSettlement(transaction, BigInt(cached.confirmedRound));
    if (!params.inspectOnly)
      found = {
        ...cached,
        scalar: recoverSettlementScalar(transaction, BigInt(cached.confirmedRound), binding),
      };
  }
  if (!found && !(params.inspectOnly && verifiedSettlement))
    for await (const { transaction, round, txId } of settlementHistory(
      algod,
      settings.algorand,
      record.appId,
      record.genesisHash,
      params.settlementTxId,
    )) {
      inspectSettlement(transaction, round);
      if (params.inspectOnly) {
        if (verifiedSettlement) break;
        continue;
      }
      if (params.settlementTxId && unavailableReason) throw new Error(unavailableReason);
      try {
        found = {
          scalar: recoverSettlementScalar(transaction, round, binding),
          txId,
          confirmedRound: round.toString(),
          transaction: bytesToBase64(algosdk.encodeUnsignedTransaction(transaction)),
        };
        break;
      } catch (error) {
        if (params.settlementTxId) throw error;
      }
    }
  if (params.inspectOnly) {
    if (!verifiedSettlement)
      throw new Error(
        'No confirmed settlement could be verified. Deletion alone does not prove settlement.',
      );
    const settlement = verifiedSettlement;
    await navigator.locks.request(swapRecordKey(record), () =>
      saveSwapRecord(browser.storage.local, { ...record, settlement }, secret),
    );
    return { settlementTxId: settlement.txId, settlement };
  }
  if (!found)
    throw new Error(
      unavailableReason ??
        `No confirmed ${method} found. Deletion alone does not prove a recoverable settlement. If the indexer is behind, paste the settlement transaction ID.`,
    );
  const evidence = {
    txId: found.txId,
    confirmedRound: found.confirmedRound,
    transaction: found.transaction,
  };
  await navigator.locks.request(`settlement-evidence:${swapRecordKey(record)}`, () =>
    saveSettlementEvidence(browser.storage.local, record, evidence, secret),
  );
  const material = recoverCombinedWallet(owner, found.scalar, context, settings.monero.networkType);
  const walletId = await navigator.locks.request(
    `recover-leakswap:${settings.monero.network}:${material.address}`,
    async () => {
      const existing = (await getMoneroWalletState()).wallets.find(
        (wallet) => wallet.address === material.address,
      );
      return (
        existing?.id ??
        (await saveMoneroWallet(
          material,
          secret,
          context.restoreHeight ?? 0,
          false,
          context.network,
        ))
      );
    },
  );
  return { combinedAddress: material.address, settlementTxId: found.txId, walletId };
}
