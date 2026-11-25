import type { UtxoChainData } from '../chains/contracts.ts';
import type { BitcoinNetworkIdentity } from './network.ts';
import type { BitcoinCheckpoint, BitcoinCoreRecovery } from './recovery.ts';

export interface BitcoinAddressBalance {
  readonly network: BitcoinNetworkIdentity;
  readonly address: string;
  readonly confirmed: bigint;
  readonly pending: bigint;
  readonly total: bigint;
}

export interface BitcoinConfirmedAddressBalance {
  readonly network: BitcoinNetworkIdentity;
  readonly address: string;
  readonly confirmedOnly: true;
  readonly confirmed: bigint;
  readonly pending: null;
  readonly immature: bigint;
  readonly total: bigint;
  readonly height: number;
  readonly blockHash: string;
}

export interface BitcoinPendingTransaction {
  readonly txid: string;
  readonly received: bigint;
  readonly sent: bigint;
  readonly net: bigint;
  readonly fee: bigint;
}

export interface BitcoinPendingActivity {
  readonly network: BitcoinNetworkIdentity;
  readonly address: string;
  readonly transactions: readonly BitcoinPendingTransaction[];
}

export interface BitcoinDataSource extends UtxoChainData<BitcoinNetworkIdentity> {
  getNetworkIdentity(signal?: AbortSignal): Promise<BitcoinNetworkIdentity>;
  getCheckpoint(signal?: AbortSignal, lookBack?: number): Promise<BitcoinCheckpoint>;
  getBalance(address: string, signal?: AbortSignal): Promise<BitcoinAddressBalance>;
  getPendingTransactions(address: string, signal?: AbortSignal): Promise<BitcoinPendingActivity>;
}

export interface BitcoinAccountBalance {
  readonly network: BitcoinNetworkIdentity;
  readonly confirmed: bigint;
  readonly pending: bigint;
  readonly immature: bigint;
  readonly total: bigint;
  readonly coverage: Pick<BitcoinCoreRecovery, 'fromHeight' | 'rangeEnd' | 'through' | 'discovery'>;
}

export interface BitcoinAccountDataSource extends BitcoinDataSource {
  getAccountBalance(signal?: AbortSignal): Promise<BitcoinAccountBalance>;
}
