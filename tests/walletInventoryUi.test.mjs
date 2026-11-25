import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import React from 'react';

function loadMnemonicBackup() {
  const api = {};
  runInNewContext(
    ts.transpileModule(
      readFileSync(new URL('../entrypoints/popup/MnemonicBackup.tsx', import.meta.url), 'utf8'),
      {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.React,
        },
      },
    ).outputText,
    { exports: api, React },
  );
  return api;
}

function loadAppHandler(name, globals) {
  const source = ts.createSourceFile(
    'App.tsx',
    readFileSync(new URL('../entrypoints/popup/App.tsx', import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  let handler;
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) handler = node.getText(source);
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.ok(handler);
  const api = {};
  runInNewContext(
    ts.transpileModule(`export ${handler}`, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText,
    { exports: api, Error, ...globals },
  );
  return api[name];
}

test('Monero Back stays within its tab and is hidden at the empty starting screen', async () => {
  const source = ts.createSourceFile(
    'App.tsx',
    readFileSync(new URL('../entrypoints/popup/App.tsx', import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  let condition;
  function visit(node) {
    const button = ts.isConditionalExpression(node)
      ? ts.isParenthesizedExpression(node.whenTrue)
        ? node.whenTrue.expression
        : node.whenTrue
      : undefined;
    if (
      button &&
      ts.isJsxElement(button) &&
      button.openingElement.attributes.properties.some(
        (attribute) =>
          ts.isJsxAttribute(attribute) &&
          attribute.name.getText(source) === 'onClick' &&
          attribute.initializer?.getText(source) === '{onBack}',
      )
    )
      condition = node.condition.getText(source);
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.ok(condition);
  for (const [view, mode, count, confirming, expectedBack, expectedView] of [
    ['add', null, 0, false, false, 'add'],
    ['add', 'generate', 0, false, true, 'add'],
    ['add', 'generate', 0, true, true, 'add'],
    ['add', null, 1, false, true, 'wallet'],
    ['settings', null, 0, false, true, 'add'],
    ['settings', null, 1, false, true, 'wallet'],
    ['wallet', null, 1, false, false, 'wallet'],
  ]) {
    let selected = 'monero',
      currentView = view,
      currentMode = mode,
      backup = confirming,
      opened = null;
    const globals = {
      isUnlocked: true,
      selectedWalletType: selected,
      algoBackupConfirm: false,
      moneroBackupConfirm: confirming,
      moneroView: view,
      moneroSetupMode: mode,
      moneroWallets: count ? [{ id: 7 }] : [],
      activeMoneroWalletId: 7,
      setError() {},
      setAlgoBackupConfirm() {},
      setAlgoBackupAnswers() {},
      setMoneroBackupConfirm: (value) => {
        backup = value;
      },
      setMoneroBackupAnswers() {},
      setMoneroSetupMode: (value) => {
        currentMode = value;
      },
      setMoneroMaterial() {},
      setMoneroView: (value) => {
        currentView = value;
      },
      setRecoveredMaterial() {},
      setSelectedWalletType: (value) => {
        selected = value;
      },
      setAlgorandView: () => assert.fail('Monero Back changed Algorand view'),
      onSelectMoneroWallet: async (id) => {
        opened = id;
      },
    };
    assert.equal(runInNewContext(condition, globals), expectedBack);
    await loadAppHandler('onBack', globals)();
    assert.equal(selected, 'monero');
    assert.equal(currentView, expectedView);
    if (confirming) assert.equal(backup, false);
    else if (mode !== null) assert.equal(currentMode, null);
    if (view === 'add' && count > 0) assert.equal(opened, 7);
  }
});

test('shared numbered mnemonic and Word confirmation handle 24 and 25 words', () => {
  const api = loadMnemonicBackup();
  for (const count of [24, 25]) {
    const words = Array.from({ length: count }, (_, index) => `word${index + 1}`);
    const mnemonic = words.join(' ');
    const positions = Array.from(api.mnemonicBackupPositions(mnemonic));
    assert.deepEqual(positions, [3, 12, count]);
    assert.equal(
      api.mnemonicBackupMatches(
        mnemonic,
        positions.map((position) => words[position - 1].toUpperCase()),
      ),
      true,
    );
    assert.equal(api.mnemonicBackupMatches(mnemonic, ['wrong', '', '']), false);
    const display = api.MnemonicWords({ mnemonic, label: 'Recovery mnemonic' });
    const items = React.Children.toArray(display.props.children);
    assert.equal(items.length, count);
    items.forEach((item, index) => {
      const children = React.Children.toArray(item.props.children);
      assert.equal(children[0].props.children, index + 1);
      assert.equal(children[1].props.children, words[index]);
    });
  }
});

test('generated Algorand wallets save only after matching backup words; imports skip the quiz', async () => {
  const { mnemonicBackupMatches } = loadMnemonicBackup();
  const mnemonic = Array.from({ length: 24 }, (_, index) => `word${index + 1}`).join(' ');
  for (const [mode, confirming, answers, expected] of [
    ['generate', false, ['', '', ''], 0],
    ['generate', true, ['wrong', '', ''], 0],
    ['generate', true, ['word3', 'word12', 'word24'], 1],
    ['existing', false, ['', '', ''], 1],
  ]) {
    let saves = 0,
      error = null,
      confirmation;
    const globals = {
      mnemonicBackupMatches,
      normalizedMnemonic: mnemonic,
      mnemonicMode: mode,
      algoBackupConfirm: confirming,
      algoBackupAnswers: answers,
      sessionLockSecret: 'fixture-password',
      setError: (value) => {
        error = value;
      },
      setIsSubmitting() {},
      setAlgoBackupConfirm: (value) => {
        confirmation = value;
      },
      setAlgoBackupAnswers() {},
      importAlgoMnemonic: async (phrase, secret) => {
        assert.equal(phrase, mnemonic);
        assert.equal(secret, 'fixture-password');
        saves++;
        return { algoAddress: 'fixture-address' };
      },
      setIsSignedIn() {},
      setIsUnlocked() {},
      setAlgoAddress() {},
      setAddressIndex() {},
      setMnemonic() {},
      setGeneratedMnemonic() {},
      setMnemonicMode() {},
      setAlgorandView() {},
      refreshAlgoInventory: async () => {},
    };
    await loadAppHandler('onImportMnemonic', globals)({ preventDefault() {} });
    assert.equal(saves, expected);
    if (mode === 'generate' && !confirming) assert.equal(confirmation, true);
    if (confirming && !expected) assert.equal(error, 'Backup words do not match.');
  }
});

test('generated Monero wallets confirm word25 before any restore-height query or save', async () => {
  const { mnemonicBackupMatches } = loadMnemonicBackup();
  const mnemonic = Array.from({ length: 25 }, (_, index) => `word${index + 1}`).join(' ');
  for (const [confirming, answers, expected] of [
    [false, ['', '', ''], 0],
    [true, ['wrong', '', ''], 0],
    [true, ['word3', 'word12', 'word25'], 1],
  ]) {
    let saves = 0,
      heightQueries = 0,
      error = null,
      confirmation;
    const material = { address: 'fixture-monero-address' };
    const globals = {
      mnemonicBackupMatches,
      moneroSetupMode: 'generate',
      moneroMaterial: material,
      generatedMoneroMnemonic: mnemonic,
      moneroBackupConfirm: confirming,
      moneroBackupAnswers: answers,
      sessionLockSecret: 'fixture-password',
      networkSettings: { monero: { network: 'regtest', networkType: 0 } },
      importedPrivateSpendKey: '',
      moneroHistory: 'unused',
      moneroScanStart: '',
      importRestoreHeight: '0',
      setError: (value) => {
        error = value;
      },
      setIsSubmitting() {},
      setMoneroBackupConfirm: (value) => {
        confirmation = value;
      },
      setMoneroBackupAnswers() {},
      currentRestoreHeight: async () => {
        heightQueries++;
        return 150;
      },
      generatedWalletRestoreHeights: async () => ({}),
      saveMoneroWallet: async (keys, secret, height) => {
        assert.equal(keys, material);
        assert.equal(height, 150);
        saves++;
        return 1;
      },
      getMoneroWalletState: async () => ({ wallets: [] }),
      setMoneroMaterial() {},
      setMoneroWallets() {},
      setActiveMoneroWalletId() {},
      setMoneroView() {},
      setMoneroSetupMode() {},
      setImportedPrivateSpendKey() {},
      setCombinedAddressFromPriv() {},
      setCombinedAddressFromPublic() {},
    };
    await loadAppHandler('onSaveMoneroWallet', globals)({ preventDefault() {} });
    assert.equal(saves, expected);
    assert.equal(heightQueries, expected);
    if (!confirming) assert.equal(confirmation, true);
    if (confirming && !expected) assert.equal(error, 'Backup words do not match.');
  }
});

test('shared network badge preserves menus and supports explicit read-only Bitcoin identity', () => {
  const api = {};
  const networks = {};
  runInNewContext(
    ts.transpileModule(
      readFileSync(new URL('../lib/network/networks.ts', import.meta.url), 'utf8'),
      { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
    ).outputText,
    {
      exports: networks,
      URL,
      require(name) {
        if (name === '../wallet/moneroWallet')
          return {
            MoneroNetworkType: { MAINNET: 0, TESTNET: 1, STAGENET: 2 },
          };
        throw new Error(`Unexpected network dependency: ${name}`);
      },
    },
  );
  let open = false;
  const code = ts.transpileModule(
    readFileSync(new URL('../entrypoints/popup/NetworkBadge.tsx', import.meta.url), 'utf8'),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.React,
      },
    },
  ).outputText;
  runInNewContext(code, {
    exports: api,
    React,
    require(name) {
      if (name === 'react')
        return {
          useEffect() {},
          useRef: () => ({ current: null }),
          useState: () => [
            open,
            (update) => {
              open = typeof update === 'function' ? update(open) : update;
            },
          ],
        };
      if (name === '../../lib/network/networks') return networks;
      throw new Error(`Unexpected badge dependency: ${name}`);
    },
  });
  for (const network of ['signet', 'testnet4', 'regtest']) {
    const badge = api.default({ network });
    assert.equal(badge.type, 'span');
    assert.equal(badge.props['aria-label'], `Network: ${networks.networkLabel(network)}`);
    assert.equal(badge.props.style.color, networks.networkColor(network));
    assert.equal(badge.props.onClick, undefined);
  }
  for (const options of [
    ['mainnet', 'testnet', 'localnet'],
    ['mainnet', 'stagenet', 'regtest'],
  ]) {
    open = false;
    let selected;
    const props = {
      network: 'mainnet',
      options,
      onSelect: (value) => {
        selected = value;
      },
    };
    const button = React.Children.toArray(api.default(props).props.children)[0];
    assert.equal(button.props['aria-expanded'], false);
    button.props.onClick();
    const children = React.Children.toArray(api.default(props).props.children);
    assert.equal(children[0].props['aria-expanded'], true);
    assert.equal(children[1].props.role, 'listbox');
    const items = React.Children.toArray(children[1].props.children);
    assert.equal(items[0].props['aria-selected'], true);
    items[1].props.onClick();
    assert.equal(selected, options[1]);
    assert.equal(open, false);
  }
});

test('left navigation groups chains separately from applications and selects the isolated Bitcoin pane', () => {
  const source = ts.createSourceFile(
    'App.tsx',
    readFileSync(new URL('../entrypoints/popup/App.tsx', import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  let navigation;
  function visit(node) {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(source) === 'nav')
      navigation = node;
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.ok(navigation);
  const api = {};
  let selected,
    bitcoinView = 'settings',
    moneroView = 'settings',
    error = 'previous error',
    recovered = 'previous recovery';
  runInNewContext(
    ts.transpileModule(`exports.render = selectedWalletType => (${navigation.getText(source)})`, {
      fileName: 'navigation.tsx',
      compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
    }).outputText,
    {
      exports: api,
      React,
      algorandLogo: 'algorand.png',
      moneroLogo: 'monero.png',
      bitcoinLogo: 'bitcoin.svg',
      leakswapLogo: 'leakswap.svg',
      ArrowLeftRight: () => null,
      setBitcoinView: (value) => {
        bitcoinView = value;
      },
      setMoneroView: (value) => {
        moneroView = value;
      },
      setSelectedWalletType: (value) => {
        selected = value;
      },
      setError: (value) => {
        error = value;
      },
      setRecoveredMaterial: (value) => {
        recovered = value;
      },
    },
  );
  const groups = React.Children.toArray(api.render('monero').props.children.props.children);
  assert.deepEqual(
    groups.map((group) => group.props['aria-label']),
    ['Chains', 'Applications'],
  );
  const groupedButtons = groups.map((group) =>
    React.Children.toArray(group.props.children).filter((child) => child.type === 'button'),
  );
  assert.deepEqual(
    groupedButtons.map((buttons) => buttons.length),
    [3, 1],
  );
  const buttons = groupedButtons.flat();
  const labels = buttons.map((button) => button.props['aria-label']);
  assert.equal(React.Children.toArray(buttons[3].props.children)[0].props.src, 'leakswap.svg');
  assert.equal(
    React.Children.toArray(buttons[3].props.children)[0].props.className,
    'leakswap-navigation-logo',
  );
  assert.deepEqual(labels, ['Algorand', 'Monero', 'Bitcoin', 'LeakSwap']);
  buttons.forEach((button) => {
    const tooltip = React.Children.toArray(button.props.children).find(
      (child) => child.props?.role === 'tooltip',
    );
    assert.equal(tooltip.props.children, button.props['aria-label']);
  });
  assert.equal(React.Children.toArray(buttons[2].props.children)[0].props.src, 'bitcoin.svg');
  assert.equal(buttons[2].props['aria-pressed'], false);
  buttons[2].props.onClick();
  assert.equal(selected, 'bitcoin');
  assert.equal(bitcoinView, 'wallet');
  assert.equal(error, null);
  assert.equal(recovered, null);
  assert.equal(
    React.Children.toArray(api.render(selected).props.children.props.children)[0].props.children[3]
      .props['aria-pressed'],
    true,
  );
  buttons[3].props.onClick();
  assert.equal(selected, 'leakswap');
  assert.equal(moneroView, 'wallet');
});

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
    readFileSync(new URL('../lib/monero/wallet/moneroVault.ts', import.meta.url), 'utf8'),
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
