import {
  createBitcoinClient,
  getBitcoinBackend,
  getBitcoinEndpoint,
  hasBitcoinHostPermission,
} from '../networkConnection';
import { createConfiguredBitcoinCore } from '../core/connection';
import type { BitcoinNetworkId } from './keyMaterial';
import { loadBitcoinWalletRecovery } from './walletVault';

// The one place that turns the user's Bitcoin node settings into a client.
export async function resolveBitcoinBackend(network: BitcoinNetworkId) {
  const backend = await getBitcoinBackend(network);
  if (backend === 'core') return { backend, endpoint: null };
  const endpoint = await getBitcoinEndpoint(network);
  if (!endpoint || !(await hasBitcoinHostPermission(endpoint)))
    throw new Error('Configure and authorize the selected Esplora endpoint in Zebgen.');
  return { backend, endpoint };
}

export async function createBitcoinWalletClient(
  network: BitcoinNetworkId,
  wallet?: { lockSecret: string; walletId: number },
) {
  const { backend, endpoint } = await resolveBitcoinBackend(network);
  if (endpoint) return createBitcoinClient(network, endpoint);
  const client = await createConfiguredBitcoinCore(network);
  if (wallet && backend === 'core') {
    const saved = await loadBitcoinWalletRecovery(wallet.walletId, wallet.lockSecret);
    if (!saved.recovery.core)
      throw new Error('Complete Bitcoin Core wallet recovery in Zebgen first.');
    await client.restorePublicDescriptors(saved.recovery.core, saved.descriptors);
  }
  return client;
}
