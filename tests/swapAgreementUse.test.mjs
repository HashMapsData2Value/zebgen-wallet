import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  agreementUseKey,
  nextAgreementUse,
  reserveAgreementUse,
} from '../lib/wallet/swapAgreementUse.ts';

const identity = { genesisHash: 'A'.repeat(43) + '=', digest: 'ab'.repeat(32) };
const app = { appId: '123' };
const otherApp = { appId: '124' };

function storage() {
  const records = new Map();
  let queue = Promise.resolve();
  return {
    records,
    savedAppIds: async () => [],
    withLock(action) {
      const result = queue.then(action);
      queue = result.catch(() => {});
      return result;
    },
    read: async (key) => structuredClone(records.get(key) ?? null),
    write: async (key, record) => {
      records.set(key, structuredClone(record));
    },
  };
}

test('first verified application is immutable and survives repeated binding', async () => {
  const store = storage();
  await reserveAgreementUse(store, identity, app);
  await reserveAgreementUse({ ...store }, identity, app);
  await assert.rejects(reserveAgreementUse(store, identity, otherApp), /another application/);
  assert.deepEqual(store.records.get(agreementUseKey(identity)), {
    version: 1,
    ...identity,
    ...app,
  });
});

test('saved agreement records constrain first use without modifying recovery records', async () => {
  const saved = ['123'];
  const record = nextAgreementUse(identity, null, app, saved);
  assert.deepEqual(saved, ['123']);
  assert.equal(record.appId, '123');
  assert.throws(() => nextAgreementUse(identity, null, otherApp, saved), /another application/);
  assert.throws(() => nextAgreementUse(identity, null, app, ['123', '124']), /another application/);
});

test('competing save and funding contexts cannot bind two app IDs', async () => {
  const store = storage();
  const results = await Promise.allSettled(
    [app, otherApp].map((use) => reserveAgreementUse({ ...store }, identity, use)),
  );
  assert.deepEqual(
    results.map((result) => result.status),
    ['fulfilled', 'rejected'],
  );
});

test('storage read, saved lookup and write failures propagate before approval succeeds', async () => {
  for (const operation of ['read', 'savedAppIds', 'write']) {
    const store = storage();
    store[operation] = async () => {
      throw new Error(operation + ' failed');
    };
    await assert.rejects(
      reserveAgreementUse(store, identity, app),
      new RegExp(operation + ' failed'),
    );
    assert.equal(store.records.size, 0);
  }
});

test('persisted write followed by a lost response still binds the application', async () => {
  const store = storage();
  const write = store.write;
  await assert.rejects(
    reserveAgreementUse(
      {
        ...store,
        write: async (...args) => {
          await write(...args);
          throw new Error('response lost');
        },
      },
      identity,
      app,
    ),
    /response lost/,
  );
  await assert.rejects(reserveAgreementUse(store, identity, otherApp), /another application/);
  await reserveAgreementUse(store, identity, app);
});

test('malformed, future-version and identity-swapped records fail closed', () => {
  const valid = { version: 1, ...identity, ...app };
  for (const previous of [
    undefined,
    {},
    { ...valid, version: 2 },
    { ...valid, digest: 'cd'.repeat(32) },
    { ...valid, genesisHash: 'B'.repeat(43) + '=' },
    { ...valid, appId: '01' },
    { ...valid, appId: '18446744073709551616' },
    { ...valid, deploymentTxId: 'A'.repeat(52) },
    { ...valid, confirmed: true },
  ]) {
    assert.throws(() => nextAgreementUse(identity, previous, app, []));
  }
  for (const use of [{ appId: '0' }, { appId: '01' }, { appId: 123 }]) {
    assert.throws(() => nextAgreementUse(identity, null, use, []));
  }
});

test('digest and genesis scope storage and lock-independent identities', async () => {
  const store = storage();
  await reserveAgreementUse(store, identity, app);
  for (const other of [
    { ...identity, digest: 'cd'.repeat(32) },
    { ...identity, genesisHash: 'B'.repeat(43) + '=' },
  ]) {
    assert.notEqual(agreementUseKey(identity), agreementUseKey(other));
    await reserveAgreementUse(store, other, otherApp);
  }
  assert.equal(store.records.size, 3);
});
