import { browser } from 'wxt/browser';
import { BITCOIN_GENESIS_HASHES } from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import { bitcoinConnectionKey, hasBitcoinHostPermission } from '../networkConnection.ts';
import type { BitcoinNetworkId } from '../wallet/keyMaterial.ts';
import { BitcoinCore } from './client.ts';
import { openRecord, sealRecord } from '../../wallet/seedVault.ts';
import { coreEndpoint, createHttpCoreRpc, type BitcoinCoreConnection } from './httpTransport.ts';

export const LOCAL_REGTEST_CORE_DEFAULTS = Object.freeze({
  endpoint: 'http://127.0.0.1:18443/',
  username: 'leakswap',
  password: 'leakswap-regtest',
});

export function getBitcoinCoreFormDefaults(
  network: BitcoinNetworkId,
  settings: Pick<BitcoinCoreConnection, 'endpoint' | 'username'> | null = null,
): BitcoinCoreConnection {
  const endpoint =
    settings?.endpoint ??
    (network === 'regtest'
      ? LOCAL_REGTEST_CORE_DEFAULTS.endpoint
      : `http://127.0.0.1:${network === 'testnet4' ? 48332 : 8332}/`);
  const username =
    settings?.username ?? (network === 'regtest' ? LOCAL_REGTEST_CORE_DEFAULTS.username : '');
  const url = new URL(endpoint);
  const localRegtest =
    network === 'regtest' &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
    (username === LOCAL_REGTEST_CORE_DEFAULTS.username ||
      (username === '__cookie__' && url.port === '18443'));
  return {
    endpoint,
    username: localRegtest ? LOCAL_REGTEST_CORE_DEFAULTS.username : username,
    password: localRegtest ? LOCAL_REGTEST_CORE_DEFAULTS.password : '',
  };
}

export function bitcoinCoreConnectionKey(network: BitcoinNetworkId): string {
  bitcoinConnectionKey(network);
  return `zebgen:bitcoin:core:${network}`;
}

async function storedBitcoinCoreSettings(network: BitcoinNetworkId) {
  const key = bitcoinCoreConnectionKey(network);
  const stored = (await browser.storage.local.get(key))[key] as
    | Record<string, unknown>
    | null
    | undefined;
  if (stored === undefined) return null;
  if (
    !stored ||
    typeof stored !== 'object' ||
    Array.isArray(stored) ||
    Object.keys(stored).sort().join(',') !== 'endpoint,password,revision,username' ||
    typeof stored.endpoint !== 'string' ||
    typeof stored.username !== 'string' ||
    typeof stored.revision !== 'string'
  )
    throw new Error('Invalid stored Bitcoin Core settings.');
  return {
    endpoint: coreEndpoint(stored.endpoint),
    username: stored.username,
    revision: stored.revision,
    password: stored.password,
  };
}

export async function getBitcoinCoreSettings(network: BitcoinNetworkId): Promise<{
  endpoint: string;
  username: string;
  revision: string;
} | null> {
  const stored = await storedBitcoinCoreSettings(network);
  return (
    stored && { endpoint: stored.endpoint, username: stored.username, revision: stored.revision }
  );
}

export async function getBitcoinCoreConnection(
  network: BitcoinNetworkId,
  lockSecret: string,
): Promise<BitcoinCoreConnection> {
  const settings = await storedBitcoinCoreSettings(network);
  if (!settings) throw new Error('Configure Bitcoin Core RPC in Zebgen network settings.');
  if (!lockSecret) throw new Error('Unlock Zebgen to use the saved Bitcoin Core RPC credentials.');
  const credential = await openRecord<{ revision?: unknown; password?: unknown }>(
    settings.password,
    lockSecret,
    'Saved Bitcoin Core RPC credentials are unavailable or damaged.',
  );
  if (credential?.revision !== settings.revision || typeof credential.password !== 'string')
    throw new Error('Saved Bitcoin Core RPC credentials do not match their settings.');
  const connection = {
    endpoint: settings.endpoint,
    username: settings.username,
    password: credential.password,
  };
  createHttpCoreRpc(connection);
  return connection;
}

export async function saveBitcoinCoreConnection(
  network: BitcoinNetworkId,
  connection: BitcoinCoreConnection | null,
  lockSecret: string,
): Promise<void> {
  const key = bitcoinCoreConnectionKey(network);
  if (!connection) {
    await browser.storage.local.remove(key);
    return;
  }
  if (network === 'signet') throw new Error('Core Signet is not yet supported.');
  if (!lockSecret) throw new Error('Unlock Zebgen to save Bitcoin Core RPC credentials.');
  createHttpCoreRpc(connection);
  const revision = crypto.randomUUID();
  await browser.storage.local.set({
    [key]: {
      endpoint: coreEndpoint(connection.endpoint),
      username: connection.username,
      revision,
      password: await sealRecord({ revision, password: connection.password }, lockSecret),
    },
  });
}

export async function createConfiguredBitcoinCore(
  network: BitcoinNetworkId,
  lockSecret: string,
): Promise<BitcoinCore> {
  const connection = await getBitcoinCoreConnection(network, lockSecret);
  if (!(await hasBitcoinHostPermission(connection.endpoint)))
    throw new Error('Permission to connect to Bitcoin Core is not granted.');
  return new BitcoinCore(
    { network, genesisHash: BITCOIN_GENESIS_HASHES[network], signetChallenge: '' },
    createHttpCoreRpc(connection),
  );
}
