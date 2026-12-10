import * as bip39 from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { createWalletLock } from '../../../lib/wallet/walletLock';
import { importAlgoMnemonic } from '../../../lib/algorand/wallet/algoWallet';
import { saveNetworkSettings } from '../../../lib/network/networkStore';
import { cloneAlgorandPreset, cloneMoneroPreset } from '../../../lib/network/networks';
import { generateMoneroKeyMaterial } from '../../../lib/monero/wallet/keyMaterial';
import { saveMoneroWallet } from '../../../lib/wallet/moneroVault';
import { onExtensionMessage } from './extension';
import { moneroNode } from './moneroNode';
import type { AlgorandNode } from './algorandNode';

export const SECRET = 'correct horse battery staple';

// A freshly installed Zebgen set up through its own APIs: lock, Algorand seed, a normal Monero
// funding wallet, and LocalNet/regtest settings pointing at the fake nodes.
export interface FundingWalletOptions {
  restoreHeight?: number;
  restoreNetwork?: string;
  scanRestoreHeights?: Record<string, number>;
}

// Background services that Zebgen's pages reach through extension messages.
export function connectZebgen(moneroNetwork: string): void {
  moneroNode.network = moneroNetwork;
  onExtensionMessage('monero:probeDaemon', () => ({ ok: true, height: moneroNode.height }));
}

export async function installZebgen(algod: AlgorandNode, wallet: FundingWalletOptions = {}) {
  const algorand = cloneAlgorandPreset(algod.network);
  algorand.algod = algod.endpoint;
  // The Monero network Zebgen pairs with each Algorand network for swaps.
  const monero = cloneMoneroPreset(algod.network === 'testnet' ? 'stagenet' : 'regtest');
  await saveNetworkSettings({ algorand, monero });
  connectZebgen(monero.network);
  await createWalletLock(SECRET);
  const mnemonic = bip39.generateMnemonic(wordlist, 256);
  const { algoAddress } = await importAlgoMnemonic(mnemonic, SECRET);
  const funding = generateMoneroKeyMaterial(monero.networkType);
  const fundingWalletId = await saveMoneroWallet(
    funding,
    SECRET,
    wallet.restoreHeight ?? 12,
    true,
    wallet.restoreNetwork ?? monero.network,
    wallet.scanRestoreHeights,
  );
  return { algoAddress: algoAddress as string, funding, fundingWalletId, monero };
}
