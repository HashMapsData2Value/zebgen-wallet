import { browser } from 'wxt/browser';
import { BITCOIN_GENESIS_HASHES } from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import { BitcoinEsplora } from './esplora.ts';
import type { BitcoinDataSource } from './contracts.ts';
import type { BitcoinNetworkId } from './wallet/keyMaterial.ts';

export const DEFAULT_BITCOIN_ENDPOINTS: Readonly<Record<BitcoinNetworkId, string>> = Object.freeze({
  mainnet: 'https://mempool.space/api',
  signet: 'https://mempool.space/signet/api',
  testnet4: 'https://mempool.space/testnet4/api',
  regtest: '',
});

export function bitcoinConnectionKey(network: BitcoinNetworkId): string {
  if (!Object.hasOwn(BITCOIN_GENESIS_HASHES, network))
    throw new Error('Unsupported Bitcoin network.');
  return `zebgen:bitcoin:connection:${network}`;
}

export type BitcoinBackend = 'esplora' | 'core';

export function bitcoinBackendKey(network: BitcoinNetworkId): string {
  bitcoinConnectionKey(network);
  return `zebgen:bitcoin:backend:${network}`;
}

export async function getBitcoinBackend(network: BitcoinNetworkId): Promise<BitcoinBackend> {
  const key = bitcoinBackendKey(network);
  const stored = (await browser.storage.local.get(key))[key];
  if (stored === undefined || stored === 'esplora') return 'esplora';
  if (stored !== 'core' || network === 'signet') throw new Error('Invalid stored Bitcoin backend.');
  return 'core';
}

export async function saveBitcoinBackend(
  network: BitcoinNetworkId,
  backend: BitcoinBackend | null,
): Promise<void> {
  const key = bitcoinBackendKey(network);
  if (backend === null) {
    await browser.storage.local.remove(key);
    return;
  }
  if (!['esplora', 'core'].includes(backend) || (network === 'signet' && backend === 'core'))
    throw new Error('Unsupported Bitcoin backend.');
  await browser.storage.local.set({ [key]: backend });
}

export function createBitcoinClient(
  network: BitcoinNetworkId,
  endpoint: string,
): BitcoinDataSource {
  bitcoinConnectionKey(network);
  return new BitcoinEsplora(endpoint.trim(), {
    network,
    genesisHash: BITCOIN_GENESIS_HASHES[network],
    signetChallenge: '',
  });
}

export async function getBitcoinEndpoint(network: BitcoinNetworkId): Promise<string | null> {
  const key = bitcoinConnectionKey(network);
  const stored = await browser.storage.local.get(key);
  const endpoint: unknown = stored[key];
  if (endpoint === undefined) return null;
  if (typeof endpoint !== 'string') throw new Error('Invalid stored Bitcoin node URL.');
  createBitcoinClient(network, endpoint);
  return endpoint;
}

export async function saveBitcoinEndpoint(
  network: BitcoinNetworkId,
  endpoint: string | null,
): Promise<void> {
  const key = bitcoinConnectionKey(network);
  if (endpoint === null) {
    await browser.storage.local.remove(key);
    return;
  }
  createBitcoinClient(network, endpoint);
  await browser.storage.local.set({ [key]: new URL(endpoint.trim()).href.replace(/\/$/, '') });
}

export async function hasBitcoinHostPermission(endpoint: string): Promise<boolean> {
  const url = new URL(endpoint);
  return browser.permissions.contains({ origins: [`${url.protocol}//${url.hostname}/*`] });
}
