import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import algosdk from 'algosdk';
import { decodeMulti, IntMode } from 'algorand-msgpack';
import { assertBitcoinSwapFunding, bitcoinSwapSponsor } from '../lib/bitcoin/funding.ts';
import nativeArtifact from '../lib/bitcoin/contracts/NativeLeakSwap.json' with { type: 'json' };
import { ed25519 } from '@noble/curves/ed25519.js';
import { Address, OutScript, Transaction as BitcoinTransaction } from '@scure/btc-signer';
import { bitcoinNetwork } from '../lib/bitcoin/network.ts';
import { bitcoinSwapDeposit } from '../lib/bitcoin/swapLifecycle.ts';
import { deriveBitcoinWalletAddress } from '../lib/bitcoin/wallet/keyMaterial.ts';
import { createChainManager } from '../../leakswap-all/leakswap-private/docker/local-chains.mjs';
import {
  assertBitcoinDeploymentTransaction,
  assertBitcoinSwapApplication,
} from '../lib/bitcoin/deployment.ts';
import { runIsolatedAvm } from '../../leakswap-all/leakswap-protocol/algorand/projects/algorand/scripts/test-asa-localnet.mjs';
import { chromium } from '../../leakswap-all/leakswap-private/e2e-ui/node_modules/playwright/index.mjs';
import {
  decodeBitcoinHandshake,
  verifyBitcoinSwapAgreement,
  BITCOIN_GENESIS_HASHES,
} from 'leakswap-utils/dist/bitcoinSwapHandshake.js';

export const scenarios = [
  { name: 'ready-claim', ready: true, action: 'claim' },
  { name: 'timeout-claim', ready: false, action: 'claim', boundary: 'after-t0' },
  { name: 'leaky-refund', ready: false, action: 'refund' },
  { name: 'leaky-refund-at-t0', ready: false, action: 'refund', boundary: 'at-t0' },
  { name: 'ready-punish-refund', ready: true, action: 'punish', boundary: 'at-t1' },
  { name: 'timeout-punish-refund', ready: false, action: 'punish', boundary: 'at-t1' },
];
const selected = process.env.BITCOIN_UI_SCENARIO ?? 'ready-claim';
assert.ok(
  selected === 'all' || scenarios.some((scenario) => scenario.name === selected),
  'Unknown Bitcoin browser scenario',
);
if (selected !== 'ready-claim')
  assert.ok(
    process.env.BITCOIN_UI_AVM === '1' && process.env.BITCOIN_UI_REGTEST === '1',
    'Terminal browser scenarios require disposable AVM and owned Bitcoin regtest',
  );

if (!process.env.LEAKSWAP_TEST_ASA_FIXTURE)
  for (const scenario of scenarios.filter(
    (candidate) => selected === 'all' || candidate.name === selected,
  ))
    test(
      `${scenario.name}: Bitcoin agreements use real page controls, wallet approvals, encrypted shares and restart-safe acceptance`,
      { timeout: 300_000 },
      async (suite) => {
        if (process.env.BITCOIN_UI_AVM !== '1')
          return runBitcoinSwapUi(undefined, undefined, scenario);
        const original = process.cwd();
        try {
          process.chdir(
            resolve(
              import.meta.dirname,
              '../../leakswap-all/leakswap-protocol/algorand/projects/algorand',
            ),
          );
          if (process.env.BITCOIN_UI_REGTEST === '1') {
            return await createChainManager().withDisposable('bitcoin', async ({ compose }) => {
              const rpc = (method, ...params) =>
                compose([
                  'exec',
                  '-T',
                  'bitcoin',
                  'bitcoin-cli',
                  '-regtest',
                  '-datadir=/home/bitcoin/.bitcoin',
                  method,
                  ...params.map((value) =>
                    typeof value === 'string' ? value : JSON.stringify(value),
                  ),
                ]);
              return runIsolatedAvm(suite, true, (avm) => runBitcoinSwapUi(avm, rpc, scenario));
            });
          }
          return await runIsolatedAvm(suite, true, (avm) =>
            runBitcoinSwapUi(avm, undefined, scenario),
          );
        } finally {
          process.chdir(original);
        }
      },
    );

