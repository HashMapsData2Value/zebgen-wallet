import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createChainManager } from '../../leakswap-all/leakswap-private/docker/local-chains.mjs';
import { runIsolatedAvm } from '../../leakswap-all/leakswap-protocol/algorand/projects/algorand/scripts/test-asa-localnet.mjs';
import { generateAsaFixture } from '../../leakswap-all/leakswap-protocol/algorand/projects/algorand/scripts/generate-asa-fixture.mjs';
import { createLocalnetAsaPlugin, readLocalnetAsaFixture } from './localnetAsaFixture.mjs';
import {
  createRegtestBridge,
  readBody,
  regtest,
  regtestAddress,
} from './bitcoinLocalnetBridge.mjs';
import { deriveBitcoinWalletAddress } from '../lib/bitcoin/wallet/keyMaterial.ts';
import { BitcoinEsplora } from '../lib/bitcoin/esplora.ts';

const wallet = resolve(import.meta.dirname, '..');
const page = resolve(wallet, '../leakswap-all/leakswap-private/swap-page');
const protocol = resolve(wallet, '../leakswap-all/leakswap-protocol/algorand/projects/algorand');
const treasury = 'KMRBWAK47LNYSDWH2FW3Q7BLZFXKHXURZG3SVUONHBHG5MPBNB2PIZKZBA';
const miner = deriveBitcoinWalletAddress('abandon '.repeat(11) + 'about', {
  network: 'regtest',
  account: 1,
}).address;
const close = async (server) => {
  if (server?.listening)
    await new Promise((accept, reject) =>
      server.close((error) => (error ? reject(error) : accept())),
    );
};

export function validateLocalAction(command, args) {
  assert.ok(Array.isArray(args) && args.every((value) => typeof value === 'string'));
  if (['status', 'stop'].includes(command)) {
    assert.equal(args.length, 0);
    return;
  }
  assert.ok(
    ['fund-algo', 'fund-asa', 'fund-btc', 'mine-btc', 'mine-algo'].includes(command),
    'Unknown local session command',
  );
  const maximum = command.startsWith('fund-') && command !== 'fund-btc' ? 100_000_000_000n : 2000n;
  if (command === 'fund-btc') {
    assert.equal(args.length, 1);
    regtestAddress(args[0]);
    return;
  }
  const numeric = command.startsWith('fund-') ? args[1] : args[0];
  assert.equal(args.length, command.startsWith('fund-') ? 2 : 1);
  assert.match(numeric, /^[1-9][0-9]{0,11}$/);
  assert.ok(BigInt(numeric) <= maximum, 'Local funding/mining limit exceeded');
}

export async function localCommand(directory, command, args = []) {
  validateLocalAction(command, args);
  const session = JSON.parse(await readFile(join(resolve(directory), 'session.json'), 'utf8'));
  assert.equal(session.kind, 'leakswap-local-bitcoin-session');
  assert.match(session.socket, /^\/tmp\/zebgen-btc-[a-f0-9-]+\.sock$/);
  return new Promise((accept, reject) => {
    const operation = request(
      {
        socketPath: session.socket,
        path: '/',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      },
      async (response) => {
        try {
          const result = JSON.parse(await readBody(response));
          if (response.statusCode !== 200) throw new Error(result.error);
          accept(result);
        } catch (error) {
          reject(error);
        }
      },
    );
    operation.setTimeout(300_000, () =>
      operation.destroy(new Error('Local session command timed out')),
    );
    operation.on('error', reject);
    operation.end(JSON.stringify({ command, args }));
  });
}

