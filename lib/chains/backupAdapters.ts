import type { SwapBackupAdapter } from './contracts.ts';
import { bitcoinSwapBackupAdapter } from '../bitcoin/wallet/swapBackup.ts';
import { moneroSwapBackupAdapter } from '../monero/wallet/swapBackup.ts';

export const swapBackupAdapters: readonly SwapBackupAdapter[] = [
  moneroSwapBackupAdapter,
  bitcoinSwapBackupAdapter,
];
