import algosdk from 'algosdk';
import { bytesToBase64 } from '../provider/base64';
import type { AlgorandNetworkConfig } from '../network/networks';

export interface SettlementCandidate {
  transaction: algosdk.Transaction;
  round: bigint;
  txId: string;
}

// Block payset entries omit the genesis hash/ID; restore them so txIDs match.
function blockTransactions(block: algosdk.modelsv2.BlockResponse['block']) {
  return block.payset.map((entry) => {
    const stored = entry.signedTxn.signedTxn.txn;
    const encoded = new Map(stored.toEncodingData());
    if (!stored.genesisHash) encoded.set('gh', block.header.genesisHash);
    if (entry.hasGenesisID) encoded.set('gen', block.header.genesisID);
    return algosdk.Transaction.fromEncodingData(encoded);
  });
}

async function confirmedTransaction(
  algod: algosdk.Algodv2,
  algorand: AlgorandNetworkConfig,
  genesisHash: string,
  txId: string,
): Promise<SettlementCandidate> {
  try {
    const pending = await algod.pendingTransactionInformation(txId).do();
    if (pending.txn.txn.txID() !== txId) throw new Error('Transaction ID mismatch.');
    return { transaction: pending.txn.txn, round: pending.confirmedRound ?? 0n, txId };
  } catch (error) {
    if (!error || typeof error !== 'object' || !('status' in error) || error.status !== 404)
      throw error;
  }
  const { token, server, port } = algorand.indexer;
  const historical = await new algosdk.Indexer(token, server, port)
    .lookupTransactionByID(txId)
    .do();
  const round = historical.transaction.confirmedRound;
  if (!round || historical.transaction.id !== txId)
    throw new Error('History did not return the requested confirmed settlement.');
  const { block } = await algod.block(round).do();
  if (bytesToBase64(block.header.genesisHash) !== genesisHash)
    throw new Error('Settlement block network mismatch.');
  const transaction = blockTransactions(block).find((entry) => entry.txID() === txId);
  if (!transaction) throw new Error('Confirmed settlement was not found in its reported block.');
  return { transaction, round, txId };
}

// Yields confirmed application calls that may settle `appId`: the explicit
// transaction, or the app's indexer history (recent LocalNet blocks when the
// indexer is unavailable). Callers verify and stop at the candidate they accept.
export async function* settlementHistory(
  algod: algosdk.Algodv2,
  algorand: AlgorandNetworkConfig,
  appId: string,
  genesisHash: string,
  txId?: string,
): AsyncGenerator<SettlementCandidate> {
  const ids: string[] = [];
  if (txId) ids.push(txId);
  else {
    const { token, server, port } = algorand.indexer;
    const indexer = new algosdk.Indexer(token, server, port);
    let next: string | undefined;
    try {
      do {
        let query = indexer
          .searchForTransactions()
          .applicationID(BigInt(appId))
          .txType('appl')
          .limit(100);
        if (next) query = query.nextToken(next);
        const page = await query.do();
        for (const transaction of page.transactions) if (transaction.id) ids.push(transaction.id);
        next = page.nextToken;
        if (ids.length > 1000) throw new Error('Too many history entries.');
      } while (next);
    } catch (error) {
      console.error('LeakSwap settlement history lookup failed', error);
      if (algorand.network !== 'localnet')
        throw new Error(
          'History lookup unavailable. Paste the confirmed claim/refund transaction ID and try again.',
        );
      const { lastRound } = await algod.status().do();
      const firstRound = lastRound > 2048n ? lastRound - 2047n : 0n;
      for (let round = lastRound; round >= firstRound; round--) {
        const { block } = await algod.block(round).do();
        for (const transaction of blockTransactions(block))
          if (transaction.applicationCall?.appIndex === BigInt(appId))
            yield { transaction, round, txId: transaction.txID() };
      }
      return;
    }
  }
  for (const id of ids) yield await confirmedTransaction(algod, algorand, genesisHash, id);
}