export async function startLocalnet({ smoke = false, open = false } = {}) {
  const original = process.cwd();
  const directory = await mkdtemp(join(tmpdir(), 'leakswap-browser-docker-'));
  await chmod(directory, 0o700);
  const socket = `/tmp/zebgen-btc-${randomUUID()}.sock`;
  const cookie = join(directory, 'core.cookie');
  const contexts = [];
  let pageServer;
  let bridge;
  let control;
  let finish;
  const stopped = new Promise((accept) => {
    finish = accept;
  });
  const stop = () => finish();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    process.chdir(protocol);
    await createChainManager().withDisposable(
      'bitcoin',
      async ({ compose }) => {
        const rpc = (method, ...params) =>
          compose([
            'exec',
            '-T',
            'bitcoin',
            'bitcoin-cli',
            '-regtest',
            '-datadir=/home/bitcoin/.bitcoin',
            method,
            ...params.map((value) => (typeof value === 'string' ? value : JSON.stringify(value))),
          ]);
        const binding = compose(['port', 'bitcoin', '18443']);
        assert.match(binding, /^127\.0\.0\.1:[0-9]+$/);
        await writeFile(
          cookie,
          compose(['exec', '-T', 'bitcoin', 'cat', '/home/bitcoin/.bitcoin/regtest/.cookie']),
          { mode: 0o600 },
        );
        await runIsolatedAvm(null, true, async (avm) => {
          const sendAlgo = async (address, amount) =>
            avm.send(
              avm.algosdk.makePaymentTxnWithSuggestedParamsFromObject({
                sender: avm.dispenser.addr,
                receiver: address,
                amount,
                suggestedParams: await avm.params(),
              }),
              avm.dispenser,
            );
          const created = await avm.send(
            avm.algosdk.makeAssetCreateTxnWithSuggestedParamsFromObject({
              sender: avm.dispenser.addr,
              total: 1_000_000_000n,
              decimals: 6,
              defaultFrozen: false,
              unitName: 'TASA',
              assetName: 'Local BTC swap test ASA',
              suggestedParams: await avm.params(),
            }),
            avm.dispenser,
          );
          const asset = {
            network: 'localnet',
            id: created.assetIndex.toString(),
            symbol: 'TASA',
            name: 'Local BTC swap test ASA',
            decimals: 6,
          };
          await sendAlgo(treasury, 100_000n);
          const source = 'tests/fixtures/asa_secp256k1_localnet.algo.ts';
          generateAsaFixture({
            curve: 'secp256k1',
            assetId: asset.id,
            feeRecipient: avm.dispenser.addr.toString(),
            outputPath: source,
          });
          const artifact = avm.compile(source, 'asa-bitcoin-manual', 'LocalnetAsaFixture');
          const params = await avm.params();
          const fixturePath = join(directory, 'asa-fixture.json');
          await writeFile(
            fixturePath,
            JSON.stringify({
              kind: 'leakswap-disposable-asa-bitcoin-browser-test',
              outputRoot: directory,
              algodUrl: `${avm.endpoint.server}:${avm.endpoint.port}`,
              genesisId: params.genesisID,
              genesisHash: Buffer.from(params.genesisHash).toString('base64'),
              treasury: avm.dispenser.addr.toString(),
              feeMode: 'eligible',
              asset,
              artifact,
            }),
            { mode: 0o600 },
          );
          const fixture = readLocalnetAsaFixture(fixturePath);
          const plugin = createLocalnetAsaPlugin(fixture);
          const output = join(directory, 'extension');
          execFileSync(join(wallet, 'node_modules/.bin/wxt'), ['build', '--mode', 'development'], {
            cwd: wallet,
            stdio: 'inherit',
            env: {
              ...process.env,
              ZEBGEN_BUILD_OUT_DIR: output,
              LEAKSWAP_TEST_ASA_FIXTURE: fixturePath,
            },
          });
          const { createServer: createViteServer } = await import(
            join(page, 'node_modules/vite/dist/node/index.js')
          );
          pageServer = await createViteServer({
            root: page,
            configFile: join(page, 'vite.config.ts'),
            mode: 'development',
            define: { 'import.meta.env.VITE_BETA_PAGE': JSON.stringify('true') },
            plugins: [plugin],
            server: { host: '127.0.0.1', port: 0, watch: { useFsEvents: false } },
          });
          await pageServer.listen();
          bridge = createRegtestBridge(rpc);
          bridge.listen(0, '127.0.0.1');
          await once(bridge, 'listening');
          const session = {
            kind: 'leakswap-local-bitcoin-session',
            socket,
            page: `http://127.0.0.1:${pageServer.httpServer.address().port}`,
            algod: { ...avm.endpoint, genesisHash: fixture.genesisHash },
            bitcoin: {
              network: 'regtest',
              esplora: `http://127.0.0.1:${bridge.address().port}`,
              core: `http://${binding}`,
              cookieFile: cookie,
            },
            asset,
            extension: join(output, 'chrome-mv3-dev'),
          };
          await writeFile(join(directory, 'session.json'), JSON.stringify(session, null, 2), {
            mode: 0o600,
          });
          control = createServer(async (request, response) => {
            try {
              assert.equal(request.method, 'POST');
              const { command, args } = JSON.parse(await readBody(request, 4096));
              validateLocalAction(command, args);
              let result;
              if (command === 'status')
                result = {
                  ...session,
                  algoRound: String((await avm.algod.status().do()).lastRound),
                  bitcoinHeight: Number(rpc('getblockcount')),
                };
              else if (command === 'stop') {
                result = { stopping: true };
                finish();
              } else if (command === 'fund-algo') {
                assert.ok(avm.algosdk.isValidAddress(args[0]));
                result = {
                  confirmedRound: String((await sendAlgo(args[0], BigInt(args[1]))).confirmedRound),
                };
              } else if (command === 'fund-asa') {
                assert.ok(avm.algosdk.isValidAddress(args[0]));
                const account = await avm.algod.accountInformation(args[0]).do();
                assert.ok(
                  account.assets?.some(
                    (holding) => holding.assetId === BigInt(asset.id) && !holding.isFrozen,
                  ),
                  'Opt in to the displayed TASA asset in Zebgen first',
                );
                const sent = await avm.send(
                  avm.algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
                    sender: avm.dispenser.addr,
                    receiver: args[0],
                    assetIndex: BigInt(asset.id),
                    amount: BigInt(args[1]),
                    suggestedParams: await avm.params(),
                  }),
                  avm.dispenser,
                );
                result = { confirmedRound: String(sent.confirmedRound) };
              } else if (command === 'mine-algo') {
                for (let count = 0; count < Number(args[0]); count++)
                  await sendAlgo(avm.dispenser.addr, 0n);
                result = { round: String((await avm.algod.status().do()).lastRound) };
              } else if (command === 'fund-btc') {
                regtestAddress(args[0]);
                const [fundedBlock] = JSON.parse(rpc('generatetoaddress', 1, args[0]));
                rpc('generatetoaddress', 100, miner);
                result = { fundedBlock, minedBlocks: 101, address: args[0] };
              } else
                result = { blocks: JSON.parse(rpc('generatetoaddress', Number(args[0]), miner)) };
              response.setHeader('Content-Type', 'application/json');
              response.end(JSON.stringify(result));
            } catch (error) {
              console.error('Local BTC session command failed', error);
              response
                .writeHead(400, { 'Content-Type': 'application/json' })
                .end(JSON.stringify({ error: error.message }));
            }
          });
          control.listen(socket);
          await once(control, 'listening');
          await chmod(socket, 0o600);
          const cli = `node --experimental-transform-types --no-warnings ${JSON.stringify(join(wallet, 'tests/bitcoinLocalnet.mjs'))}`;
          console.log(
            `\nLOCAL TEST COINS ONLY\nPage: ${session.page}\nSession: ${directory}\nLoad unpacked extension in a NEW testing profile: ${session.extension}\nSelect Localnet in page and wallet; configure Algod ${fixture.algodUrl}, token ${avm.endpoint.token}\nBitcoin: select Regtest, then explicitly choose a backend:\n  Esplora: ${session.bitcoin.esplora}\n  Core RPC: ${session.bitcoin.core}\n  Enter the username and password from the test-only USERNAME:PASSWORD cookie at ${cookie} into Zebgen's Core RPC fields. No helper installation. Password remains in browser-session memory. Never paste these credentials into the swap page.\nTASA ID: ${asset.id}; precision: 6. Opt in using Zebgen before funding.\nCommands (base units; no mining or funding happens automatically):\n${cli} fund-algo ${JSON.stringify(directory)} ALGO_ADDRESS 100000000\n${cli} fund-asa ${JSON.stringify(directory)} ALGO_ADDRESS 100000000\n${cli} fund-btc ${JSON.stringify(directory)} BCRT1_ADDRESS\n${cli} mine-btc ${JSON.stringify(directory)} 6\n${cli} mine-algo ${JSON.stringify(directory)} 1200\n${cli} status ${JSON.stringify(directory)}\n${cli} stop ${JSON.stringify(directory)}\nCtrl-C also stops owned chains. Generated profiles/files are retained; chain balances disappear on stop. No saved settings or existing chains changed.\n`,
          );
          if (open) {
            const { chromium } = await import(
              '../../leakswap-all/leakswap-private/e2e-ui/node_modules/playwright/index.mjs'
            );
            for (const name of ['ali', 'xin']) {
              const context = await chromium.launchPersistentContext(
                join(directory, `profile-${name}`),
                {
                  channel: 'chromium',
                  headless: false,
                  ignoreDefaultArgs: ['--disable-extensions'],
                  args: [
                    `--disable-extensions-except=${session.extension}`,
                    `--load-extension=${session.extension}`,
                  ],
                },
              );
              contexts.push(context);
              await context.addInitScript(
                ({ origin, endpoint }) => {
                  if (location.origin !== origin) return;
                  localStorage.setItem('leakswap.networkPair', 'localnet');
                  localStorage.setItem('leakswap.algod.localnet', JSON.stringify(endpoint));
                },
                { origin: session.page, endpoint: avm.endpoint },
              );
              const worker =
                context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
              const extensionId = new URL(worker.url()).host;
              await context.pages()[0].goto(`chrome-extension://${extensionId}/popup.html`);
              const tab = await context.newPage();
              await tab.goto(session.page);
              try {
                await tab.waitForFunction(
                  () =>
                    document
                      .querySelector('.network-pair-selector summary .network-pair-label')
                      ?.innerText.replace(/\s+/g, ' ') ===
                    'Algorand Localnet / Monero Regtest / Bitcoin Regtest',
                );
              } catch (error) {
                throw new Error(
                  `Localnet page did not render its selected network: ${await tab.locator('body').innerText()}`,
                  { cause: error },
                );
              } finally {
                await tab.screenshot({
                  path: join(directory, `${name}-localnet.png`),
                  fullPage: true,
                });
              }
              console.log(`${name} testing profile opened; extension ID ${extensionId}`);
            }
          }
          if (smoke) {
            assert.equal((await fetch(session.page)).status, 200);
            const address = deriveBitcoinWalletAddress('abandon '.repeat(11) + 'about', {
              network: 'regtest',
              account: 0,
            }).address;
            await localCommand(directory, 'fund-btc', [address]);
            assert.equal(
              (await new BitcoinEsplora(session.bitcoin.esplora, regtest).getBalance(address))
                .total,
              5_000_000_000n,
            );
            const algoAddress = avm.algosdk.generateAccount();
            try {
              await localCommand(directory, 'fund-algo', [algoAddress.addr.toString(), '1000000']);
              await avm.send(
                avm.algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
                  sender: algoAddress.addr,
                  receiver: algoAddress.addr,
                  assetIndex: BigInt(asset.id),
                  amount: 0n,
                  suggestedParams: await avm.params(),
                }),
                algoAddress,
              );
              await localCommand(directory, 'fund-asa', [algoAddress.addr.toString(), '5000000']);
              assert.equal(
                (await avm.algod.accountInformation(algoAddress.addr).do()).assets.find(
                  (holding) => holding.assetId === BigInt(asset.id),
                ).amount,
                5_000_000n,
              );
            } finally {
              algoAddress.sk.fill(0);
            }
            await localCommand(directory, 'mine-algo', ['1']);
            await localCommand(directory, 'mine-btc', ['1']);
            assert.equal((await localCommand(directory, 'status')).bitcoinHeight, 102);
            await localCommand(directory, 'stop');
            console.log(
              'PASS local session smoke: beta page, fixture extension build, real BTC/ALGO/ASA funding, wallet-owned ASA opt-in, both mining commands and owned cleanup.',
            );
          }
          await stopped;
        });
      },
      'watchonly',
    );
  } finally {
    for (const context of contexts) await context.close();
    await close(control);
    await close(bridge);
    await pageServer?.close();
    await rm(socket, { force: true });
    await rm(cookie, { force: true });
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    process.chdir(original);
    console.log(`Stopped local BTC session. Generated files retained at ${directory}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [command = 'start', ...args] = process.argv.slice(2);
    if (command === 'start') {
      assert.ok(
        args.every((argument) => ['--smoke', '--open'].includes(argument)),
        'Usage: bitcoinLocalnet.mjs start [--open] [--smoke]',
      );
      await startLocalnet({ smoke: args.includes('--smoke'), open: args.includes('--open') });
    } else {
      const [directory, ...values] = args;
      assert.ok(directory, 'Provide the session directory printed by start');
      console.log(JSON.stringify(await localCommand(directory, command, values), null, 2));
    }
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