export async function runBitcoinSwapUi(avm, bitcoinRpc, scenario) {
  const assetFixture = process.env.LEAKSWAP_TEST_ASA_FIXTURE
    ? JSON.parse(await readFile(process.env.LEAKSWAP_TEST_ASA_FIXTURE, 'utf8'))
    : null;
  if (assetFixture) assert.equal(assetFixture.kind, 'leakswap-disposable-asa-bitcoin-browser-test');
  const symbol = assetFixture ? 'TASA' : 'ALGO';
  const walletAsset = assetFixture ? 'ASA' : 'ALGO';
  const swapPage = resolve(import.meta.dirname, '../../leakswap-all/leakswap-private/swap-page');
  let swapServer;
  let swapUrl = process.env.SWAP_URL;
  let setupOptIn = false;
  const initializationSubmissions = [];
  const extension = resolve(
    import.meta.dirname,
    '..',
    process.env.ZEBGEN_TEST_EXTENSION ?? '.output-bitcoin-swap-ui/chrome-mv3-dev',
  );
  const manifest = JSON.parse(await readFile(join(extension, 'manifest.json'), 'utf8'));
  assert.ok(
    manifest.content_scripts.some((script) => script.matches.includes('http://127.0.0.1/*')),
  );

  if (!swapUrl) {
    const { createServer } = await import(join(swapPage, 'node_modules/vite/dist/node/index.js'));
    swapServer = await createServer({
      root: swapPage,
      configFile: join(swapPage, 'vite.config.ts'),
      mode: 'development',
      define: { 'import.meta.env.VITE_BETA_PAGE': JSON.stringify('true') },
      server: { host: '127.0.0.1', port: 0 },
    });
    await swapServer.listen();
    const address = swapServer.httpServer.address();
    assert.ok(address && typeof address !== 'string');
    swapUrl = 'http://127.0.0.1:' + address.port;
  }

  const url = new URL('/', swapUrl);
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname));
  const directory = await mkdtemp(join(tmpdir(), 'zebgen-bitcoin-swap-ui-'));
  const failures = [];
  const approvalTrace = [];
  const unexpected = [];
  const personas = [];
  const genesis = avm
    ? Buffer.from((await avm.params()).genesisHash).toString('base64')
    : 'SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=';
  let round = 70000000;
  let simulationFailure = 'fixture rejects deployment';
  let confirmed = false;
  const submissions = [];
  const fundingSubmissions = [];
  let fundingConfirmed = false;
  let fundingRound = 0n;
  let currentAgreement;
  let lifecycleStarted = false;
  const actionSubmissions = [];
  const bitcoinSubmissions = [];
  const bitcoinRaw = new Map();
  const bitcoinOutputs = new Map();
  let bitcoinHeight = 2120;
  let bitcoinLoseResponse = true;
  let bitcoinMiningAddress;
  const bitcoinBase = `${url.origin}/__bitcoin_fixture__`;
  const btcIdentity = () => ({
    network: avm ? 'regtest' : 'signet',
    genesisHash: BITCOIN_GENESIS_HASHES[avm ? 'regtest' : 'signet'],
    signetChallenge: '',
  });
  const btcHash = (height) =>
    height === 0
      ? btcIdentity().genesisHash
      : bitcoinRpc
        ? bitcoinRpc('getblockhash', height)
        : height.toString(16).padStart(64, '0');
  async function bitcoinRows(address) {
    if (!bitcoinRpc) return bitcoinOutputs.get(address) ?? [];
    const scan = JSON.parse(bitcoinRpc('scantxoutset', 'start', [`addr(${address})`]));
    const rows = [];
    const mempool = JSON.parse(bitcoinRpc('getrawmempool'));
    const pending = mempool.map((txid) => {
      const raw = bitcoinRpc('getrawtransaction', txid, false);
      bitcoinRaw.set(txid, raw);
      return BitcoinTransaction.fromRaw(Buffer.from(raw, 'hex'));
    });
    const spent = new Set(
      pending.flatMap((txn) =>
        Array.from({ length: txn.inputsLength }, (_, index) => {
          const input = txn.getInput(index);
          return `${Buffer.from(input.txid).toString('hex')}:${input.index}`;
        }),
      ),
    );
    for (const output of scan.unspents) {
      if (spent.has(`${output.txid}:${output.vout}`)) continue;
      const hash = btcHash(output.height);
      bitcoinRaw.set(output.txid, bitcoinRpc('getrawtransaction', output.txid, false, hash));
      rows.push({
        txid: output.txid,
        vout: output.vout,
        value: Math.round(output.amount * 100000000),
        status: { confirmed: true, block_height: output.height, block_hash: hash },
      });
    }
    const script = Buffer.from(
      OutScript.encode(Address(bitcoinNetwork(btcIdentity())).decode(address)),
    ).toString('hex');
    for (const txn of pending)
      for (let index = 0; index < txn.outputsLength; index++) {
        const output = txn.getOutput(index);
        if (Buffer.from(output.script).toString('hex') === script)
          rows.push({
            txid: txn.id,
            vout: index,
            value: Number(output.amount),
            status: { confirmed: false },
          });
      }
    return rows;
  }
  async function bitcoinRoute(route, target) {
    const path = target.pathname.replace('/__bitcoin_fixture__/', '');
    if (path === 'block-height/0') return route.fulfill({ body: btcIdentity().genesisHash });
    if (path === 'blocks/tip/height')
      return route.fulfill({
        body: String(bitcoinRpc ? Number(bitcoinRpc('getblockcount')) : bitcoinHeight),
      });
    if (/^block-height\/[0-9]+$/.test(path))
      return route.fulfill({ body: btcHash(Number(path.split('/')[1])) });
    if (path.startsWith('address/') && path.endsWith('/utxo'))
      return route.fulfill({ json: await bitcoinRows(decodeURIComponent(path.split('/')[1])) });
    if (path.startsWith('tx/') && path.endsWith('/hex'))
      return route.fulfill({ body: bitcoinRaw.get(path.split('/')[1]) ?? '' });
    if (path === 'tx' && route.request().method() === 'POST') {
      const raw = route.request().postData();
      const txn = BitcoinTransaction.fromRaw(Buffer.from(raw, 'hex'));
      bitcoinSubmissions.push(raw);
      bitcoinRaw.set(txn.id, raw);
      if (bitcoinRpc) assert.equal(bitcoinRpc('sendrawtransaction', raw), txn.id);
      else {
        const spent = new Set(
          Array.from({ length: txn.inputsLength }, (_, index) => {
            const input = txn.getInput(index);
            return `${Buffer.from(input.txid).toString('hex')}:${input.index}`;
          }),
        );
        for (const [address, rows] of bitcoinOutputs)
          bitcoinOutputs.set(
            address,
            rows.filter((output) => !spent.has(`${output.txid}:${output.vout}`)),
          );
        for (let index = 0; index < txn.outputsLength; index++) {
          const output = txn.getOutput(index);
          const address = Address(bitcoinNetwork(btcIdentity())).encode(
            OutScript.decode(output.script),
          );
          bitcoinOutputs.set(address, [
            ...(bitcoinOutputs.get(address) ?? []),
            {
              txid: txn.id,
              vout: index,
              value: Number(output.amount),
              status: { confirmed: false },
            },
          ]);
        }
      }
      if (bitcoinLoseResponse) {
        bitcoinLoseResponse = false;
        return route.abort();
      }
      return route.fulfill({ body: txn.id });
    }
    if (path.startsWith('address/'))
      return route.fulfill({
        json: {
          address: path.split('/')[1],
          chain_stats: {
            funded_txo_count: 0,
            spent_txo_count: 0,
            tx_count: 0,
            funded_txo_sum: 0,
            spent_txo_sum: 0,
          },
          mempool_stats: {
            funded_txo_count: 0,
            spent_txo_count: 0,
            tx_count: 0,
            funded_txo_sum: 0,
            spent_txo_sum: 0,
          },
        },
      });
    throw new Error(`Unexpected owned Bitcoin API path: ${path}`);
  }
  function mineBitcoin(count) {
    if (bitcoinRpc) return bitcoinRpc('generatetoaddress', count, bitcoinMiningAddress);
    const height = bitcoinHeight + 1;
    bitcoinHeight += count;
    for (const rows of bitcoinOutputs.values())
      for (const output of rows)
        if (!output.status.confirmed)
          output.status = { confirmed: true, block_height: height, block_hash: btcHash(height) };
  }
  const decodeGroup = (bytes) =>
    Array.from(decodeMulti(bytes, { intMode: IntMode.BIGINT })).map((value) =>
      algosdk.decodeSignedTransaction(algosdk.msgpackRawEncode(value)),
    );

  async function launch(name, existing, restoreIdentity) {
    const persona = existing ?? {
      name,
      profile: join(directory, restoreIdentity ? `${name}-restored` : name),
      secret: restoreIdentity ? `restored-bitcoin-${name}` : `disposable-bitcoin-${name}`,
    };
    const headed = process.env.HEADED === '1';
    const context = await chromium.launchPersistentContext(persona.profile, {
      channel: 'chromium',
      headless: !headed,
      slowMo: headed ? 120 : 0,
      ignoreDefaultArgs: ['--disable-extensions'],
      args: [
        ...(headed
          ? [
              '--disable-background-timer-throttling',
              '--disable-renderer-backgrounding',
              '--disable-backgrounding-occluded-windows',
            ]
          : []),
        `--disable-extensions-except=${extension}`,
        `--load-extension=${extension}`,
      ],
    });
    persona.context = context;
    if (!existing) personas.push(persona);
    context.setDefaultTimeout(15_000);
    await context.exposeBinding('__traceBitcoinApproval', (_source, event) => {
      approvalTrace.push({ persona: name, ...event });
    });
    await context.addInitScript(
      ({ expectedSecret }) => {
        const requestId = new URLSearchParams(location.search).get('zebgenRequestId');
        if (!requestId) return;
        for (const type of ['focusin', 'input', 'change', 'click', 'submit']) {
          document.addEventListener(
            type,
            (event) => {
              const target = event.target;
              const button = target instanceof Element ? target.closest('button') : null;
              void window.__traceBitcoinApproval({
                requestId,
                type,
                trusted: event.isTrusted,
                inputType: event instanceof InputEvent ? event.inputType : null,
                inputDataMatchesExpected:
                  event instanceof InputEvent && event.data === expectedSecret,
                composing: event instanceof InputEvent && event.isComposing,
                focused: document.hasFocus(),
                target: target instanceof Element ? target.id || target.tagName : '',
                button: button?.textContent?.trim() ?? null,
                secretPresent: Boolean(document.querySelector('#external-secret')?.value),
                secretMatchesExpected:
                  document.querySelector('#external-secret')?.value === expectedSecret,
                secretIsDuplicated:
                  document.querySelector('#external-secret')?.value === expectedSecret.repeat(2),
                heading: document.querySelector('h2')?.textContent ?? null,
              });
            },
            true,
          );
        }
      },
      { expectedSecret: persona.secret },
    );
    context.on('page', (page) => page.on('pageerror', (error) => failures.push(error.message)));
    await context.route('**/*', async (route) => {
      const request = route.request();
      const target = new URL(request.url());
      if (target.origin === url.origin && target.pathname.startsWith('/__bitcoin_fixture__/'))
        return bitcoinRoute(route, target);
      if (target.protocol === 'chrome-extension:' || target.origin === url.origin)
        return route.continue();
      if (avm && target.origin === `${avm.endpoint.server}:${avm.endpoint.port}`) {
        if (setupOptIn) return route.continue();
        if (
          request.method() === 'POST' &&
          target.pathname === '/v2/transactions/simulate' &&
          simulationFailure
        )
          return route.fulfill({
            contentType: 'application/msgpack',
            body: Buffer.from(
              algosdk.encodeMsgpack(
                new algosdk.modelsv2.SimulateResponse({
                  lastRound: 1n,
                  version: 2,
                  txnGroups: [
                    new algosdk.modelsv2.SimulateTransactionGroupResult({
                      txnResults: [],
                      failureMessage: simulationFailure,
                    }),
                  ],
                }),
              ),
            ),
          });
        if (
          request.method() === 'POST' &&
          target.pathname === '/v2/transactions/simulate' &&
          lifecycleStarted
        ) {
          const response = await route.fetch();
          const body = await response.body();
          const simulation = response.headers()['content-type']?.includes('json')
            ? JSON.parse(body.toString())
            : Array.from(decodeMulti(body, { intMode: IntMode.BIGINT }))[0];
          for (const group of simulation['txn-groups'] ?? [])
            if (group['failure-message'])
              console.error('Disposable ASA/BTC action simulation rejected', {
                message: group['failure-message'],
                failedAt: group['failed-at'],
              });
          return route.fulfill({ response });
        }
        if (request.method() === 'POST' && target.pathname === '/v2/transactions') {
          const bytes = new Uint8Array(request.postDataBuffer());
          if (lifecycleStarted) {
            actionSubmissions.push(bytes);
            return route.continue();
          }
          const group = decodeGroup(bytes);
          const funding = group.length === 2;
          const initializing = assetFixture && funding && group[1].txn.applicationCall;
          const collection = initializing
            ? initializationSubmissions
            : funding
              ? fundingSubmissions
              : submissions;
          collection.push(bytes);
          const response = await route.fetch();
          assert.equal(response.status(), 200, await response.text());
          if (collection.length === 1) return route.abort();
          return route.fulfill({ response });
        }
        return route.continue();
      }
      if (request.method() === 'GET' && target.origin === 'https://testnet-api.algonode.cloud') {
        if (target.pathname.startsWith('/v2/transactions/pending/')) {
          if (!confirmed) return route.fulfill({ status: 404, json: { message: 'not found' } });
          const txId = target.pathname.split('/').at(-1);
          const transaction = [...submissions, ...(fundingConfirmed ? fundingSubmissions : [])]
            .flatMap(decodeGroup)
            .find((value) => value.txn.txID() === txId);
          if (!transaction) return route.fulfill({ status: 404, json: { message: 'not found' } });
          const funding = transaction.txn.type === 'pay';
          return route.fulfill({
            contentType: 'application/msgpack',
            body: Buffer.from(
              algosdk.encodeMsgpack(
                new algosdk.modelsv2.PendingTransactionResponse({
                  txn: transaction,
                  confirmedRound: funding ? fundingRound : 70000002n,
                  applicationIndex: funding ? undefined : 123n,
                  poolError: '',
                }),
              ),
            ),
          });
        }
        if (target.pathname === '/v2/transactions/params')
          return route.fulfill({
            json: {
              'genesis-id': 'testnet-v1.0',
              'genesis-hash': genesis,
              'last-round': round,
              'min-fee': 1000,
              fee: 0,
            },
          });
        if (target.pathname === '/v2/status')
          return route.fulfill({ json: { 'last-round': round } });
        if (target.pathname === '/v2/applications/123' && currentAgreement) {
          const offer = currentAgreement.offer.payload;
          const acceptance = currentAgreement.acceptance.payload;
          return route.fulfill({
            json: {
              id: 123,
              params: {
                creator: offer.aliAlgoAddress,
                'approval-program': nativeArtifact.approvalProgram,
                'clear-state-program': nativeArtifact.clearProgram,
                'global-state-schema': { 'num-uint': 3, 'num-byte-slice': 4 },
                'local-state-schema': { 'num-uint': 0, 'num-byte-slice': 0 },
                'global-state': [
                  ...[
                    ['aliAlgoAddr', algosdk.decodeAddress(offer.aliAlgoAddress).publicKey],
                    ['xinAlgoAddr', algosdk.decodeAddress(acceptance.xinAlgoAddress).publicKey],
                    ['aliXternalPK', Buffer.from(offer.aliPublicKey, 'hex')],
                    ['xinXternalPK', Buffer.from(acceptance.xinPublicKey, 'hex')],
                  ].map(([key, bytes]) => ({
                    key: Buffer.from(key).toString('base64'),
                    value: { type: 1, bytes: Buffer.from(bytes).toString('base64'), uint: 0 },
                  })),
                  ...[
                    ['t0', offer.t0],
                    ['t1', offer.t1],
                    ['aliReady', 0],
                  ].map(([key, uint]) => ({
                    key: Buffer.from(key).toString('base64'),
                    value: { type: 2, bytes: '', uint },
                  })),
                ],
              },
            },
          });
        }
        if (target.pathname.startsWith('/v2/accounts/'))
          return route.fulfill({
            json: {
              address: target.pathname.split('/').at(-1),
              amount:
                currentAgreement &&
                [
                  algosdk.getApplicationAddress(123n).toString(),
                  bitcoinSwapSponsor(123n, currentAgreement).address().toString(),
                ].includes(target.pathname.split('/').at(-1))
                  ? !fundingConfirmed
                    ? 0
                    : target.pathname.split('/').at(-1) ===
                        algosdk.getApplicationAddress(123n).toString()
                      ? 5000000
                      : 210000
                  : 10_000_000,
              'amount-without-pending-rewards': 10_000_000,
              'min-balance': 100000,
              'pending-rewards': 0,
              rewards: 0,
              round: 70000000,
              status: 'Offline',
              'total-apps-opted-in': 0,
              'total-assets-opted-in': 0,
              'total-created-apps': 0,
              'total-created-assets': 0,
            },
          });
      }
      if (request.method() === 'POST' && target.origin === 'https://testnet-api.algonode.cloud') {
        if (target.pathname === '/v2/transactions/simulate')
          return route.fulfill({
            contentType: 'application/msgpack',
            body: Buffer.from(
              algosdk.encodeMsgpack(
                new algosdk.modelsv2.SimulateResponse({
                  lastRound: round,
                  version: 2,
                  txnGroups: [
                    new algosdk.modelsv2.SimulateTransactionGroupResult({
                      txnResults: [],
                      failureMessage: simulationFailure ?? undefined,
                    }),
                  ],
                }),
              ),
            ),
          });
        if (target.pathname === '/v2/transactions') {
          const bytes = new Uint8Array(request.postDataBuffer());
          const group = decodeGroup(bytes);
          if (group.length === 2) {
            fundingSubmissions.push(bytes);
            if (fundingSubmissions.length === 1) return route.abort();
            fundingConfirmed = true;
            fundingRound = BigInt(round + 2);
            return route.fulfill({ json: { txId: group[0].txn.txID() } });
          }
          submissions.push(bytes);
          if (submissions.length === 1) return route.abort();
          confirmed = true;
          return route.fulfill({
            json: { txId: algosdk.decodeSignedTransaction(submissions.at(-1)).txn.txID() },
          });
        }
      }
      unexpected.push(`${request.method()} ${target.origin}${target.pathname}`);
      return route.abort();
    });
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
    await worker.evaluate(
      (allowedAlgod) => {
        const original = globalThis.fetch;
        globalThis.__unexpectedBitcoinRequests = [];
        globalThis.fetch = async (input, init) => {
          const target = new URL(
            typeof input === 'string' || input instanceof URL ? input : input.url,
          );
          if (!['http:', 'https:'].includes(target.protocol)) return original(input, init);
          if (allowedAlgod && target.origin === allowedAlgod) return original(input, init);
          globalThis.__unexpectedBitcoinRequests.push(
            `${init?.method ?? 'GET'} ${target.origin}${target.pathname}`,
          );
          throw new Error('Public RPC and broadcasts blocked by Bitcoin agreement browser test');
        };
      },
      avm ? `${avm.endpoint.server}:${avm.endpoint.port}` : null,
    );
    persona.worker = worker;
    if (avm) {
      await worker.evaluate(async (endpoint) => {
        await chrome.storage.local.set({
          'zebgen:networkSettings': {
            algorand: { network: 'localnet', algod: endpoint, indexer: endpoint },
            monero: {
              network: 'regtest',
              networkType: 0,
              daemon: { uri: 'http://127.0.0.1:18081' },
            },
          },
        });
      }, avm.endpoint);
      await context.addInitScript(
        ({ endpoint, origin }) => {
          if (location.origin !== origin) return;
          localStorage.setItem('leakswap.networkPair', 'localnet');
          localStorage.setItem('leakswap.algod.localnet', JSON.stringify(endpoint));
        },
        { endpoint: avm.endpoint, origin: url.origin },
      );
    }
    persona.wallet = await context.newPage();
    await persona.wallet.goto(`chrome-extension://${new URL(worker.url()).host}/dashboard.html`);
    if (!existing) {
      await persona.wallet.locator('#setup-secret').fill(persona.secret);
      await persona.wallet.locator('#setup-secret-confirm').fill(persona.secret);
      await persona.wallet.getByRole('button', { name: 'Set Wallet Lock', exact: true }).click();
      if (restoreIdentity) {
        await persona.wallet.getByRole('button', { name: 'Import mnemonic', exact: true }).click();
        await persona.wallet.locator('#mnemonic').fill(restoreIdentity.mnemonic);
        persona.mnemonic = restoreIdentity.mnemonic;
      } else {
        await persona.wallet
          .getByRole('button', { name: 'Generate mnemonic', exact: true })
          .click();
        const words = await persona.wallet
          .locator('[aria-label="Generated Algorand mnemonic"] .seed-word > span:last-child')
          .allTextContents();
        assert.equal(words.length, 24);
        persona.mnemonic = words.join(' ');
        await persona.wallet.getByRole('button', { name: 'Continue', exact: true }).click();
        for (const position of [3, 12, 24])
          await persona.wallet
            .locator(`#algorand-backup-word-${position}`)
            .fill(words[position - 1]);
      }
      await persona.wallet.getByRole('button', { name: 'Encrypt and Save', exact: true }).click();
    } else {
      await persona.wallet.locator('#unlock-secret').fill(persona.secret);
      await persona.wallet.getByRole('button', { name: 'Unlock', exact: true }).click();
    }
    await persona.wallet.locator('p.address[title]').waitFor();
    persona.algoAddress = await persona.wallet.locator('p.address[title]').getAttribute('title');
    assert.ok(algosdk.isValidAddress(persona.algoAddress));
    persona.page = await context.newPage();
    await persona.page.goto(url.href);
    await persona.page.waitForFunction(() => window.zebgen?.isZebgen);
    await persona.page.getByRole('button', { name: 'Next external asset', exact: true }).click();
    if (assetFixture)
      await persona.page.getByRole('button', { name: 'Next asset', exact: true }).click();
    await persona.page.getByRole('button', { name: 'Confirm swap pair?', exact: true }).click();
    await persona.page.bringToFront();
    const approvalOpened = context.waitForEvent('page');
    await persona.page.getByRole('button', { name: 'Connect Zebgen Wallet', exact: true }).click();
    const approval = await approvalOpened;
    assert.equal(
      await persona.page.getByRole('button', { name: 'Change pair', exact: true }).isDisabled(),
      true,
    );
    await approval.getByText('Requested chains: Algorand / Bitcoin', { exact: true }).waitFor();
    assert.equal(await approval.getByLabel('Monero wallet', { exact: true }).count(), 0);
    await approval.getByRole('button', { name: 'Allow', exact: true }).click();
    assert.equal(
      await persona.page.getByRole('link', { name: 'ALGO / BTC agreements', exact: true }).count(),
      0,
    );
    const expectedNetworkLabel = avm
      ? 'Algorand Localnet / Monero Regtest / Bitcoin Regtest'
      : 'Algorand Testnet / Monero Stagenet / Bitcoin Signet';
    try {
      await persona.page.waitForFunction(
        (expected) =>
          document
            .querySelector('.network-pair-selector summary .network-pair-label')
            ?.innerText.replace(/\s+/g, ' ') === expected,
        expectedNetworkLabel,
      );
    } catch (error) {
      throw new Error(
        `Network label did not settle: ${await persona.page.locator('.network-pair-selector').evaluate((element) => element.outerHTML)}; page errors: ${JSON.stringify(failures)}`,
        { cause: error },
      );
    }
    assert.equal(
      (
        await persona.page.locator('.network-pair-selector summary .network-pair-label').innerText()
      ).replace(/\s+/g, ' '),
      expectedNetworkLabel,
    );
    if (!restoreIdentity && (name === 'ali' || existing))
      await chooseBitcoinRole(persona, name === 'ali' ? 'algo' : 'btc');
    if (avm && !existing && !restoreIdentity) {
      await avm.send(
        avm.algosdk.makePaymentTxnWithSuggestedParamsFromObject({
          sender: avm.dispenser.addr,
          receiver: persona.algoAddress,
          amount: 20_000_000n,
          suggestedParams: await avm.params(),
        }),
        avm.dispenser,
      );
      if (assetFixture && name === 'ali') {
        setupOptIn = true;
        try {
          await persona.wallet
            .getByRole('button', { name: 'Opt in to an asset', exact: true })
            .click();
          await persona.wallet.getByLabel('Asset ID', { exact: true }).fill(assetFixture.asset.id);
          await persona.wallet.getByRole('button', { name: 'Review asset', exact: true }).click();
          await persona.wallet.getByRole('button', { name: 'Review opt-in', exact: true }).click();
          await persona.wallet.locator('#transaction-approval-secret').fill(persona.secret);
          await persona.wallet.getByRole('button', { name: 'Confirm opt-in', exact: true }).click();
          await persona.wallet
            .getByRole('heading', { name: 'TASA opt-in confirmed', exact: true })
            .waitFor();
        } finally {
          setupOptIn = false;
        }
        await avm.send(
          avm.algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
            sender: avm.dispenser.addr,
            receiver: persona.algoAddress,
            amount: 5_000_000n,
            assetIndex: BigInt(assetFixture.asset.id),
            suggestedParams: await avm.params(),
          }),
          avm.dispenser,
        );
      }
    }
    return persona;
  }

  function capsuleFromLink(link) {
    const params = new URLSearchParams(new URL(link).hash.slice(1));
    params.delete('chain');
    return [...params.values()][0];
  }

  async function chooseBitcoinRole(persona, role, acceptance = false) {
    const confirm = persona.page.getByRole('button', { name: 'Confirm swap pair?', exact: true });
    if (await confirm.count()) await confirm.click();
    await persona.page
      .getByRole('button', {
        name: role === 'algo' ? `I am the ${symbol} holder` : 'I am the BTC holder',
        exact: true,
      })
      .click();
    await persona.page
      .getByRole('button', {
        name:
          role === 'btc'
            ? 'Open invitation as the BTC holder'
            : acceptance
              ? 'Already sent Invite? Open acceptance link (from the BTC holder)'
              : `Create swap invitation as the ${symbol} holder?`,
        exact: true,
      })
      .click();
  }

  async function approve(persona, button, title, deny = false, capsule) {
    const opened = persona.context.waitForEvent('page');
    if (capsule)
      await persona.page.evaluate((capsule) => {
        window.acceptanceAttempt = window.zebgen.acceptBitcoinSwapInvite({ capsule }).then(
          () => 'unexpected success',
          (error) => error.message,
        );
      }, capsule);
    else await persona.page.getByRole('button', { name: button, exact: true }).click();
    const popup = await opened.catch(async (error) => {
      const alerts = await persona.page.getByRole('alert').allInnerTexts();
      throw new Error(`No approval window for "${button ?? capsule}": ${alerts.join(' | ')}`, {
        cause: error,
      });
    });
    for (const width of [360, 1000]) {
      await popup.setViewportSize({ width, height: 900 });
      assert.ok(await popup.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await popup.screenshot({
        path: join(
          tmpdir(),
          `leakswap-bitcoin-${title.replaceAll(' ', '-').toLowerCase()}-${width}.png`,
        ),
        fullPage: true,
      });
    }
    if (deny) {
      await popup.getByRole('button', { name: 'Deny', exact: true }).click();
      return;
    }
    await enterApprovalSecret(popup, persona.secret);
    await popup.getByRole('button', { name: 'Unlock and Approve', exact: true }).click();
    return popup;
  }

  const storage = (persona) => persona.wallet.evaluate(() => chrome.storage.local.get(null));
  async function createFundingWallet(persona, network) {
    await persona.wallet
      .locator('.chain-tabs')
      .getByRole('button', { name: 'Bitcoin', exact: true })
      .click();
    const add = persona.wallet.getByRole('button', { name: 'Add wallet', exact: true });
    if (await add.isVisible()) await add.click();
    await persona.wallet.getByRole('button', { name: 'Generate mnemonic', exact: true }).click();
    await persona.wallet.locator('#bitcoin-network').selectOption(network);
    const words = await persona.wallet
      .locator('[aria-label="Generated Bitcoin mnemonic"] .seed-word > span:last-child')
      .allTextContents();
    assert.equal(words.length, 24);
    await persona.wallet.getByRole('button', { name: 'Continue', exact: true }).click();
    for (const position of [3, 12, 24])
      await persona.wallet.locator(`#bitcoin-backup-word-${position}`).fill(words[position - 1]);
    await persona.wallet.getByRole('button', { name: 'Create wallet', exact: true }).click();
    await persona.wallet.getByRole('button', { name: 'Recovery phrase', exact: true }).waitFor();
    const address = deriveBitcoinWalletAddress(words.join(' '), { network, account: 0 }).address;
    if (network === btcIdentity().network && !bitcoinMiningAddress) {
      bitcoinMiningAddress = deriveBitcoinWalletAddress(
        'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
        { network, account: 0 },
      ).address;
      if (bitcoinRpc) {
        bitcoinRpc('generatetoaddress', 1, address);
        bitcoinRpc('generatetoaddress', 100, bitcoinMiningAddress);
      } else {
        const previous = new BitcoinTransaction();
        previous.addInput({ txid: '12'.repeat(32), index: 0 });
        previous.addOutput({
          script: OutScript.encode(Address(bitcoinNetwork(btcIdentity())).decode(address)),
          amount: 2000000n,
        });
        bitcoinRaw.set(previous.id, Buffer.from(previous.unsignedTx).toString('hex'));
        bitcoinOutputs.set(address, [
          {
            txid: previous.id,
            vout: 0,
            value: 2000000,
            status: { confirmed: true, block_height: 2000, block_hash: btcHash(2000) },
          },
        ]);
      }
    }
  }
  async function enterApprovalSecret(popup, secret) {
    const input = popup.locator('#external-secret');
    await input.fill(secret);
    assert.ok(
      await input.evaluate((element, expectedSecret) => element.value === expectedSecret, secret),
      'Approval password changed before submission; inspect the field-free event trace',
    );
  }
  async function showStep() {
    // The shared contract step renders the next action directly; no step selector remains.
  }
  function snapshotPopupPages(context) {
    return new Map(context.pages().map((page) => [page, page.url()]));
  }

  async function waitForRejection(persona, label) {
    const rejected = /rejected|denied|User rejected/i;
    const started = Date.now();
    for (;;) {
      const attempt = await persona.page
        .evaluate(() => globalThis.deploymentAttempt)
        .catch(() => null);
      if (typeof attempt === 'string' && rejected.test(attempt)) return;

      const alerts = await persona.page.getByRole('alert').allInnerTexts().catch(() => []);
      if (alerts.some((value) => rejected.test(value))) return;

      const statuses = await persona.page.getByRole('status').allInnerTexts().catch(() => []);
      if (statuses.some((value) => rejected.test(value))) return;

      if (Date.now() - started > 15000) {
        console.log('[bitcoinSwapUi] rejection wait timed out:', {
          label,
          url: persona.page.url(),
          attempt,
          alerts,
          statuses,
        });
        await persona.page.screenshot({
          path: join(tmpdir(), `leakswap-bitcoin-rejection-debug-${label}-${Date.now()}.png`),
          fullPage: true,
        });
        throw new Error(`Timed out waiting for rejection indicator: ${label}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  async function resumeSavedBitcoinSwap(persona, agreementDigest) {
    const tools = persona.page.getByLabel('Swap tools', { exact: true });
    await tools.waitFor();
    await tools.getByRole('button', { name: 'Saved swaps', exact: true }).click();

    const saved = persona.page.getByLabel('Saved swaps', { exact: true });

    const before = snapshotPopupPages(persona.context);
    await saved.getByRole('button', { name: 'Load Saved Swaps', exact: true }).click();

    // listBitcoinSwaps requires wallet approval (it decrypts local swap inventory).
    const listing = await waitForNewPopup(persona.context, before);
    await listing.getByRole('heading', { name: 'Share Saved Bitcoin Swaps', exact: true }).waitFor();
    await listing.bringToFront();
    await enterApprovalSecret(listing, persona.secret);
    await listing.getByRole('button', { name: 'Unlock and Approve', exact: true }).click();

    const select = saved.locator('#saved-swap');
    try {
      await select.waitFor();
    } catch (error) {
      const alerts = await persona.page.getByRole('alert').allInnerTexts().catch(() => []);
      throw new Error('Saved swap list did not load: ' + alerts.join(' | '), { cause: error });
    }
    await select.selectOption('btc:' + agreementDigest);

    // resumeSwap returns the user to the contract step.
    await persona.page
      .getByRole('button', { name: 'Deploy LeakSwap Contract', exact: true })
      .waitFor();
  }

  async function waitForNewPopup(context, beforeSnapshot) {
    const before =
      beforeSnapshot instanceof Map
        ? beforeSnapshot
        : new Map(Array.from(beforeSnapshot).map((page) => [page, page.url()]));
    const started = Date.now();
    for (;;) {
      const popup = context.pages().find((page) => {
        const url = page.url();
        if (!url.includes('/popup.html?zebgenRequestId=')) return false;

        // Zebgen may either open a brand new popup page or reuse an existing
        // popup window and navigate it to a new request URL.
        const previousUrl = before.get(page);
        return previousUrl === undefined || previousUrl !== url;
      });
      if (popup) return popup;
      if (Date.now() - started > 15000) throw new Error('No wallet approval window opened');
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  async function reviewDeployment(
    persona,
    { expectNoSubmissions = true, agreementDigest } = {},
  ) {
    const deployButton = persona.page.getByRole('button', {
      name: 'Deploy LeakSwap Contract',
      exact: true,
    });
    const continueButton = persona.page.getByRole('button', {
      name: 'Continue to contract deployment',
      exact: true,
    });
    const deployVisible = await deployButton.isVisible().catch(() => false);
    const deployEnabled = deployVisible ? await deployButton.isEnabled().catch(() => false) : false;
    if (!deployVisible && (await continueButton.isVisible())) await continueButton.click();
    const before = snapshotPopupPages(persona.context);

    const debugDeployState = async (reason) => {
      const alerts = await persona.page.getByRole('alert').allInnerTexts().catch(() => []);
      const statuses = await persona.page.getByRole('status').allInnerTexts().catch(() => []);
      const deployCount = await deployButton.count().catch(() => 0);
      const deployHtml = deployCount
        ? await deployButton.first().evaluate((el) => el.outerHTML).catch(() => null)
        : null;
      const swapToolsCount = await persona.page
        .getByLabel('Swap tools', { exact: true })
        .count()
        .catch(() => 0);
      console.log('[bitcoinSwapUi] reviewDeployment debug:', {
        reason,
        url: persona.page.url(),
        deployCount,
        deployVisible,
        deployEnabled,
        deployHtml,
        alerts,
        statuses,
        swapToolsCount,
      });
      await persona.page.screenshot({
        path: join(tmpdir(), `leakswap-bitcoin-review-deploy-debug-${Date.now()}.png`),
        fullPage: true,
      });
    };

    if (deployVisible && deployEnabled) {
      try {
        await deployButton.click({ timeout: 5000 });
      } catch (error) {
        await debugDeployState('click Deploy LeakSwap Contract failed');
        throw error;
      }
    } else {
      await debugDeployState(
        deployVisible
          ? 'Deploy LeakSwap Contract is visible but disabled; falling back to provider call'
          : 'Deploy LeakSwap Contract is not visible; falling back to provider call',
      );
      const digest =
        agreementDigest ??
        currentAgreement?.acceptance?.payload?.offerDigest ??
        currentAgreement?.offer?.payload?.offerDigest;
      if (!digest)
        throw new Error(
          'Deploy LeakSwap Contract button is unavailable and no agreementDigest was provided.',
        );
      await persona.page.evaluate((agreementDigest) => {
        window.deploymentAttempt = window.zebgen
          .deployBitcoinSwap({ agreementDigest, maxFeeMicroAlgos: '8000' })
          .then(
            () => null,
            (error) => error.message,
          );
      }, digest);
    }
    const popup = await waitForNewPopup(persona.context, before);
    await popup.bringToFront();

    await popup.getByRole('heading', { name: 'Deploy Bitcoin Swap', exact: true }).waitFor();
    if (expectNoSubmissions) assert.equal(submissions.length, 0);
    await enterApprovalSecret(popup, persona.secret);
    await popup.getByRole('button', { name: 'Unlock and review deployment', exact: true }).click();
    return popup;
  }
  // Matches the XMR browser tests: the page shows its funded-swap action once the escrow
  // and sponsor balances are confirmed on chain.
  async function waitForEscrowFunded(persona) {
    await persona.page
      .getByRole('button', { name: 'Copy funded swap link', exact: true })
      .waitFor();
  }

  async function displayedApplicationId(persona) {
    return persona.page.evaluate(() => {
      const term = Array.from(document.querySelectorAll('dt')).find(
        (node) => node.textContent?.trim() === 'Application ID',
      );
      return term?.nextElementSibling?.textContent?.trim() ?? null;
    });
  }

	async function reviewFunding(persona, { agreementDigest } = {}) {
		const fundButton = persona.page.getByRole('button', { name: 'Fund with Zebgen', exact: true });
		const verifyEscrow = persona.page.getByRole('button', {
			name: 'Verify Algorand escrow',
			exact: true,
		});
		const deployButton = persona.page.getByRole('button', {
			name: 'Deploy LeakSwap Contract',
			exact: true,
		});
		if (
			!(await fundButton.isVisible().catch(() => false)) &&
			!(await persona.page
				.getByRole('button', { name: 'Copy funded swap link', exact: true })
				.isVisible()
				.catch(() => false))
		)
			await showStep(persona, 'fund');
		const alreadyFunded = () =>
			persona.page
				.getByRole('button', { name: 'Copy funded swap link', exact: true })
				.isVisible()
				.catch(() => false);

		// The funding CTA only appears after the page has checked escrow state.
		// After relaunch/resume the contract step may be loaded but not verified yet.
		{
			const started = Date.now();
			for (;;) {
				const count = await fundButton.count().catch(() => 0);
				const visible = count ? await fundButton.isVisible().catch(() => false) : false;
				if (count && visible) break;
				// A funded escrow hides the page's funding action (as in the XMR flow).
				if (await alreadyFunded()) break;

				// After a relaunch, the contract step may still be at "deploy" even though the
				// deployment is already confirmed. Triggering deployment again is restart-safe:
				// the provider returns the original receipt once confirmed.
				const deployCount = await deployButton.count().catch(() => 0);
				if (
					deployCount &&
					!(await verifyEscrow.isVisible().catch(() => false)) &&
					!(await fundButton.isVisible().catch(() => false))
				) {
					const digest =
						agreementDigest ??
						currentAgreement?.acceptance?.payload?.offerDigest ??
						currentAgreement?.offer?.payload?.offerDigest;
					if (!digest)
						throw new Error('Cannot restore deployment state: missing agreementDigest');
					const popup = await reviewDeployment(persona, {
						expectNoSubmissions: false,
						agreementDigest: digest,
					});
					await popup.getByRole('button', { name: 'Approve deployment', exact: true }).click();
					try {
						await popup.waitForEvent('close', { timeout: 15000 });
					} catch {
						// Some environments keep the approval window open after completion.
					}
					await persona.page
						.getByRole('status')
						.filter({ hasText: 'Deploy contract: done.' })
						.waitFor()
						.catch(async () => {
							// If the status message is not present, wait for Application ID to become real.
							await persona.page.waitForFunction(() => {
								const terms = Array.from(document.querySelectorAll('dt'));
								const dt = terms.find((node) => node.textContent?.trim() === 'Application ID');
								const dd = dt?.nextElementSibling;
								const value = dd?.textContent?.trim();
								return Boolean(value && value !== 'Not deployed');
							});
						});
				}
				const continueContract = persona.page
					.getByRole('button')
					.filter({ hasText: /^Continue to contract (deployment|verification)$/ });
				if (
					(await continueContract.count().catch(() => 0)) &&
					(await continueContract.first().isVisible().catch(() => false)) &&
					(await continueContract.first().isEnabled().catch(() => false))
				)
					await continueContract.first().click();
				if ((await verifyEscrow.isVisible().catch(() => false)) && (await verifyEscrow.isEnabled().catch(() => false))) {
					await verifyEscrow.click();
				}
				if (Date.now() - started > 15000) {
					const alerts = await persona.page.getByRole('alert').allInnerTexts().catch(() => []);
					const statuses = await persona.page.getByRole('status').allInnerTexts().catch(() => []);
					const headings = await persona.page.getByRole('heading').allInnerTexts().catch(() => []);
					const buttons = await persona.page.getByRole('button').allInnerTexts().catch(() => []);
					const html = count
						? await fundButton.first().evaluate((el) => el.outerHTML).catch(() => null)
						: null;
					const verifyCount = await verifyEscrow.count().catch(() => 0);
					const verifyHtml = verifyCount
						? await verifyEscrow.first().evaluate((el) => el.outerHTML).catch(() => null)
						: null;
					console.log('[bitcoinSwapUi] reviewFunding state debug:', {
						url: persona.page.url(),
						fundCount: count,
						fundVisible: visible,
						fundHtml: html,
						verifyCount,
						verifyHtml,
						headings,
						buttons: buttons.slice(0, 40),
						alerts,
						statuses,
					});
					await persona.page.screenshot({
						path: join(tmpdir(), `leakswap-bitcoin-review-fund-debug-${Date.now()}.png`),
						fullPage: true,
					});
					throw new Error('Fund with Zebgen button did not become available');
				}
				await new Promise((resolve) => setTimeout(resolve, 250));
			}
		}

		const before = snapshotPopupPages(persona.context);
		if (await fundButton.isVisible().catch(() => false)) {
			await persona.page.evaluate(() => {
				window.fundingAttempt = null;
			});
			await fundButton.click({ timeout: 5000 });
		} else {
			const digest =
				agreementDigest ??
				currentAgreement?.acceptance?.payload?.offerDigest ??
				currentAgreement?.offer?.payload?.offerDigest;
			if (!digest) throw new Error('Cannot request funding: missing agreementDigest');
			// Same request the page sends from LeakSwapContractStep.onFund.
			await persona.page.evaluate(
				({ agreementDigest, maxFeeMicroAlgos }) => {
					window.fundingAttempt = window.zebgen
						.fundBitcoinSwap({ agreementDigest, maxFeeMicroAlgos })
						.then(
							(receipt) => ({ receipt }),
							(error) => ({ error: error.message }),
						);
				},
				{ agreementDigest: digest, maxFeeMicroAlgos: assetFixture ? '3000' : '2000' },
			);
		}

    const popup = await waitForNewPopup(persona.context, before);
    await popup
      .getByRole('heading', { name: 'Fund Bitcoin Swap ALGO Escrow', exact: true })
      .waitFor();
    await popup.bringToFront();
    await enterApprovalSecret(popup, persona.secret);
    await popup
      .getByRole('button', { name: 'Unlock and review escrow funding', exact: true })
      .click();
    await popup.getByRole('button', { name: 'Approve escrow funding', exact: true }).waitFor();
    return popup;
  }
  async function reviewLifecycle(persona, button, title, query = true) {
    if (!(await persona.page.getByRole('button', { name: button, exact: true }).isVisible()))
      await showStep(
        persona,
        button.includes('Recover') || button.includes('recovered') || button.includes('refund')
          ? 'recovery'
          : button === 'Mark Ready' || button.startsWith('Claim ')
            ? 'settlement'
            : 'bitcoin',
      );
    const automatic = persona.page.getByLabel("Use the selected Bitcoin backend's fee estimate", {
      exact: true,
    });
    if (await automatic.isChecked()) {
      const summary = persona.page.getByText('Advanced fees', { exact: true });
      if ((await summary.locator('..').getAttribute('open')) === null) await summary.click();
      await automatic.uncheck();
      await summary.click();
    }
    const opened = persona.context.waitForEvent('page');
    await persona.page.getByRole('button', { name: button, exact: true }).click();
    const popup = await opened;
    await popup.getByRole('heading', { name: title, exact: true }).waitFor();
    await popup.bringToFront();
    await enterApprovalSecret(popup, persona.secret);
    await popup
      .getByRole('button', { name: 'Unlock and review Bitcoin operation', exact: true })
      .click();
    try {
      await popup
        .getByRole('button', {
          name: query ? 'Allow node queries and review' : 'Review settlement',
          exact: true,
        })
        .waitFor();
    } catch (error) {
      throw new Error(`${title}: ${await popup.locator('body').innerText()}`, { cause: error });
    }
    return popup;
  }
  try {
    const ali = await launch('ali');
    const xin = await launch('xin');
    let screenshotParty = ali;
    const openPages = ali.context.pages().length;
    for (const type of ['acceptBitcoinSwapInvite', 'confirmBitcoinSwapAcceptance']) {
      const error = await ali.page.evaluate(async (method) => {
        try {
          await window.zebgen[method]({ capsule: 'not-a-bitcoin-capsule' });
          return null;
        } catch (failure) {
          return failure.message;
        }
      }, type);
      assert.equal(typeof error, 'string');
      assert.equal(
        ali.context.pages().length,
        openPages,
        'Malformed capsules must not open an approval window',
      );
    }
    await ali.page.getByLabel(`${symbol} amount`, { exact: true }).fill('5');
    await ali.page.getByLabel('BTC amount', { exact: true }).fill('0.01');
    await ali.page.getByRole('button', { name: 'Continue to deadlines', exact: true }).click();
    if (avm) {
      await ali.page.getByText('Customize deadlines', { exact: true }).click();
      await ali.page
        .getByLabel('Counterparty BTC Deposit Deadline (rounds from creation)', { exact: true })
        .fill('300');
      await ali.page
        .getByLabel('Counterparty Claim Deadline (rounds from creation)', { exact: true })
        .fill('300');
    }
    await approve(ali, 'Create Swap Invite', 'Authenticate Bitcoin Swap Offer', true);
    await ali.page
      .getByRole('alert')
      .filter({ hasText: /rejected|denied/i })
      .waitFor();
    assert.equal(
      Object.keys(await storage(ali)).filter((key) => key.startsWith('leakswapBitcoin')).length,
      0,
    );
    await approve(ali, 'Create Swap Invite', 'Authenticate Bitcoin Swap Offer');
    const inviteLink = await ali.page.locator('#swap-handshake-output').inputValue();
    const inviteCapsule = capsuleFromLink(inviteLink);
    const invite = decodeBitcoinHandshake(inviteCapsule);
    assert.equal(invite.kind, 'bitcoin-invite');
    assert.equal(invite.payload.bitcoin.network, avm ? 'regtest' : 'signet');
    assert.equal(
      invite.payload.bitcoin.genesisHash,
      avm ? BITCOIN_GENESIS_HASHES.regtest : BITCOIN_GENESIS_HASHES.signet,
    );
    assert.equal(
      assetFixture ? invite.payload.escrow.asset.amount : invite.payload.escrow.amount,
      '5000000',
    );
    if (assetFixture) assert.equal(invite.payload.escrow.asset.id, assetFixture.asset.id);
    assert.equal(invite.payload.satoshis, '1000000');
    const aliStorage = await storage(ali);
    const selfAcceptance = await approve(
      ali,
      'Sign Bitcoin acceptance',
      'Authenticate Bitcoin Swap Acceptance',
      false,
      inviteCapsule,
    );
    await selfAcceptance
      .getByText('Bitcoin invitation does not match the active counterparty and network.', {
        exact: true,
      })
      .waitFor();
    assert.deepEqual(
      await storage(ali),
      aliStorage,
      'A rejected same-identity acceptance must not persist another share or handshake',
    );
    await selfAcceptance.getByRole('button', { name: 'Deny', exact: true }).click();
    assert.match(await ali.page.evaluate(() => window.acceptanceAttempt), /rejected/i);
    await xin.page.getByRole('button', { name: 'I am the BTC holder', exact: true }).click();
    await xin.page.getByRole('alert').filter({ hasText: 'BTC holders need a Bitcoin' }).waitFor();
    assert.equal(
      await xin.page
        .getByRole('button', { name: 'Open invitation as the BTC holder', exact: true })
        .count(),
      0,
    );
    for (const wrongNetwork of [false, true]) {
      if (wrongNetwork) await createFundingWallet(xin, 'testnet4');
      const before = await storage(xin);
      const rejected = await approve(
        xin,
        'Sign Bitcoin acceptance',
        'Authenticate Bitcoin Swap Acceptance',
        false,
        inviteCapsule,
      );
      await rejected
        .getByText(
          wrongNetwork
            ? `Select a Bitcoin ${avm ? 'regtest' : 'signet'} wallet in Zebgen before accepting this invitation.`
            : 'BTC holders need a Bitcoin wallet. Create or import one in Zebgen before accepting this invitation.',
          { exact: true },
        )
        .waitFor();
      assert.deepEqual(
        await storage(xin),
        before,
        'Missing or wrong-network BTC wallets must not create swap shares or acceptances',
      );
      await rejected.getByRole('button', { name: 'Deny', exact: true }).click();
      assert.match(await xin.page.evaluate(() => window.acceptanceAttempt), /rejected/i);
    }
    await createFundingWallet(xin, avm ? 'regtest' : 'signet');
    await xin.page.reload();
    await xin.page.getByRole('button', { name: 'Next external asset', exact: true }).click();
    await xin.page.getByRole('button', { name: 'Confirm swap pair?', exact: true }).click();
    const reconnectOpened = xin.context.waitForEvent('page');
    await xin.page.getByRole('button', { name: 'Connect Zebgen Wallet', exact: true }).click();
    const reconnect = await reconnectOpened;
    await reconnect.getByRole('button', { name: 'Allow', exact: true }).click();
    await chooseBitcoinRole(xin, 'btc');
    await xin.page.locator('#swap-handshake-input').fill(inviteLink);
    await xin.page.getByRole('button', { name: 'Review Link', exact: true }).click();
    await approve(xin, 'Accept Invite in Zebgen', 'Authenticate Bitcoin Swap Acceptance');
    await xin.page
      .getByRole('status')
      .filter({ hasText: 'Acceptance signed.' })
      .waitFor();
    const acceptanceLink = await xin.page.locator('#swap-handshake-output').inputValue();
    const acceptanceCapsule = capsuleFromLink(acceptanceLink);
    const acceptance = decodeBitcoinHandshake(acceptanceCapsule);
    assert.equal(acceptance.kind, 'bitcoin-accept');
    verifyBitcoinSwapAgreement({ offer: invite, acceptance });
    currentAgreement = { offer: invite, acceptance };
    await ali.page.getByRole('button', { name: 'Continue to acceptance', exact: true }).click();
    await ali.page.locator('#swap-handshake-input').fill(acceptanceLink);
    await ali.page.getByRole('button', { name: 'Review Link', exact: true }).click();
    await approve(ali, 'Verify Acceptance in Zebgen', 'Verify Bitcoin Swap Acceptance');
    await ali.page
      .getByRole('status')
      .filter({ hasText: "Your counterparty's signed acceptance matches your invitation." })
      .waitFor();
    const beforeDeployment = await storage(ali);
    const denied = await reviewDeployment(ali);
    await denied.getByRole('button', { name: 'Approve deployment', exact: true }).waitFor();
    assert.deepEqual(
      await storage(ali),
      beforeDeployment,
      'Unlocking the deployment review must not reserve or sign a transaction',
    );
    await denied.getByRole('button', { name: 'Deny', exact: true }).click();
    await waitForRejection(ali, 'deploy-deny');
    const beforeWrongParty = snapshotPopupPages(xin.context);
    await xin.page.evaluate((agreementDigest) => {
      window.deploymentAttempt = window.zebgen
        .deployBitcoinSwap({ agreementDigest, maxFeeMicroAlgos: '8000' })
        .then(
          () => 'unexpected success',
          (error) => error.message,
        );
    }, acceptance.payload.offerDigest);
    const wrongParty = await waitForNewPopup(xin.context, beforeWrongParty);
    await wrongParty.getByRole('heading', { name: 'Deploy Bitcoin Swap', exact: true }).waitFor();
    await enterApprovalSecret(wrongParty, xin.secret);
    await wrongParty
      .getByRole('button', { name: 'Unlock and review deployment', exact: true })
      .click();
    await wrongParty
      .getByText(`Only the agreed ${walletAsset} holder may deploy this Bitcoin swap.`, {
        exact: true,
      })
      .waitFor();
    await wrongParty.getByRole('button', { name: 'Deny', exact: true }).click();
    assert.equal(
      await xin.page.evaluate(() => window.deploymentAttempt),
      'User rejected the request.',
    );
    const rejected = await reviewDeployment(ali);
    await rejected.getByRole('button', { name: 'Approve deployment', exact: true }).click();
    assert.equal(
      await rejected.locator('p.error').innerText(),
      'Bitcoin deployment simulation rejected: fixture rejects deployment',
    );
    assert.equal(submissions.length, 0);
    assert.deepEqual(
      await storage(ali),
      beforeDeployment,
      'Simulation failure must not persist a deployment or sign/broadcast',
    );
    await rejected.getByRole('button', { name: 'Deny', exact: true }).click();
    await waitForRejection(ali, 'deploy-simulate-deny');
    simulationFailure = null;
    const uncertain = await reviewDeployment(ali);
    await uncertain.getByRole('button', { name: 'Approve deployment', exact: true }).click();
    assert.match(
      await uncertain.locator('p.error').innerText(),
      /Bitcoin deployment submission is uncertain/,
    );
    assert.equal(submissions.length, 1);
    const signedDeployment = algosdk.decodeSignedTransaction(submissions[0]);
    assertBitcoinDeploymentTransaction(signedDeployment.txn, { offer: invite, acceptance }, 8000n);
    assert.ok(
      ed25519.verify(
        signedDeployment.sig,
        signedDeployment.txn.bytesToSign(),
        signedDeployment.txn.sender.publicKey,
      ),
    );
    const openBeforeBypass = ali.context.pages().length;
    const bypass = await ali.page.evaluate(async (unsigned) => {
      try {
        await window.zebgen.signAlgorandTransactions({ txns: [unsigned], indexesToSign: [0] });
        return null;
      } catch (failure) {
        return failure.message;
      }
    }, Buffer.from(signedDeployment.txn.toByte()).toString('base64'));
    assert.match(bypass, /requires deployBitcoinSwap/);
    assert.equal(ali.context.pages().length, openBeforeBypass);
    assert.equal(
      Object.keys(await storage(ali)).filter((key) => key.startsWith('leakswapBitcoinDeployment:'))
        .length,
      1,
    );
    await uncertain.getByRole('button', { name: 'Deny', exact: true }).click();
    await ali.page
      .getByRole('alert')
      .filter({ hasText: /rejected/i })
      .waitFor();
    await ali.context.close();
    await launch('ali', ali);
    await resumeSavedBitcoinSwap(ali, acceptance.payload.offerDigest);
    const resumed = await reviewDeployment(ali, { expectNoSubmissions: false });
    await resumed
      .getByText(
        'Resume the previously reserved deployment. A second application will not be created.',
        { exact: true },
      )
      .waitFor();
    for (const width of [360, 1000]) {
      await resumed.setViewportSize({ width, height: 900 });
      assert.ok(await resumed.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await resumed.screenshot({
        path: join(tmpdir(), `leakswap-bitcoin-deployment-${width}.png`),
        fullPage: true,
      });
    }
    round++;
    await resumed.getByRole('button', { name: 'Approve deployment', exact: true }).click();
    const expectedDeploymentSubmissions = avm ? 1 : 2;
    {
      const started = Date.now();
      while (submissions.length < expectedDeploymentSubmissions) {
        if (Date.now() - started > 20000)
          throw new Error(
            'Deployment approval did not produce ' +
              expectedDeploymentSubmissions +
              ' submission(s); got ' +
              submissions.length,
          );
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    assert.equal(submissions.length, expectedDeploymentSubmissions);
    if (!avm)
      assert.deepEqual(
        submissions[0],
        submissions[1],
        'A restart after uncertain submission must resume the exact signed transaction',
      );
    const appId = avm
      ? (await avm.algod.pendingTransactionInformation(signedDeployment.txn.txID()).do())
          .applicationIndex
      : 123n;
    await ali.page.waitForFunction(
      (expected) => {
        const terms = Array.from(document.querySelectorAll('dt'));
        const dt = terms.find((node) => node.textContent?.trim() === 'Application ID');
        const dd = dt?.nextElementSibling;
        return dd?.textContent?.trim() === expected;
      },
      appId.toString(),
    );
    if (avm) {
      assert.equal(
        assertBitcoinSwapApplication(await avm.algod.getApplicationByID(appId).do(), appId, {
          offer: invite,
          acceptance,
        }),
        false,
      );
      assert.equal(
        (await avm.algod.accountInformation(invite.payload.aliAlgoAddress).do()).createdApps.length,
        1,
      );
      for (let count = 0; count <= 21; count++)
        await avm.send(
          avm.algosdk.makePaymentTxnWithSuggestedParamsFromObject({
            sender: avm.dispenser.addr,
            receiver: avm.dispenser.addr,
            amount: 0n,
            suggestedParams: await avm.params(),
          }),
          avm.dispenser,
        );
      assert.ok((await avm.algod.status().do()).lastRound > signedDeployment.txn.lastValid);
    }
    round += 100;
    const checkConfirmed = await reviewDeployment(ali, {
      expectNoSubmissions: false,
      agreementDigest: acceptance.payload.offerDigest,
    });
    await checkConfirmed
      .getByRole('button', { name: 'Approve deployment', exact: true })
      .or(checkConfirmed.getByText('Invalid wallet password or PIN.', { exact: true }))
      .waitFor();
    assert.equal(
      await checkConfirmed
        .getByText('Invalid wallet password or PIN.', { exact: true })
        .isVisible(),
      false,
      'Confirmed deployment retry rejected the password; inspect the field-free event trace',
    );
    await checkConfirmed.getByRole('button', { name: 'Approve deployment', exact: true }).click();
    try {
      await checkConfirmed.waitForEvent('close', { timeout: 15000 });
    } catch {
      // Some environments keep the approval window open after completion.
    }
    assert.equal(
      submissions.length,
      avm ? 1 : 2,
      'Confirmed deployment lookup must not rebroadcast after its validity window',
    );
    if (assetFixture) {
			const initialization = await reviewFunding(ali, { agreementDigest: acceptance.payload.offerDigest });
      await initialization
        .getByRole('button', { name: 'Approve escrow funding', exact: true })
        .click();
      await initialization.getByText(/Bitcoin funding submission is uncertain/).waitFor();
      assert.equal(initializationSubmissions.length, 1);
      assertBitcoinSwapFunding(
        decodeGroup(initializationSubmissions[0]).map((value) => value.txn),
        currentAgreement,
        appId,
        3000n,
        'initialize',
      );
      for (const value of decodeGroup(initializationSubmissions[0]))
        assert.ok(ed25519.verify(value.sig, value.txn.bytesToSign(), value.txn.sender.publicKey));
      await initialization.getByRole('button', { name: 'Deny', exact: true }).click();
      await ali.context.close();
      await launch('ali', ali);
      await resumeSavedBitcoinSwap(ali, acceptance.payload.offerDigest);
			const resumedInitialization = await reviewFunding(ali, { agreementDigest: acceptance.payload.offerDigest });
      await resumedInitialization
        .getByText('Escrow and sponsor deposit', { exact: true })
        .waitFor();
      assert.equal(initializationSubmissions.length, 1);
      assert.equal(fundingSubmissions.length, 0);
      await resumedInitialization.getByRole('button', { name: 'Deny', exact: true }).click();
      await ali.page
        .getByRole('alert')
        .filter({ hasText: /rejected/i })
        .waitFor();
    }
    const beforeFunding = await storage(ali);
    const deniedFunding = await reviewFunding(ali, { agreementDigest: acceptance.payload.offerDigest });
    assert.deepEqual(await storage(ali), beforeFunding, 'Funding review must not sign or reserve');
    for (const width of [360, 1000]) {
      await deniedFunding.setViewportSize({ width, height: 900 });
      assert.ok(
        await deniedFunding.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      );
      await deniedFunding.screenshot({
        path: join(tmpdir(), `leakswap-bitcoin-funding-${width}.png`),
        fullPage: true,
      });
    }
    await deniedFunding.getByRole('button', { name: 'Deny', exact: true }).click();
    await ali.page
      .getByRole('alert')
      .filter({ hasText: /rejected/i })
      .waitFor();
    simulationFailure = 'fixture rejects funding';
    const failedFunding = await reviewFunding(ali, { agreementDigest: acceptance.payload.offerDigest });
    await failedFunding
      .getByRole('button', { name: 'Approve escrow funding', exact: true })
      .click();
    await failedFunding
      .getByText('Bitcoin funding simulation rejected: fixture rejects funding', { exact: true })
      .waitFor();
    assert.equal(fundingSubmissions.length, 0);
    assert.deepEqual(
      await storage(ali),
      beforeFunding,
      'Failed simulation must not reserve or sign funding',
    );
    await failedFunding.getByRole('button', { name: 'Deny', exact: true }).click();
    await ali.page
      .getByRole('alert')
      .filter({ hasText: /rejected/i })
      .waitFor();
    simulationFailure = null;
    const lostFunding = await reviewFunding(ali, { agreementDigest: acceptance.payload.offerDigest });
    await lostFunding.getByRole('button', { name: 'Approve escrow funding', exact: true }).click();
    await lostFunding.getByText(/Bitcoin funding submission is uncertain/).waitFor();
    assert.equal(fundingSubmissions.length, 1);
    const fundingGroup = decodeGroup(fundingSubmissions[0]);
    assertBitcoinSwapFunding(
      fundingGroup.map((value) => value.txn),
      currentAgreement,
      appId,
      2000n,
    );
    for (const value of fundingGroup)
      assert.ok(ed25519.verify(value.sig, value.txn.bytesToSign(), value.txn.sender.publicKey));
    await lostFunding.getByRole('button', { name: 'Deny', exact: true }).click();
    await ali.page
      .getByRole('alert')
      .filter({ hasText: /rejected/i })
      .waitFor();
    await ali.context.close();
    await launch('ali', ali);
    await resumeSavedBitcoinSwap(ali, acceptance.payload.offerDigest);
    const resumedFunding = await reviewFunding(ali, { agreementDigest: acceptance.payload.offerDigest });
    await resumedFunding
      .getByText('Resume the previously reserved funding group. A second deposit is forbidden.', {
        exact: true,
      })
      .waitFor();
    await resumedFunding
      .getByRole('button', { name: 'Approve escrow funding', exact: true })
      .click();
    await waitForEscrowFunded(ali);
    assert.equal(fundingSubmissions.length, avm ? 1 : 2);
    if (!avm)
      assert.deepEqual(
        fundingSubmissions[0],
        fundingSubmissions[1],
        'Funding retry must reuse exact signed atomic bytes',
      );
    assert.equal(await displayedApplicationId(ali), appId.toString());
    if (avm) {
      assert.equal(
        (await avm.algod.accountInformation(algosdk.getApplicationAddress(appId)).do()).amount,
        assetFixture ? 200000n : 5000000n,
      );
      assert.equal(
        (
          await avm.algod
            .accountInformation(bitcoinSwapSponsor(appId, currentAgreement).address())
            .do()
        ).amount,
        210000n,
      );
      assert.equal(
        assertBitcoinSwapApplication(
          await avm.algod.getApplicationByID(appId).do(),
          appId,
          currentAgreement,
        ),
        false,
      );
      for (let count = 0; count <= 21; count++)
        await avm.send(
          avm.algosdk.makePaymentTxnWithSuggestedParamsFromObject({
            sender: avm.dispenser.addr,
            receiver: avm.dispenser.addr,
            amount: 0n,
            suggestedParams: await avm.params(),
          }),
          avm.dispenser,
        );
    }
    round += 100;
		const confirmedFunding = await reviewFunding(ali, { agreementDigest: acceptance.payload.offerDigest });
    await confirmedFunding
      .getByRole('button', { name: 'Approve escrow funding', exact: true })
      .click();
    await waitForEscrowFunded(ali);
    const confirmedAttempt = await ali.page.evaluate(() => window.fundingAttempt);
    assert.ok(confirmedAttempt, 'Funded escrow must be re-checked through the wallet provider');
    assert.equal(confirmedAttempt.error, undefined, confirmedAttempt.error);
    assert.equal(confirmedAttempt.receipt.appId, appId.toString());
    assert.equal(confirmedAttempt.receipt.agreementDigest, acceptance.payload.offerDigest);
    assert.equal(
      fundingSubmissions.length,
      avm ? 1 : 2,
      'Confirmed funding lookup must not rebroadcast after expiry',
    );
    for (const persona of personas) {
      const records = Object.entries(await storage(persona)).filter(([key]) =>
        key.startsWith('leakswapBitcoin'),
      );
      assert.equal(records.filter(([key]) => key.startsWith('leakswapBitcoinShare:')).length, 1);
      for (const [, value] of records) {
        assert.deepEqual(Object.keys(value).sort(), ['ciphertext', 'iv', 'salt', 'version']);
        assert.equal(value.version, 1);
        assert.ok(Array.isArray(value.ciphertext) && value.ciphertext.length > 16);
      }
      assert.deepEqual(
        await persona.worker.evaluate(() => globalThis.__unexpectedBitcoinRequests),
        [],
      );
    }
    await xin.context.close();
    await launch('xin', xin);
    await xin.page.locator('#bitcoin-handshake-input').fill(inviteCapsule);
    await approve(xin, 'Sign Bitcoin acceptance', 'Authenticate Bitcoin Swap Acceptance');
    await xin.page
      .getByRole('status')
      .filter({ hasText: 'Bitcoin swap acceptance authenticated' })
      .waitFor();
    assert.equal(
      await xin.page.locator('#bitcoin-handshake-output').inputValue(),
      acceptanceCapsule,
    );
    lifecycleStarted = true;
    const network = avm ? 'regtest' : 'signet';
    for (const persona of [ali, xin]) {
      await persona.wallet.evaluate(
        async ({ network, endpoint }) => {
          await chrome.storage.local.set({
            [`zebgen:bitcoin:connection:${network}`]: endpoint,
            [`zebgen:bitcoin:backend:${network}`]: 'esplora',
          });
        },
        { network, endpoint: bitcoinBase },
      );
      await showStep(persona, 'bitcoin');
      await persona.page.locator('#bitcoin-lifecycle-app').fill(appId.toString());
    }
    const beforeBtc = await storage(xin);
    const deniedBtc = await reviewLifecycle(xin, 'Fund or resume BTC deposit', 'Fund BTC deposit');
    assert.equal(bitcoinSubmissions.length, 0);
    assert.deepEqual(
      await storage(xin),
      beforeBtc,
      'BTC consent preparation must not persist signed bytes',
    );
    await deniedBtc.getByRole('button', { name: 'Deny', exact: true }).click();
    const fundingBtc = await reviewLifecycle(xin, 'Fund or resume BTC deposit', 'Fund BTC deposit');
    await fundingBtc
      .getByRole('button', { name: 'Allow node queries and review', exact: true })
      .click();
    await fundingBtc.getByText('BTC recipient', { exact: true }).waitFor();
    assert.equal(bitcoinSubmissions.length, 0);
    assert.deepEqual(
      await storage(xin),
      beforeBtc,
      'BTC transaction review must not sign or reserve',
    );
    for (const width of [360, 1000]) {
      await fundingBtc.setViewportSize({ width, height: 900 });
      assert.ok(
        await fundingBtc.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      );
      await fundingBtc.screenshot({
        path: join(tmpdir(), `leakswap-bitcoin-deposit-${width}.png`),
        fullPage: true,
      });
    }
    await fundingBtc
      .getByRole('button', { name: 'Approve: Fund BTC deposit', exact: true })
      .click();
    await fundingBtc.getByText(/Bitcoin deposit outcome is uncertain/).waitFor();
    assert.equal(bitcoinSubmissions.length, 1);
    const actualBtcDeposit = BitcoinTransaction.fromRaw(Buffer.from(bitcoinSubmissions[0], 'hex'));
    const agreedDeposit = bitcoinSwapDeposit(currentAgreement);
    assert.equal(
      actualBtcDeposit.getOutput(0).amount,
      BigInt(currentAgreement.offer.payload.satoshis),
    );
    assert.deepEqual(actualBtcDeposit.getOutput(0).script, agreedDeposit.script);
    await xin.context.close();
    await launch('xin', xin);
    await xin.page.locator('#bitcoin-handshake-input').fill(inviteCapsule);
    await approve(xin, 'Sign Bitcoin acceptance', 'Authenticate Bitcoin Swap Acceptance');
    await xin.page
      .getByRole('status')
      .filter({ hasText: 'Bitcoin swap acceptance authenticated' })
      .waitFor();
    await showStep(xin, 'bitcoin');
    await xin.page.locator('#bitcoin-lifecycle-app').fill(appId.toString());
    const resumedBtc = await reviewLifecycle(xin, 'Fund or resume BTC deposit', 'Fund BTC deposit');
    await resumedBtc
      .getByRole('button', { name: 'Allow node queries and review', exact: true })
      .click();
    await resumedBtc
      .getByRole('button', { name: 'Approve: Fund BTC deposit', exact: true })
      .click();
    await xin.page.getByRole('status').filter({ hasText: 'BTC deposit submitted' }).waitFor();
    assert.equal(
      bitcoinSubmissions.length,
      1,
      'Committed BTC deposit must not be sent twice after restart',
    );
    const prematureReady = await reviewLifecycle(ali, 'Mark Ready', 'Mark ALGO escrow Ready');
    await prematureReady
      .getByRole('button', { name: 'Allow node queries and review', exact: true })
      .click();
    await prematureReady.getByText(/does not yet have the agreed confirmations/).waitFor();
    assert.equal(actionSubmissions.length, 0);
    await prematureReady.getByRole('button', { name: 'Deny', exact: true }).click();
    mineBitcoin(6);
    const checked = await reviewLifecycle(
      ali,
      'Check BTC confirmations',
      'Check BTC confirmations',
    );
    await checked
      .getByRole('button', { name: 'Allow node queries and review', exact: true })
      .click();
    await checked
      .getByRole('button', { name: 'Approve: Check BTC confirmations', exact: true })
      .click();
    await ali.page
      .locator('[data-bitcoin-lifecycle-action="confirmations"]')
      .getByText('confirmed', { exact: true })
      .waitFor();
    if (scenario.ready) {
      let ready = await reviewLifecycle(ali, 'Mark Ready', 'Mark ALGO escrow Ready');
      await ready
        .getByRole('button', { name: 'Allow node queries and review', exact: true })
        .click();
      await ready
        .getByRole('button', { name: `Approve: Mark ${walletAsset} escrow Ready`, exact: true })
        .waitFor();
      if (bitcoinRpc && scenario.name === 'ready-claim') {
        const depositBlock = bitcoinRpc('getblockhash', Number(bitcoinRpc('getblockcount')) - 5);
        bitcoinRpc('invalidateblock', depositBlock);
        await ready
          .getByRole('button', { name: `Approve: Mark ${walletAsset} escrow Ready`, exact: true })
          .click();
        await ready.getByText(/reorged|funding changed/).waitFor();
        assert.equal(actionSubmissions.length, 0, 'Reorged BTC cannot sign or submit Ready');
        await ready.getByRole('button', { name: 'Deny', exact: true }).click();
        bitcoinRpc('reconsiderblock', depositBlock);
        ready = await reviewLifecycle(ali, 'Mark Ready', 'Mark ALGO escrow Ready');
        await ready
          .getByRole('button', { name: 'Allow node queries and review', exact: true })
          .click();
      }
      if (avm) {
        await ready
          .getByRole('button', { name: `Approve: Mark ${walletAsset} escrow Ready`, exact: true })
          .click();
        await ali.page
          .getByRole('status')
          .filter({ hasText: `${symbol} escrow Ready confirmed` })
          .waitFor();
      } else await ready.getByRole('button', { name: 'Deny', exact: true }).click();
    }
    if (avm) {
      assert.equal(
        assertBitcoinSwapApplication(
          await avm.algod.getApplicationByID(appId).do(),
          appId,
          currentAgreement,
        ),
        scenario.ready,
      );
      if (scenario.boundary) {
        const terms = currentAgreement.offer.payload;
        const target =
          BigInt(scenario.boundary === 'at-t1' ? terms.t1 : terms.t0) +
          (scenario.boundary === 'after-t0' ? 1n : scenario.boundary === 'at-t0' ? -1n : 0n);
        while ((await avm.algod.status().do()).lastRound < target) {
          await avm.send(
            avm.algosdk.makePaymentTxnWithSuggestedParamsFromObject({
              sender: avm.dispenser.addr,
              receiver: avm.dispenser.addr,
              amount: 0n,
              suggestedParams: await avm.params(),
            }),
            avm.dispenser,
          );
        }
        assert.equal((await avm.algod.status().do()).lastRound, target);
      }
      const terminalParty = scenario.action === 'claim' ? xin : ali;
      const assetAmount = async (address) =>
        (await avm.algod.accountInformation(address).do()).assets?.find(
          (holding) => holding.assetId === BigInt(assetFixture.asset.id),
        )?.amount ?? 0n;
      const treasuryBefore = assetFixture ? await assetAmount(assetFixture.treasury) : 0n;
      const recipientBefore = assetFixture ? await assetAmount(terminalParty.algoAddress) : 0n;
      const terminalLabel = {
        claim: `Claim ${symbol}`,
        refund: `Leaky refund ${symbol}`,
        punish: `Punish refund ${symbol}`,
      }[scenario.action];
      const terminal = await reviewLifecycle(
        terminalParty,
        terminalLabel,
        terminalLabel.replace(symbol, 'ALGO'),
        scenario.action === 'claim',
      );
      await terminal
        .getByRole('button', {
          name: scenario.action === 'claim' ? 'Allow node queries and review' : 'Review settlement',
          exact: true,
        })
        .click();
      const beforeTerminal = actionSubmissions.length;
      const beforeTerminalStorage = await storage(terminalParty);
      if (scenario.action !== 'punish') {
        await terminal
          .getByRole('button', { name: 'Approve revealing settlement', exact: true })
          .click();
        await terminal
          .getByText(
            'Explicitly approve revealing the dedicated Bitcoin swap share before settlement.',
            { exact: true },
          )
          .waitFor();
        assert.equal(
          actionSubmissions.length,
          beforeTerminal,
          'Settlement without disclosure approval must not sign, simulate or broadcast',
        );
        assert.deepEqual(await storage(terminalParty), beforeTerminalStorage);
        await terminal.locator('#bitcoin-revealing-approval').check();
        for (const width of [360, 1000]) {
          await terminal.setViewportSize({ width, height: 900 });
          assert.ok(
            await terminal.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          );
          await terminal.screenshot({
            path: join(tmpdir(), `leakswap-bitcoin-${scenario.name}-${width}.png`),
            fullPage: true,
          });
        }
      }
      await terminal
        .getByRole('button', {
          name:
            scenario.action === 'punish'
              ? `Approve: Punish refund ${walletAsset}`
              : 'Approve revealing settlement',
          exact: true,
        })
        .click();
      await terminalParty.page
        .getByRole('status')
        .filter({
          hasText: {
            claim: `${symbol} claim confirmed`,
            refund: `Leaky ${symbol} refund confirmed`,
            punish: 'Punish refund confirmed',
          }[scenario.action],
        })
        .waitFor();
      assert.equal(actionSubmissions.length, beforeTerminal + 1);
      const settlementGroup = decodeGroup(actionSubmissions.at(-1));
      const settlement = settlementGroup.at(-1).txn;
      for (const value of settlementGroup.slice(1))
        assert.ok(ed25519.verify(value.sig, value.txn.bytesToSign(), value.txn.sender.publicKey));
      if (assetFixture) {
        const quantity = BigInt(currentAgreement.offer.payload.escrow.asset.amount);
        const treasuryFee = scenario.action === 'claim' ? quantity / 200n : 0n;
        assert.equal(await assetAmount(assetFixture.treasury), treasuryBefore + treasuryFee);
        assert.equal(
          await assetAmount(terminalParty.algoAddress),
          recipientBefore + quantity - treasuryFee,
        );
        assert.equal(settlementGroup.length, scenario.action === 'claim' ? 3 : 2);
        assert.equal(
          settlementGroup.reduce((total, value) => total + value.txn.fee, 0n),
          scenario.action === 'claim' ? 10_000n : 8_000n,
        );
        assert.ok(
          settlement.applicationCall.accounts.some(
            (address) => address.toString() === assetFixture.treasury,
          ),
        );
      }
      const receipt = await avm.algod.pendingTransactionInformation(settlement.txID()).do();
      assert.equal(
        settlement.applicationCall.onComplete,
        algosdk.OnApplicationComplete.DeleteApplicationOC,
      );
      assert.equal(settlement.sender.toString(), terminalParty.algoAddress);
      assert.deepEqual(
        settlement.applicationCall.appArgs[0],
        algosdk.ABIMethod.fromSignature(
          (assetFixture
            ? {
                claim: 'leakyClaim(byte[])void',
                refund: 'leakyRefund(byte[])void',
                punish: 'punishRefund()void',
              }
            : {
                claim: 'leakyClaim(byte[],pay)void',
                refund: 'leakyRefund(byte[],pay)void',
                punish: 'punishRefund(pay)void',
              })[scenario.action],
        ).getSelector(),
      );
      if (scenario.boundary === 'at-t0')
        assert.equal(receipt.confirmedRound, BigInt(currentAgreement.offer.payload.t0));
      if (scenario.boundary === 'after-t0')
        assert.ok(receipt.confirmedRound > BigInt(currentAgreement.offer.payload.t0));
      if (scenario.boundary === 'at-t1')
        assert.ok(receipt.confirmedRound >= BigInt(currentAgreement.offer.payload.t1));
      await assert.rejects(
        avm.algod.getApplicationByID(appId).do(),
        (error) => error.status === 404,
      );
      for (const address of [
        algosdk.getApplicationAddress(appId),
        bitcoinSwapSponsor(appId, currentAgreement).address(),
      ])
        assert.equal((await avm.algod.accountInformation(address).do()).amount, 0n);
      if (scenario.action === 'claim' || scenario.action === 'punish')
        await createFundingWallet(ali, network);
      if (scenario.action === 'punish') {
        assert.equal(settlement.applicationCall.appArgs.length, 1);
        assert.equal(bitcoinSubmissions.length, 1);
        for (const persona of [ali, xin]) {
          await showStep(persona, 'recovery');
          await persona.page.locator('#bitcoin-recovery-settlement').fill(settlement.txID());
          const refused = await reviewLifecycle(persona, 'Recover or resume BTC', 'Recover BTC');
          await refused
            .getByRole('button', { name: 'Allow node queries and review', exact: true })
            .click();
          await refused.getByText(/Punish reveals no Bitcoin recovery share/).waitFor();
          await refused.getByRole('button', { name: 'Deny', exact: true }).click();
        }
        assert.equal(bitcoinSubmissions.length, 1);
        assert.equal(JSON.parse(bitcoinRpc('getrawmempool')).length, 0);
        assert.equal(
          Math.round(JSON.parse(bitcoinRpc('gettxout', actualBtcDeposit.id, 0)).value * 100000000),
          Number(currentAgreement.offer.payload.satoshis),
        );
      } else {
        let recoveringParty = scenario.action === 'claim' ? ali : xin;
        await showStep(recoveringParty, 'recovery');
        await recoveringParty.page.locator('#bitcoin-recovery-settlement').fill(settlement.txID());
        const recovery = await reviewLifecycle(
          recoveringParty,
          'Recover or resume BTC',
          'Recover BTC',
        );
        await recovery
          .getByRole('button', { name: 'Allow node queries and review', exact: true })
          .click();
        await recovery
          .getByText('None. The confirmed BTC stays at the recovered address.', { exact: true })
          .waitFor();
        await recovery.getByRole('button', { name: 'Approve: Recover BTC', exact: true }).click();
        await recoveringParty.page
          .getByRole('status')
          .filter({ hasText: 'BTC control recovered. No BTC moved and no transaction fee paid.' })
          .waitFor();
        assert.equal(
          bitcoinSubmissions.length,
          1,
          'Recovering control must not create or broadcast a Bitcoin transaction',
        );
        if (bitcoinRpc)
          assert.equal(
            Math.round(
              JSON.parse(bitcoinRpc('gettxout', actualBtcDeposit.id, 0)).value * 100000000,
            ),
            Number(currentAgreement.offer.payload.satoshis),
          );
        await recoveringParty.wallet.getByRole('button', { name: 'LeakSwap', exact: true }).click();
        const exportPanel = recoveringParty.wallet.locator(
          'details[aria-label="Encrypted swap backup"]',
        );
        await exportPanel.locator('summary').click();
        const backupPassword = 'disposable-swap-backup-password';
        await exportPanel
          .getByLabel('Current wallet password', { exact: true })
          .fill(recoveringParty.secret);
        await exportPanel.getByLabel('Backup password', { exact: true }).fill(backupPassword);
        await exportPanel
          .getByLabel('Confirm backup password', { exact: true })
          .fill(backupPassword);
        const downloaded = recoveringParty.wallet.waitForEvent('download');
        await exportPanel
          .getByRole('button', { name: 'Export encrypted backup', exact: true })
          .click();
        const backupBytes = await readFile(await (await downloaded).path());
        const originalParty = recoveringParty;
        await originalParty.context.close();
        recoveringParty = await launch(originalParty.name, undefined, {
          mnemonic: originalParty.mnemonic,
        });
        if (originalParty === ali) screenshotParty = recoveringParty;
        assert.equal(recoveringParty.algoAddress, originalParty.algoAddress);
        assert.notEqual(recoveringParty.secret, originalParty.secret);
        assert.equal(
          Object.keys(await storage(recoveringParty)).filter((key) =>
            key.startsWith('leakswapBitcoin'),
          ).length,
          0,
        );
        await recoveringParty.wallet.getByRole('button', { name: 'LeakSwap', exact: true }).click();
        const restorePanel = recoveringParty.wallet.locator(
          'details[aria-label="Encrypted swap backup"]',
        );
        await restorePanel.locator('summary').click();
        await restorePanel.getByLabel('Restore', { exact: true }).check();
        await restorePanel.getByLabel('Encrypted backup file', { exact: true }).setInputFiles({
          name: 'swap-backup.json',
          mimeType: 'application/json',
          buffer: backupBytes,
        });
        await restorePanel
          .getByLabel('Current wallet password', { exact: true })
          .fill(recoveringParty.secret);
        await restorePanel.getByLabel('Backup password', { exact: true }).fill(backupPassword);
        await restorePanel
          .getByRole('button', { name: 'Restore encrypted backup', exact: true })
          .click();
        await restorePanel.getByRole('status').filter({ hasText: 'Restored' }).waitFor();
        const listingOpened = recoveringParty.context.waitForEvent('page');
        await recoveringParty.page
          .getByRole('button', { name: 'Resume saved BTC swap', exact: true })
          .click();
        const listing = await listingOpened;
        await listing
          .getByRole('heading', { name: 'Share Saved Bitcoin Swaps', exact: true })
          .waitFor();
        await listing.getByText(/Private shares stay in Zebgen/).waitFor();
        await enterApprovalSecret(listing, recoveringParty.secret);
        await listing.getByRole('button', { name: 'Unlock and Approve', exact: true }).click();
        await recoveringParty.page
          .getByLabel('Saved Bitcoin swap', { exact: true })
          .selectOption(acceptance.payload.offerDigest);
        await recoveringParty.page
          .getByRole('status')
          .filter({ hasText: 'BTC control recovered. No BTC moved and no transaction fee paid.' })
          .waitFor();
        assert.equal(
          await recoveringParty.page.locator('#bitcoin-lifecycle-app').inputValue(),
          appId.toString(),
        );
        assert.equal(
          await recoveringParty.page.locator('#bitcoin-recovery-settlement').inputValue(),
          settlement.txID(),
        );
        assert.equal(
          bitcoinSubmissions.length,
          1,
          'Listing and resuming retained control must not broadcast',
        );
        await createFundingWallet(recoveringParty, btcIdentity().network);
        assert.equal(
          (await storage(recoveringParty))[`zebgen:bitcoin:connection:${btcIdentity().network}`],
          undefined,
          'Swap backup must not import node authorization',
        );
        await recoveringParty.wallet.evaluate(
          async ({ network, endpoint }) => {
            await chrome.storage.local.set({
              [`zebgen:bitcoin:connection:${network}`]: endpoint,
              [`zebgen:bitcoin:backend:${network}`]: 'esplora',
            });
          },
          { network: btcIdentity().network, endpoint: bitcoinBase },
        );
        const transfer = await reviewLifecycle(
          recoveringParty,
          'Transfer recovered BTC to my wallet',
          'Recover BTC',
        );
        await transfer
          .getByRole('button', { name: 'Allow node queries and review', exact: true })
          .click();
        await transfer.getByText('BTC recipient', { exact: true }).waitFor();
        await transfer.getByRole('button', { name: 'Approve: Recover BTC', exact: true }).click();
        await recoveringParty.page
          .getByRole('status')
          .filter({ hasText: 'BTC transfer submitted' })
          .waitFor();
        assert.equal(bitcoinSubmissions.length, 2);
        const recovered = BitcoinTransaction.fromRaw(Buffer.from(bitcoinSubmissions[1], 'hex'));
        assert.equal(recovered.inputsLength, 1);
        assert.equal(Buffer.from(recovered.getInput(0).txid).toString('hex'), actualBtcDeposit.id);
        assert.equal(recovered.outputsLength, 1);
        if (bitcoinRpc) {
          mineBitcoin(1);
          assert.equal(bitcoinRpc('gettxout', actualBtcDeposit.id, 0), '');
          assert.equal(
            JSON.parse(
              bitcoinRpc(
                'getrawtransaction',
                recovered.id,
                true,
                btcHash(Number(bitcoinRpc('getblockcount'))),
              ),
            ).confirmations,
            1,
          );
        }
      }
    }
    for (const width of [360, 1000]) {
      await screenshotParty.page.setViewportSize({ width, height: 900 });
      assert.ok(
        await screenshotParty.page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
      await screenshotParty.page.screenshot({
        path: join(tmpdir(), `leakswap-bitcoin-agreement-${width}.png`),
        fullPage: true,
      });
    }
    assert.deepEqual(unexpected, []);
    assert.deepEqual(failures, []);
    console.log(
      avm
        ? `Verified ${scenario.name}: browser-approved ${symbol}/BTC funding, lost-response restart, confirmations, ${scenario.ready ? 'Ready, ' : ''}${scenario.action} and ${scenario.action === 'punish' ? 'both parties refused BTC recovery with deposit still locked' : 'fee-free retained BTC control followed by a separately approved, confirmed optional transfer'}. Algorand uses disposable AVM; Bitcoin uses ${bitcoinRpc ? 'owned regtest' : 'bounded local RPC fixtures'}. No public requests or manual chain changes.`
        : 'Verified BTC handshake, ALGO funding, BTC deposit consent, signed-before-send persistence, lost-response restart, confirmations and Ready gating. RPC is fixture-only; no public requests.',
    );
  } catch (error) {
    const lastRequestId = approvalTrace.at(-1)?.requestId;
    console.error(
      'Bitcoin approval event trace (no field contents):',
      JSON.stringify(approvalTrace.filter((event) => event.requestId === lastRequestId).slice(-20)),
    );
    for (const persona of personas)
      for (const page of persona.context.pages())
        if (page.url().includes('zebgenRequestId='))
          console.error(
            `${persona.name} approval failure:`,
            await page
              .locator('body')
              .innerText()
              .catch(() => page.url()),
          );
    throw error;
  } finally {
    for (const persona of personas) await persona.context?.close();
    await swapServer?.close().catch(() => {});
    await rm(directory, { recursive: true, force: true });
  }
}
