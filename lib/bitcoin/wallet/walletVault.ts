import { openDB, type DBSchema } from 'idb';
import { authenticateWallet } from '../../wallet/walletLock';
import { decryptSeed, encryptSeed } from '../../wallet/seedVault';
import {
  validateBitcoinRecoveryBackup,
  validateBitcoinRecoveryMetadata,
  type BitcoinRecoveryBackup,
  type BitcoinRecoveryMetadata,
} from '../recovery.ts';
import {
  deriveBitcoinWalletAddress,
  withBitcoinSigningKey,
  deriveBitcoinPublicDescriptors,
  normalizeBitcoinMnemonic,
  validateBitcoinWalletOptions,
  type BitcoinNetworkId,
  type BitcoinWalletOptions,
} from './keyMaterial';

export interface BitcoinWalletSummary {
  id: number;
  network: BitcoinNetworkId;
  account: number;
  address: string;
  derivationPath: string;
  createdAt: string;
}

interface BitcoinWalletRecord extends Omit<BitcoinWalletSummary, 'id'> {
  id?: number;
  encryptedSeed: ArrayBuffer;
  salt: Uint8Array;
  iv: Uint8Array;
}

interface BitcoinWalletDatabase extends DBSchema {
  wallets: {
    key: number;
    value: BitcoinWalletRecord;
    indexes: { identity: [string, number, string] };
  };
  settings: { key: string; value: number | null };
}

const database = openDB<BitcoinWalletDatabase>('zebgen-bitcoin-wallet', 1, {
  upgrade(db) {
    const wallets = db.createObjectStore('wallets', { keyPath: 'id', autoIncrement: true });
    wallets.createIndex('identity', ['network', 'account', 'address'], { unique: true });
    db.createObjectStore('settings');
  },
});

function summary(record: BitcoinWalletRecord): BitcoinWalletSummary {
  validateBitcoinWalletOptions(record);
  if (
    !Number.isSafeInteger(record.id) ||
    record.id! < 1 ||
    typeof record.address !== 'string' ||
    typeof record.derivationPath !== 'string' ||
    typeof record.createdAt !== 'string'
  )
    throw new Error('Invalid Bitcoin wallet record.');
  return {
    id: record.id!,
    network: record.network,
    account: record.account,
    address: record.address,
    derivationPath: record.derivationPath,
    createdAt: record.createdAt,
  };
}

function bindRecoveryToWallet(
  metadata: BitcoinRecoveryMetadata,
  mnemonic: string,
  options: BitcoinWalletOptions,
) {
  if (metadata.core) {
    const descriptors = deriveBitcoinPublicDescriptors(mnemonic, options);
    if (
      metadata.core.receiving.split('#')[0] !== descriptors.receiving ||
      metadata.core.change.split('#')[0] !== descriptors.change
    )
      throw new Error('Bitcoin recovery metadata does not belong to its encrypted wallet.');
  }
  return metadata;
}

export async function listBitcoinWallets() {
  const db = await database;
  const transaction = db.transaction(['wallets', 'settings'], 'readonly');
  const [records, activeWalletId] = await Promise.all([
    transaction.objectStore('wallets').getAll(),
    transaction.objectStore('settings').get('activeWalletId'),
  ]);
  await transaction.done;
  return { wallets: records.map(summary), activeWalletId: activeWalletId ?? null };
}

export async function importBitcoinWallet(
  mnemonic: string,
  lockSecret: string,
  options: BitcoinWalletOptions,
  recovery: BitcoinRecoveryMetadata | BitcoinRecoveryBackup = {
    version: 1,
    origin: 'imported',
    birth: null,
    core: null,
  },
): Promise<BitcoinWalletSummary> {
  const normalized = normalizeBitcoinMnemonic(mnemonic);
  const configuration = validateBitcoinWalletOptions(options);
  await authenticateWallet(lockSecret);
  const derived = deriveBitcoinWalletAddress(normalized, configuration);
  const metadata =
    'kind' in recovery
      ? validateBitcoinRecoveryBackup(recovery, { ...configuration, address: derived.address })
      : validateBitcoinRecoveryMetadata(recovery, configuration.network);
  bindRecoveryToWallet(metadata, normalized, configuration);
  const material = new TextEncoder().encode(
    JSON.stringify({
      version: 2,
      mnemonic: normalized,
      ...configuration,
      ...derived,
      recovery: metadata,
    }),
  );
  try {
    const encrypted = await encryptSeed(material, lockSecret);
    const record: BitcoinWalletRecord = {
      network: configuration.network,
      account: configuration.account,
      ...derived,
      createdAt: new Date().toISOString(),
      ...encrypted,
    };
    const transaction = (await database).transaction(['wallets', 'settings'], 'readwrite');
    try {
      const store = transaction.objectStore('wallets');
      const existing = await store
        .index('identity')
        .getKey([record.network, record.account, record.address]);
      if (existing !== undefined) throw new Error('This Bitcoin wallet has already been imported.');
      const id = await store.add(record);
      await transaction.objectStore('settings').put(id, 'activeWalletId');
      await transaction.done;
      return summary({ ...record, id });
    } catch (error) {
      try {
        transaction.abort();
      } catch {}
      await transaction.done.catch(() => {});
      throw error;
    }
  } finally {
    material.fill(0);
  }
}

