import { createBitcoinClient, type BitcoinBackend } from '../networkConnection';
import { createConfiguredBitcoinCore } from '../core/connection';
import type { BitcoinNetworkId } from './keyMaterial';
import { loadBitcoinWalletRecovery } from './walletVault';

export async function createBitcoinWalletClient(
  network: BitcoinNetworkId,
  backend: BitcoinBackend,
  endpoint: string | null,
  lockSecret: string,
  walletId?: number,
) {
  if (backend === 'esplora') {
    if (!endpoint)
      throw new Error('Configure and authorize the selected Esplora endpoint in Zebgen.');
    return createBitcoinClient(network, endpoint);
  }
  const client = await createConfiguredBitcoinCore(network);
  if (walletId !== undefined) {
    const saved = await loadBitcoinWalletRecovery(walletId, lockSecret);
    if (!saved.recovery.core)
      throw new Error('Complete Bitcoin Core wallet recovery in Zebgen first.');
    await client.restorePublicDescriptors(saved.recovery.core, saved.descriptors);
  }
  return client;
}
