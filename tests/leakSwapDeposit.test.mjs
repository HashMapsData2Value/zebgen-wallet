import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as jsx from 'react/jsx-runtime';
import { withVerifiedAlgod } from './helpers/verifiedAlgod.mjs';

function load(path, dependencies = {}, globals = {}) {
  const api = {};
  const code = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
  runInNewContext(code, {
    exports: api,
    TextDecoder,
    console: { error() {} },
    ...globals,
    require: withVerifiedAlgod(
      (name) => {
        if (name in dependencies) return dependencies[name];
        if (name === 'lucide-react') return { LoaderCircle: () => null };
        if (name.endsWith('.css')) return {};
        throw new Error(`Unexpected dependency ${name}`);
      },
      { esModuleInterop: false },
    ),
  });
  return api;
}
const params = { agreementDigest: 'ab'.repeat(32), appId: '42' };

function panel() {
  const states = [];
  const refs = [];
  const effects = [];
  let stateIndex = 0;
  let refIndex = 0;
  const calls = { prepare: 0, submit: 0, complete: 0, cancel: 0, discard: 0, verified: 0 };
  const control = {
    uncertain: false,
    changed: false,
    wrongAmount: false,
    disconnected: false,
    expired: false,
    existing: false,
  };
  const target = {
    sender: 'funding',
    recipient: 'combined',
    walletId: 7,
    amountAtomic: '100000000001',
    restoreHeight: 0,
    config: { network: 'regtest', daemon: { uri: 'daemon' } },
  };
  const reviewed = {
    id: 'prepared',
    hash: 'hash',
    amountAtomic: target.amountAtomic,
    feeAtomic: '50',
  };
  const api = load(
    '../entrypoints/popup/LeakSwapDeposit.tsx',
    {
      react: {
        useState: (initial) => {
          const index = stateIndex++;
          if (!(index in states)) states[index] = initial;
          return [
            states[index],
            (value) => {
              states[index] = value;
            },
          ];
        },
        useRef: (initial) => {
          const index = refIndex++;
          return (refs[index] ??= { current: initial });
        },
        useEffect: (callback) => effects.push(callback),
      },
      'react/jsx-runtime': jsx,
      '../../lib/provider/connectionApproval': {
        assertConnectionAccounts: async () => {
          if (control.disconnected) throw new Error('Accounts changed');
        },
      },
      '../../lib/wallet/leakSwapDeposit': {
        resolveLeakSwapDeposit: async () => {
          calls.verified++;
          return control.changed ? { ...target, walletId: 8 } : target;
        },
        assertSameDepositTarget: (expected, current) => assert.deepEqual(current, expected),
      },
      '../../lib/network/hostPermissions': { ensureHostPermissions: async () => {} },
      '../../lib/wallet/formatAtomic': { formatAtomic: (value) => String(value) },
      './CopyValue': { default: () => null },
      '../../lib/network/messages': {
        prepareTransactionViaBackground: async (request) => {
          calls.prepare++;
          assert.equal(request.recipient, target.recipient);
          assert.equal(request.walletId, 7);
          assert.equal(request.sweep, false);
          assert.equal(request.deposit, target);
          if (control.existing)
            return {
              ok: false,
              code: 'deposit-exists',
              uncertain: true,
              error:
                'Deposit attempt unknown: saved-hash. Do not deposit again. Check outgoing activity.',
            };
          return {
            ok: true,
            review: {
              ...reviewed,
              amountAtomic: control.wrongAmount ? '1' : reviewed.amountAtomic,
            },
          };
        },
        submitTransactionViaBackground: async (id, password) => {
          calls.submit++;
          assert.equal(id, reviewed.id);
          assert.equal(password, 'fresh-pin');
          if (control.expired)
            return { ok: false, code: 'review-expired', error: 'Review expired' };
          return control.uncertain
            ? { ok: false, uncertain: true, error: 'Relay outcome unknown' }
            : { ok: true, review: reviewed };
        },
        discardTransactionsViaBackground: async () => {
          calls.discard++;
        },
      },
    },
    { window: { addEventListener() {}, removeEventListener() {} } },
  );
  const props = {
    params,
    target,
    origin: 'https://site',
    accounts: {},
    secret: 'unlock-pin',
    onComplete: async (result) => {
      calls.complete++;
      assert.equal(result.transactionHash, 'hash');
    },
    onCancel: async () => {
      calls.cancel++;
    },
  };
  const render = () => {
    stateIndex = 0;
    refIndex = 0;
    return api.default(props);
  };
  const find = (element, predicate) => {
    if (!element || typeof element !== 'object') return undefined;
    if (predicate(element)) return element;
    for (const child of [element.props?.children].flat(Infinity)) {
      const found = find(child, predicate);
      if (found) return found;
    }
  };
  render();
  const cleanups = effects
    .map((effect) => effect())
    .filter((cleanup) => typeof cleanup === 'function');
  const stop = () => cleanups.forEach((cleanup) => cleanup());
  const text = (element) =>
    typeof element === 'string'
      ? element
      : element?.props
        ? [element.props.children].flat(Infinity).map(text).join(' ')
        : '';
  return {
    calls,
    control,
    stop,
    text: () => text(render()),
    button: (label) =>
      find(render(), (element) => element.type === 'button' && element.props.children === label),
    enter: () =>
      find(render(), (element) => element.type === 'input').props.onChange({
        target: { value: 'fresh-pin' },
      }),
    send: () =>
      find(render(), (element) => element.type === 'form').props.onSubmit({ preventDefault() {} }),
  };
}

