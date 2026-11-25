import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire, Module, register } from 'node:module';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { runIsolatedAvm } from '../../leakswap-all/leakswap-protocol/algorand/projects/algorand/scripts/test-asa-localnet.mjs';
import { generateAsaFixture } from '../../leakswap-all/leakswap-protocol/algorand/projects/algorand/scripts/generate-asa-fixture.mjs';
import { createChainManager } from '../../leakswap-all/leakswap-private/docker/local-chains.mjs';
import { createLocalnetAsaPlugin, readLocalnetAsaFixture } from './localnetAsaFixture.mjs';

const wallet = resolve(import.meta.dirname, '..');
const page = resolve(wallet, '../leakswap-all/leakswap-private/swap-page');
const protocolProject = resolve(
  wallet,
  '../leakswap-all/leakswap-protocol/algorand/projects/algorand',
);
const require = createRequire(join(wallet, 'package.json'));

test(
  'disposable ASA/BTC browser funding, settlement and recovered BTC sweep',
  { timeout: 1_800_000 },
  async (suite) => {
    const original = process.cwd();
    const outputRoot = await mkdtemp(join(tmpdir(), 'leakswap-browser-docker-'));
    const previous = { ...process.env };
    let server;
    try {
      process.chdir(protocolProject);
      await createChainManager().withDisposable('bitcoin', async ({ compose }) => {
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
        await runIsolatedAvm(suite, true, async (avm) => {
          const created = await avm.send(
            avm.algosdk.makeAssetCreateTxnWithSuggestedParamsFromObject({
              sender: avm.dispenser.addr,
              total: 1_000_000_000n,
              decimals: 6,
              defaultFrozen: false,
              unitName: 'TASA',
              assetName: 'Disposable ASA Bitcoin test',
              suggestedParams: await avm.params(),
            }),
            avm.dispenser,
          );
          assert.ok(created.assetIndex);
          const asset = {
            network: 'localnet',
            id: created.assetIndex.toString(),
            symbol: 'TASA',
            name: 'Disposable ASA Bitcoin test',
            decimals: 6,
          };
          const source = 'tests/fixtures/asa_secp256k1_localnet.algo.ts';
          generateAsaFixture({
            curve: 'secp256k1',
            assetId: asset.id,
            feeRecipient: avm.dispenser.addr.toString(),
            outputPath: source,
          });
          const artifact = avm.compile(source, 'asa-bitcoin-browser', 'LocalnetAsaFixture');
          const suggested = await avm.params();
          const file = join(outputRoot, 'asa-fixture.json');
          await writeFile(
            file,
            JSON.stringify({
              kind: 'leakswap-disposable-asa-bitcoin-browser-test',
              outputRoot,
              algodUrl: `${avm.endpoint.server}:${avm.endpoint.port}`,
              genesisId: suggested.genesisID,
              genesisHash: Buffer.from(suggested.genesisHash).toString('base64'),
              treasury: avm.dispenser.addr.toString(),
              feeMode: 'eligible',
              asset,
              artifact,
            }),
          );
          const fixture = readLocalnetAsaFixture(file);
          const plugin = createLocalnetAsaPlugin(fixture);
          const output = join(outputRoot, 'extension');
          execFileSync(join(wallet, 'node_modules/.bin/wxt'), ['build', '--mode', 'development'], {
            cwd: wallet,
            stdio: 'inherit',
            env: { ...process.env, ZEBGEN_BUILD_OUT_DIR: output, LEAKSWAP_TEST_ASA_FIXTURE: file },
          });
          const { createServer } = await import(join(page, 'node_modules/vite/dist/node/index.js'));
          server = await createServer({
            root: page,
            configFile: join(page, 'vite.config.ts'),
            mode: 'development',
            define: { 'import.meta.env.VITE_BETA_PAGE': JSON.stringify('true') },
            plugins: [plugin],
            server: { host: '127.0.0.1', port: 0 },
          });
          await server.listen();
          const address = server.httpServer.address();
          assert.ok(address && typeof address !== 'string');
          Object.assign(process.env, {
            LEAKSWAP_TEST_ASA_FIXTURE: file,
            ZEBGEN_TEST_EXTENSION: join(output, 'chrome-mv3-dev'),
            SWAP_URL: `http://127.0.0.1:${address.port}`,
            BITCOIN_UI_AVM: '1',
            BITCOIN_UI_REGTEST: '1',
          });

          for (const name of ['algorandAssets', 'bitcoinSwapHandshake']) {
            const path = require.resolve(`leakswap-utils/dist/${name}.js`);
            const transformed = plugin.transform(await readFile(path, 'utf8'), path);
            assert.ok(transformed, `Missing test-only validator transform for ${name}`);
            const module = new Module(path);
            module.filename = path;
            module.paths = Module._nodeModulePaths(dirname(path));
            require.cache[path] = module;
            module._compile(transformed.code, path);
            module.loaded = true;
          }
          const artifactPath = join(wallet, 'lib/bitcoin/contracts/AsaLeakSwap.json');
          const diskArtifact = await readFile(artifactPath, 'utf8');
          Object.assign(require(artifactPath), JSON.parse(plugin.load(artifactPath)));
          const lifecyclePath = join(wallet, 'lib/bitcoin/swapLifecycle.ts');
          const diskLifecycle = await readFile(lifecyclePath, 'utf8');
          const lifecycle = plugin.transform(diskLifecycle, lifecyclePath);
          assert.ok(lifecycle);
          register(
            `data:text/javascript,${encodeURIComponent(`
          let fixture;
          export function initialize(data) { fixture = data; }
          export async function load(url, context, nextLoad) {
            const loaded = await nextLoad(url, context);
            return url === fixture.url ? { ...loaded, source: fixture.source } : loaded;
          }
        `)}`,
            {
              parentURL: import.meta.url,
              data: { url: pathToFileURL(lifecyclePath).href, source: lifecycle.code },
            },
          );
          const { runBitcoinSwapUi, scenarios } = await import('./bitcoinSwapUi.test.mjs');
          const selected = process.env.BITCOIN_UI_SCENARIO ?? 'ready-claim';
          for (const scenario of scenarios.filter(
            (candidate) => selected === 'all' || candidate.name === selected,
          ))
            await suite.test(`ASA/BTC ${scenario.name}`, { timeout: 300_000 }, () =>
              runBitcoinSwapUi(avm, rpc, scenario),
            );
          assert.equal(
            await readFile(artifactPath, 'utf8'),
            diskArtifact,
            'Production artifact must not be modified by test validators',
          );
          assert.equal(
            await readFile(lifecyclePath, 'utf8'),
            diskLifecycle,
            'Production treasury must not be modified by test validators',
          );
        });
      });
    } finally {
      await server?.close();
      process.chdir(original);
      for (const key of [
        'LEAKSWAP_TEST_ASA_FIXTURE',
        'ZEBGEN_TEST_EXTENSION',
        'SWAP_URL',
        'BITCOIN_UI_AVM',
        'BITCOIN_UI_REGTEST',
      ]) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
      await rm(outputRoot, { recursive: true, force: true });
    }
  },
);