async function openBitcoinWallet(walletId: number, lockSecret: string) {
  if (!Number.isSafeInteger(walletId) || walletId < 1)
    throw new Error('Invalid Bitcoin wallet ID.');
  await authenticateWallet(lockSecret);
  const record = await (await database).get('wallets', walletId);
  if (!record) throw new Error('Bitcoin wallet not found.');
  const wallet = summary(record);
  const material = await decryptSeed(record.encryptedSeed, lockSecret, record.salt, record.iv);
  try {
    const payload: unknown = JSON.parse(new TextDecoder().decode(material));
    if (
      !payload ||
      typeof payload !== 'object' ||
      !('version' in payload) ||
      (payload.version !== 1 && payload.version !== 2) ||
      !('mnemonic' in payload) ||
      typeof payload.mnemonic !== 'string' ||
      !('passphrase' in payload) ||
      typeof payload.passphrase !== 'string' ||
      !('network' in payload) ||
      payload.network !== wallet.network ||
      !('account' in payload) ||
      payload.account !== wallet.account ||
      !('address' in payload) ||
      payload.address !== wallet.address ||
      !('derivationPath' in payload) ||
      payload.derivationPath !== wallet.derivationPath
    )
      throw new Error('Bitcoin wallet metadata does not match its encrypted backup.');
    const derived = deriveBitcoinWalletAddress(payload.mnemonic, {
      ...wallet,
      passphrase: payload.passphrase,
    });
    if (derived.address !== wallet.address || derived.derivationPath !== wallet.derivationPath)
      throw new Error('Bitcoin wallet address does not match its mnemonic.');
    const recovery =
      payload.version === 1
        ? { version: 1 as const, origin: 'legacy' as const, birth: null, core: null }
        : validateBitcoinRecoveryMetadata(
            'recovery' in payload ? payload.recovery : undefined,
            wallet.network,
          );
    bindRecoveryToWallet(recovery, payload.mnemonic, { ...wallet, passphrase: payload.passphrase });
    return { wallet, mnemonic: payload.mnemonic, passphrase: payload.passphrase, recovery, record };
  } finally {
    material.fill(0);
  }
}

export async function loadBitcoinWallet(walletId: number, lockSecret: string) {
  const { wallet } = await openBitcoinWallet(walletId, lockSecret);
  return wallet;
}

export async function withBitcoinWalletSigningKey<Result>(
  walletId: number,
  lockSecret: string,
  operation: (wallet: BitcoinWalletSummary, privateKey: Uint8Array) => Promise<Result>,
): Promise<Result> {
  const opened = await openBitcoinWallet(walletId, lockSecret);
  return withBitcoinSigningKey(
    opened.mnemonic,
    { ...opened.wallet, passphrase: opened.passphrase },
    (privateKey) => operation(opened.wallet, privateKey),
  );
}

export async function selectBitcoinWallet(walletId: number, lockSecret: string) {
  const wallet = await loadBitcoinWallet(walletId, lockSecret);
  await (await database).put('settings', walletId, 'activeWalletId');
  return wallet;
}

export async function revealBitcoinWallet(walletId: number, lockSecret: string) {
  const { mnemonic, passphrase, recovery } = await openBitcoinWallet(walletId, lockSecret);
  return { mnemonic, passphrase, recovery };
}

export async function loadBitcoinWalletRecovery(walletId: number, lockSecret: string) {
  const opened = await openBitcoinWallet(walletId, lockSecret);
  const descriptors = deriveBitcoinPublicDescriptors(opened.mnemonic, {
    ...opened.wallet,
    passphrase: opened.passphrase,
  });
  return { recovery: opened.recovery, descriptors };
}

export async function updateBitcoinWalletRecovery(
  walletId: number,
  lockSecret: string,
  recovery: BitcoinRecoveryMetadata,
) {
  const opened = await openBitcoinWallet(walletId, lockSecret);
  const metadata = validateBitcoinRecoveryMetadata(recovery, opened.wallet.network);
  bindRecoveryToWallet(metadata, opened.mnemonic, {
    ...opened.wallet,
    passphrase: opened.passphrase,
  });
  const material = new TextEncoder().encode(
    JSON.stringify({
      version: 2,
      mnemonic: opened.mnemonic,
      passphrase: opened.passphrase,
      network: opened.wallet.network,
      account: opened.wallet.account,
      address: opened.wallet.address,
      derivationPath: opened.wallet.derivationPath,
      recovery: metadata,
    }),
  );
  try {
    const encrypted = await encryptSeed(material, lockSecret);
    const transaction = (await database).transaction('wallets', 'readwrite');
    try {
      const store = transaction.objectStore('wallets');
      const current = await store.get(walletId);
      const previousBytes = new Uint8Array(opened.record.encryptedSeed);
      const currentBytes = current ? new Uint8Array(current.encryptedSeed) : new Uint8Array();
      if (
        !current ||
        current.encryptedSeed.byteLength !== opened.record.encryptedSeed.byteLength ||
        JSON.stringify(summary(current)) !== JSON.stringify(opened.wallet) ||
        !currentBytes.every((value, index) => value === previousBytes[index])
      )
        throw new Error('Bitcoin wallet changed while saving recovery metadata.');
      await store.put({ ...current, ...encrypted });
      await transaction.done;
    } catch (error) {
      try {
        transaction.abort();
      } catch {}
      await transaction.done.catch(() => {});
      throw error;
    }
  } finally {
    material.fill(0);
  }
}
