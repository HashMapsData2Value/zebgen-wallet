import { beforeEach, vi } from 'vitest';
import { browser, resetExtension } from './extension';
import { unmount } from './render';
import { resetHttp } from './http';
import { mockedMoneroWasm, resetMoneroNode } from './moneroNode';

vi.mock('zebgen-monero-wasm', (original) => mockedMoneroWasm(original));

// Pass-through spies: the real functions run, tests only count how often keys were used.
const spy = <T extends Record<string, unknown>>(module: T, ...names: (keyof T)[]) => ({
  ...module,
  ...Object.fromEntries(names.map((name) => [name, vi.fn(module[name] as never)])),
});
vi.mock('../../../lib/algorand/wallet/algoWallet', async (original) =>
  spy(await original<Record<string, unknown>>(), 'signRawTransactions'),
);
// Saved shares are unlocked on every agreement load to prove possession; a share is only used
// to sign a revealing settlement or to rebuild a key from a revealed one.
vi.mock('leakswap-utils/dist/secp256k1.js', async (original) =>
  spy(
    await original<Record<string, unknown>>(),
    'leakySignSecp256k1',
    'combineSecp256k1PrivateKeys',
  ),
);
vi.mock('../../../lib/wallet/leakySign', async (original) =>
  spy(await original<Record<string, unknown>>(), 'leakySign'),
);
vi.mock('../../../lib/monero/wallet/moneroVault', async (original) =>
  spy(await original<Record<string, unknown>>(), 'unlockMoneroWallet'),
);
vi.mock('../../../lib/bitcoin/wallet/walletVault', async (original) =>
  spy(await original<Record<string, unknown>>(), 'withBitcoinWalletSigningKey'),
);

// Uninstalls Zebgen: empty extension storage and IndexedDB stores. Stores are cleared rather
// than databases deleted, because modules keep their connections open.
export async function wipeZebgen(): Promise<void> {
  await resetExtension();
  for (const { name, version } of await indexedDB.databases()) {
    if (!name) continue;
    const database = await openDatabase(name, version);
    const stores = [...database.objectStoreNames];
    if (stores.length) {
      const transaction = database.transaction(stores, 'readwrite');
      for (const store of stores) transaction.objectStore(store).clear();
      await done(transaction);
    }
    database.close();
  }
}

function openDatabase(name: string, version?: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, version);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function done(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
}

type Snapshot = {
  local: Record<string, unknown>;
  session: Record<string, unknown>;
  databases: Record<string, Record<string, [IDBValidKey, unknown][]>>;
};

// Zebgen's complete persisted state, so an expensive real setup can be replayed per test.
export async function snapshotZebgen(): Promise<Snapshot> {
  const databases: Snapshot['databases'] = {};
  for (const { name } of await indexedDB.databases()) {
    if (!name) continue;
    const database = await openDatabase(name);
    const stores = [...database.objectStoreNames];
    databases[name] = {};
    if (stores.length) {
      const transaction = database.transaction(stores, 'readonly');
      for (const store of stores) {
        const keys = transaction.objectStore(store).getAllKeys();
        const values = transaction.objectStore(store).getAll();
        transaction.addEventListener('complete', () => {
          databases[name][store] = keys.result.map((key, index) => [key, values.result[index]]);
        });
      }
      await done(transaction);
    }
    database.close();
  }
  return {
    local: await browser.storage.local.get(null),
    session: await browser.storage.session.get(null),
    databases,
  };
}

export async function restoreZebgen(snapshot: Snapshot): Promise<void> {
  await wipeZebgen();
  await browser.storage.local.set(snapshot.local);
  await browser.storage.session.set(snapshot.session);
  for (const [name, stores] of Object.entries(snapshot.databases)) {
    const names = Object.keys(stores);
    if (!names.length) continue;
    const database = await openDatabase(name);
    const transaction = database.transaction(names, 'readwrite');
    for (const store of names) {
      const target = transaction.objectStore(store);
      for (const [key, value] of stores[store])
        target.keyPath === null ? target.put(value, key) : target.put(value);
    }
    await done(transaction);
    database.close();
  }
}

// Each test starts from an uninstalled Zebgen with fresh fake nodes.
beforeEach(async () => {
  // A popup left open by the previous test closes before anything is observed.
  unmount();
  vi.clearAllMocks();
  await wipeZebgen();
  resetHttp();
  resetMoneroNode();
});
