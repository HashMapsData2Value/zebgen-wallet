import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

test('returning to the dashboard refreshes externally saved wallets and cleans up listeners', async () => {
  const source = ts.createSourceFile(
    'App.tsx',
    readFileSync(new URL('../entrypoints/popup/App.tsx', import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  let effect;
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(source) === 'useEffect' &&
      node.arguments[0]?.getText(source).includes('Unable to refresh Monero wallet inventory')
    )
      effect = node.arguments[0].getText(source);
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.ok(effect);
  const listeners = new Map();
  let tick;
  let cleared = false;
  const events = {
    addEventListener: (name, listener) => listeners.set(name, listener),
    removeEventListener: (name) => listeners.delete(name),
    visibilityState: 'visible',
    setInterval: (callback, delay) => {
      assert.equal(delay, 5000);
      tick = callback;
      return 1;
    },
    clearInterval: (timer) => {
      assert.equal(timer, 1);
      cleared = true;
    },
  };
  let wallets = [{ id: 1 }],
    displayed;
  const api = {};
  runInNewContext(
    ts.transpileModule(`exports.subscribe = ${effect}`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText,
    {
      exports: api,
      window: events,
      document: events,
      console,
      getMoneroWalletState: async () => ({ wallets }),
      setMoneroWallets: (value) => {
        displayed = value;
      },
    },
  );
  const cleanup = api.subscribe();
  wallets = [{ id: 1 }, { id: 2, address: 'recovered' }];
  listeners.get('focus')();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(displayed.length, 2);
  wallets = [{ id: 1 }, { id: 2 }, { id: 3 }];
  listeners.get('visibilitychange')();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(displayed.length, 3);
  wallets = [...wallets, { id: 4, address: 'newly-recovered' }];
  tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(displayed.length, 4);
  events.visibilityState = 'hidden';
  wallets = [...wallets, { id: 5 }];
  tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(displayed.length, 4);
  cleanup();
  assert.equal(cleared, true);
  assert.equal(listeners.size, 0);
});

test('saving the first recovered wallet preserves an explicitly empty active Monero account', async () => {
  const source = ts.createSourceFile(
    'moneroVault.ts',
    readFileSync(new URL('../lib/wallet/moneroVault.ts', import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  const declaration = source.statements.find(
    (node) => ts.isFunctionDeclaration(node) && node.name?.text === 'getMoneroWalletState',
  );
  assert.ok(declaration);
  const approvalSource = ts.createSourceFile(
    'connectionApproval.ts',
    readFileSync(new URL('../lib/provider/connectionApproval.ts', import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  const activeAccounts = approvalSource.statements.find(
    (node) => ts.isFunctionDeclaration(node) && node.name?.text === 'activeConnectionAccounts',
  );
  assert.ok(activeAccounts);
  let meta = { activeMoneroKeyId: null };
  const records = [];
  const context = {
    exports: {},
    getWalletMeta: async () => meta,
    getAllMoneroKeyRecords: async () => records,
    getSignedInState: async () => ({ algoAddress: 'same-algorand-account' }),
  };
  runInNewContext(
    ts.transpileModule(
      `${declaration.getText(source)}\n${activeAccounts.getText(approvalSource)}`,
      {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
      },
    ).outputText,
    context,
  );
  assert.equal((await context.exports.getMoneroWalletState()).activeWalletId, null);
  const approved = JSON.stringify(await context.exports.activeConnectionAccounts());
  records.push({ id: 7, address: 'recovered-combined-address', createdAt: '2026-11-04' });
  const state = await context.exports.getMoneroWalletState();
  assert.equal(state.wallets[0].address, 'recovered-combined-address');
  assert.equal(state.activeWalletId, null);
  assert.equal(JSON.stringify(await context.exports.activeConnectionAccounts()), approved);
  meta = { activeMoneroKeyId: 7 };
  assert.equal((await context.exports.getMoneroWalletState()).activeWalletId, 7);
  assert.equal(
    (await context.exports.activeConnectionAccounts()).moneroAddress,
    'recovered-combined-address',
  );
  meta = {};
  assert.equal((await context.exports.getMoneroWalletState()).activeWalletId, 7);
});

test('opening Monero reconciles externally added wallets and unlocks an explicit selected ID', async () => {
  const source = ts.createSourceFile(
    'App.tsx',
    readFileSync(new URL('../entrypoints/popup/App.tsx', import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  let handler;
  let cardCondition;
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'onSelectMonero')
      handler = node.getText(source);
    if (
      ts.isConditionalExpression(node) &&
      node.whenTrue.getText(source).includes('<MoneroAddressCard')
    )
      cardCondition = node.condition.getText(source);
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.ok(handler);
  assert.ok(cardCondition);
  for (const [walletId, walletIndex, expected] of [
    [7, 0, true],
    [null, -1, false],
    [99, -1, false],
  ]) {
    assert.equal(
      runInNewContext(cardCondition, {
        networkSettings: {},
        moneroMaterial: {},
        activeMoneroWalletId: walletId,
        activeMoneroWalletIndex: walletIndex,
      }),
      expected,
    );
  }
  for (const [selectedId, wallets, savedId, expectedId] of [
    [null, [{ id: 7 }], 7, 7],
    [99, [{ id: 7 }], 7, 7],
    [8, [{ id: 7 }, { id: 8 }], 7, 8],
    [null, [], null, null],
  ]) {
    const calls = [];
    const state = {};
    const material = { address: 'selected-public-address' };
    const context = {
      exports: {},
      Error,
      sessionLockSecret: 'test-secret',
      networkSettings: { monero: { networkType: 'stagenet' } },
      activeMoneroWalletId: selectedId,
      getMoneroWalletState: async () => ({ wallets, activeWalletId: savedId }),
      unlockMoneroWallet: async (...args) => {
        calls.push(args);
        return material;
      },
      setError: (value) => {
        state.error = value;
      },
      setMoneroWallets: (value) => {
        state.wallets = value;
      },
      setActiveMoneroWalletId: (value) => {
        state.walletId = value;
      },
      setMoneroMaterial: (value) => {
        state.material = value;
      },
      setMoneroView: (value) => {
        state.view = value;
      },
      setMoneroSetupMode() {},
      setSelectedWalletType() {},
    };
    runInNewContext(
      ts.transpileModule(`${handler}\nexports.open = onSelectMonero;`, {
        compilerOptions: { target: ts.ScriptTarget.ES2022 },
      }).outputText,
      context,
    );
    await context.exports.open();
    assert.equal(state.error, null);
    assert.equal(state.wallets, wallets);
    assert.equal(state.walletId, expectedId);
    assert.equal(state.material, expectedId === null ? null : material);
    assert.equal(state.view, expectedId === null ? 'add' : 'wallet');
    assert.deepEqual(calls, expectedId === null ? [] : [['test-secret', 'stagenet', expectedId]]);
  }
});