test('deposit requires explicit preparation, visible fee review and separate password-confirmed Send', async () => {
  const fixture = panel();
  assert.equal(fixture.calls.prepare, 0);
  assert.equal(fixture.calls.submit, 0);
  await fixture.button('Review deposit and fee').props.onClick();
  assert.equal(fixture.calls.prepare, 1);
  assert.equal(fixture.calls.submit, 0);
  assert.equal(fixture.calls.complete, 0);
  assert.match(
    fixture.text(),
    /Funding wallet.*funding.*Swap deposit address.*combined.*Amount.*100000000001.*Transaction fee.*50.*Total.*100000000051/,
  );
  await fixture.send();
  assert.equal(fixture.calls.submit, 0);
  fixture.enter();
  await fixture.send();
  assert.equal(fixture.calls.submit, 1);
  assert.equal(fixture.calls.complete, 1);
  assert.equal(fixture.calls.verified, 2);
  assert.equal(fixture.button('Review deposit and fee'), undefined);
});

test('cancel discards prepared payment without send or success; unmount also discards', async () => {
  const fixture = panel();
  await fixture.button('Review deposit and fee').props.onClick();
  await fixture.button('Cancel').props.onClick();
  fixture.stop();
  assert.equal(fixture.calls.submit, 0);
  assert.equal(fixture.calls.complete, 0);
  assert.equal(fixture.calls.cancel, 1);
  assert.equal(fixture.calls.discard, 2);
});

test('uncertain relay never resolves success and cannot retry within this approval', async () => {
  const fixture = panel();
  fixture.control.uncertain = true;
  await fixture.button('Review deposit and fee').props.onClick();
  fixture.enter();
  await fixture.send();
  assert.equal(fixture.calls.submit, 1);
  assert.equal(fixture.calls.complete, 0);
  assert.equal(fixture.button('Review deposit and fee'), undefined);
  assert.equal(fixture.button('Send deposit'), undefined);
});

test('expired or cancelled background review clears the form and allows fresh preparation', async () => {
  const fixture = panel();
  await fixture.button('Review deposit and fee').props.onClick();
  fixture.control.expired = true;
  fixture.enter();
  await fixture.send();
  assert.equal(fixture.button('Send deposit'), undefined);
  assert.ok(fixture.button('Review deposit and fee'));
  fixture.control.expired = false;
  await fixture.button('Review deposit and fee').props.onClick();
  fixture.enter();
  await fixture.send();
  assert.equal(fixture.calls.prepare, 2);
  assert.equal(fixture.calls.complete, 1);
});

test('reopened approval shows existing attempt hash and guidance without allowing a new deposit', async () => {
  const fixture = panel();
  fixture.control.existing = true;
  await fixture.button('Review deposit and fee').props.onClick();
  assert.match(fixture.text(), /saved-hash.*Do not deposit again.*outgoing activity/);
  assert.equal(fixture.button('Review deposit and fee'), undefined);
  assert.equal(fixture.button('Send deposit'), undefined);
  assert.equal(fixture.calls.submit, 0);
});

for (const field of ['changed', 'disconnected', 'wrongAmount'])
  test(`deposit blocks send when ${field}`, async () => {
    const fixture = panel();
    if (field === 'wrongAmount') fixture.control[field] = true;
    await fixture.button('Review deposit and fee').props.onClick();
    if (field !== 'wrongAmount') {
      fixture.control[field] = true;
      fixture.enter();
      await fixture.send();
    }
    assert.equal(fixture.calls.submit, 0);
    assert.equal(fixture.calls.complete, 0);
  });
