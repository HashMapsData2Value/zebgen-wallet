import { browser } from 'wxt/browser';
import { BITCOIN_GENESIS_HASHES } from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import { bitcoinConnectionKey, hasBitcoinHostPermission } from '../networkConnection.ts';
import type { BitcoinNetworkId } from '../wallet/keyMaterial.ts';
import { BitcoinCore } from './client.ts';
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

export async function getBitcoinCoreSettings(network: BitcoinNetworkId): Promise<{
  endpoint: string;
  username: string;
  revision: string;
} | null> {
  const key = bitcoinCoreConnectionKey(network);
  const stored = (await browser.storage.local.get(key))[key];
  if (stored === undefined) return null;
  if (
    !stored ||
    typeof stored !== 'object' ||
    Array.isArray(stored) ||
    !('endpoint' in stored) ||
    typeof stored.endpoint !== 'string' ||
    !('username' in stored) ||
    typeof stored.username !== 'string' ||
    !('revision' in stored) ||
    typeof stored.revision !== 'string'
  )
    throw new Error('Invalid stored Bitcoin Core settings.');
  return {
    endpoint: coreEndpoint(stored.endpoint),
    username: stored.username,
    revision: stored.revision,
  };
}

export async function getBitcoinCoreConnection(
  network: BitcoinNetworkId,
): Promise<BitcoinCoreConnection> {
  const settings = await getBitcoinCoreSettings(network);
  if (!settings) throw new Error('Configure Bitcoin Core RPC in Zebgen network settings.');
  const key = bitcoinCoreConnectionKey(network);
  const credential = (await browser.storage.session.get(key))[key];
  if (
    !credential ||
    typeof credential !== 'object' ||
    !('revision' in credential) ||
    credential.revision !== settings.revision ||
    !('password' in credential) ||
    typeof credential.password !== 'string'
  )
    throw new Error(
      'Re-enter your Bitcoin Core RPC password in network settings for this browser session.',
    );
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
): Promise<void> {
  const key = bitcoinCoreConnectionKey(network);
  if (!connection) {
    await browser.storage.session.remove(key);
    await browser.storage.local.remove(key);
    return;
  }
  if (network === 'signet') throw new Error('Core Signet is not yet supported.');
  createHttpCoreRpc(connection);
  const revision = crypto.randomUUID();
  await browser.storage.session.set({ [key]: { revision, password: connection.password } });
  await browser.storage.local.set({
    [key]: {
      endpoint: coreEndpoint(connection.endpoint),
      username: connection.username,
      revision,
    },
  });
}

export async function createConfiguredBitcoinCore(network: BitcoinNetworkId): Promise<BitcoinCore> {
  const connection = await getBitcoinCoreConnection(network);
  if (!(await hasBitcoinHostPermission(connection.endpoint)))
    throw new Error('Permission to connect to Bitcoin Core is not granted.');
  return new BitcoinCore(
    { network, genesisHash: BITCOIN_GENESIS_HASHES[network], signetChallenge: '' },
    createHttpCoreRpc(connection),
  );
}
