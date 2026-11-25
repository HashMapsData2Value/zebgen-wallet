export interface SwapBackupAdapter {
  readonly prefixes: readonly string[];
  readonly sharePrefixes?: readonly string[];
  readonly plaintextPrefixes?: readonly string[];
  validateRecord(key: string, value: unknown): void;
  validateDependencies?(records: ReadonlyMap<string, unknown>): void;
}

export interface UtxoOutput {
  readonly txid: string;
  readonly index: number;
  readonly amount: bigint;
  readonly blockHeight?: number;
  readonly previousTransaction: Uint8Array;
}

export interface UtxoSnapshot<Network> {
  readonly network: Network;
  readonly address: string;
  readonly height: number;
  readonly blockHash: string;
  readonly outputs: readonly UtxoOutput[];
}

export interface UtxoChainData<Network> {
  getSnapshot(address: string, signal?: AbortSignal): Promise<UtxoSnapshot<Network>>;
  estimateFeeRate(targetBlocks: number, signal?: AbortSignal): Promise<bigint>;
  broadcast(transaction: Uint8Array, signal?: AbortSignal): Promise<string>;
}
