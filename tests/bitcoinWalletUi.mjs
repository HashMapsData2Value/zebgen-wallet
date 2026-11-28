import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { BITCOIN_GENESIS_HASHES } from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import { chromium } from 'playwright';
import {
  deriveBitcoinWalletAddress,
  deriveBitcoinPublicDescriptors,
  withBitcoinSigningKey,
} from '../lib/bitcoin/wallet/keyMaterial.ts';
import { HDKey } from '@scure/bip32';
import { Address, OutScript, Transaction, p2wpkh } from '@scure/btc-signer';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bitcoinNetwork } from '../lib/bitcoin/network.ts';

const mnemonic =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const password = 'bitcoin-wallet-ui-fixture-only';

test(
  'built extension connects directly to authenticated disposable Core and recovers watch-only funds',
  { skip: process.env.BITCOIN_CORE_UI_REGTEST !== '1', timeout: 180_000 },
  async (check) => {
    const { createChainManager } = await import(
      '../../leakswap-all/leakswap-private/docker/local-chains.mjs'
    );
    const directory = await mkdtemp(join(tmpdir(), 'zebgen-core-http-ui-'));
    const extension = resolve(
      process.env.ZEBGEN_TEST_CHROME_EXTENSION ?? '.output-bitcoin-wallet-ui/chrome-mv3',
    );
    let context;
    try {
      await createChainManager().withDisposable(
        'bitcoin',
        async ({ compose, identity }) => {
          assert.equal(identity.walletEnabled, true);
          const cli = (method, ...params) =>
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
          const sender = deriveBitcoinWalletAddress(mnemonic, {
            network: 'regtest',
            account: 0,
          }).address;
          const miner = deriveBitcoinWalletAddress(mnemonic, {
            network: 'regtest',
            account: 1,
          }).address;
          cli('generatetoaddress', 1, sender);
          cli('generatetoaddress', 100, miner);
          const endpoint = `http://${compose(['port', 'bitcoin', '18443'])}/`;
          const cookie = compose([
            'exec',
            '-T',
            'bitcoin',
            'cat',
            '/home/bitcoin/.bitcoin/regtest/.cookie',
          ]);
          assert.ok(cookie.startsWith('__cookie__:'));
          const username = 'leakswap';
          const rpcPassword = 'leakswap-regtest';
          context = await chromium.launchPersistentContext(join(directory, 'profile'), {
            channel: 'chromium',
            headless: true,
            ignoreDefaultArgs: ['--disable-extensions'],
            args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
          });
          context.setDefaultTimeout(20000);
          await context.route(/^https?:\/\//, (route) => route.abort());
          const rpcCalls = [];
          await context.route(`${endpoint}**`, (route) => {
            rpcCalls.push(route.request().postDataJSON().method);
            return route.continue();
          });
          const worker =
            context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
          const dashboard = `chrome-extension://${new URL(worker.url()).host}/dashboard.html`;
          const page = await context.newPage();
          const errors = [];
          page.on('pageerror', (error) => errors.push(error.message));
          await page.goto(dashboard);
          await page.locator('#setup-secret').fill(password);
          await page.locator('#setup-secret-confirm').fill(password);
          await page.getByRole('button', { name: 'Set Wallet Lock', exact: true }).click();
          await page
            .locator('.chain-tabs')
            .getByRole('button', { name: 'Bitcoin', exact: true })
            .click();
          await page.getByRole('button', { name: 'Import mnemonic', exact: true }).click();
          await page.locator('#bitcoin-network').selectOption('regtest');
          await page.locator('#bitcoin-mnemonic').fill(mnemonic);
          await page.getByRole('button', { name: 'Import wallet', exact: true }).click();
          await page.getByText(sender, { exact: true }).waitFor();
          await page.getByRole('button', { name: 'Network settings', exact: true }).click();
          const settings = page.getByRole('region', { name: 'Bitcoin Network', exact: true });
          await settings.locator('#bitcoin-backend:enabled').waitFor();
          await settings.locator('#bitcoin-backend').selectOption('core');
          assert.equal(await settings.locator('#bitcoin-core-username').inputValue(), username);
          assert.equal(await settings.locator('#bitcoin-core-password').inputValue(), rpcPassword);
          await settings.locator('#bitcoin-core-endpoint').fill(endpoint);
          await settings.getByRole('button', { name: 'Save and test', exact: true }).click();
          await settings.getByRole('status').filter({ hasText: 'Server verified' }).waitFor();
          assert.equal(await settings.locator('#bitcoin-core-password').inputValue(), rpcPassword);
          await page.getByRole('button', { name: 'Back', exact: true }).click();
          await page.getByRole('button', { name: 'Network settings', exact: true }).click();
          await settings.locator('#bitcoin-backend:enabled').waitFor();
          assert.equal(await settings.locator('#bitcoin-core-username').inputValue(), username);
          assert.equal(await settings.locator('#bitcoin-core-password').inputValue(), rpcPassword);
          const custody = await page.evaluate(
            async (secret) => ({
              diskContainsSecret: JSON.stringify(await chrome.storage.local.get(null)).includes(
                secret,
              ),
              nativePermission:
                chrome.runtime.getManifest().optional_permissions?.includes('nativeMessaging') ??
                false,
            }),
            rpcPassword,
          );
          assert.deepEqual(custody, { diskContainsSecret: false, nativePermission: false });
          for (const width of [320, 390, 1180]) {
            await page.setViewportSize({ width, height: 900 });
            assert.equal(
              await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
              true,
            );
            await page.screenshot({
              path: join(tmpdir(), `zebgen-real-core-http-${width}.png`),
              fullPage: true,
            });
          }
          await page.getByRole('button', { name: 'Back', exact: true }).click();
          const balance = page.getByRole('status', { name: 'Bitcoin balance', exact: true });
          await balance.getByText('50 BTC', { exact: true }).waitFor({ timeout: 45000 });
          await balance
            .getByText('Confirmed UTXOs only · pending activity not included', { exact: true })
            .waitFor();
          for (const width of [320, 390, 1180]) {
            await page.setViewportSize({ width, height: 900 });
            assert.equal(
              await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
              true,
            );
            await page.screenshot({
              path: join(tmpdir(), `zebgen-core-confirmed-balance-${width}.png`),
              fullPage: true,
            });
          }
          assert.deepEqual(JSON.parse(cli('listwallets')), []);
          assert.ok(
            !rpcCalls.some((method) =>
              ['createwallet', 'importdescriptors', 'rescanblockchain', 'getwalletinfo'].includes(
                method,
              ),
            ),
          );
          const scans = rpcCalls.filter((method) => method === 'scantxoutset').length;
          assert.equal(scans, 1);
          const pending = page.getByRole('region', {
            name: 'Bitcoin pending transactions',
            exact: true,
          });
          await pending.getByText('No pending transactions observed.', { exact: true }).waitFor();
          const firstBlock = cli('getblockhash', 1);
          const coinbase = JSON.parse(cli('getblock', firstBlock, 2)).tx[0];
          const payment = await withBitcoinSigningKey(
            mnemonic,
            { network: 'regtest', account: 0 },
            async (key) => {
              const transaction = new Transaction();
              const network = bitcoinNetwork({
                network: 'regtest',
                genesisHash: BITCOIN_GENESIS_HASHES.regtest,
                signetChallenge: '',
              });
              transaction.addInput({
                txid: coinbase.txid,
                index: 0,
                witnessUtxo: {
                  script: p2wpkh(secp256k1.getPublicKey(key, true), network).script,
                  amount: 5_000_000_000n,
                },
              });
              transaction.addOutputAddress(miner, 50_000n, network);
              transaction.addOutputAddress(sender, 4_999_949_000n, network);
              transaction.sign(key);
              transaction.finalize();
              return {
                txid: transaction.id,
                hex: Buffer.from(transaction.extract()).toString('hex'),
              };
            },
          );
          assert.equal(cli('sendrawtransaction', payment.hex), payment.txid);
          await pending
            .getByRole('button', { name: 'Refresh Bitcoin pending transactions', exact: true })
            .click();
          await pending.getByText(payment.txid, { exact: true }).waitFor();
          await pending.getByText('-0.00051 BTC', { exact: true }).waitFor();
          assert.equal(rpcCalls.filter((method) => method === 'scantxoutset').length, scans);
          assert.deepEqual(JSON.parse(cli('listwallets')), []);
          for (const width of [320, 390, 1180]) {
            await page.setViewportSize({ width, height: 900 });
            assert.equal(
              await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
              true,
            );
            await page.screenshot({
              path: join(tmpdir(), `zebgen-core-pending-${width}.png`),
              fullPage: true,
            });
          }
          const mempoolReads = rpcCalls.filter((method) => method === 'getrawmempool').length;
          await page.clock.install();
          await page.clock.runFor(60_001);
          await page.evaluate(() => window.dispatchEvent(new Event('focus')));
          await page.locator('button[aria-label="Refresh Bitcoin balance"]:enabled').waitFor();
          assert.equal(rpcCalls.filter((method) => method === 'scantxoutset').length, scans);
          assert.equal(
            rpcCalls.filter((method) => method === 'getrawmempool').length,
            mempoolReads,
          );
          const refreshedScan = page.waitForRequest(
            (request) =>
              request.url() === endpoint && request.postDataJSON()?.method === 'scantxoutset',
          );
          await page.getByRole('button', { name: 'Refresh Bitcoin balance', exact: true }).click();
          await refreshedScan;
          await page.locator('button[aria-label="Refresh Bitcoin balance"]:enabled').waitFor();
          assert.equal(rpcCalls.filter((method) => method === 'scantxoutset').length, scans + 1);
          cli('generatetoaddress', 1, miner);
          await pending
            .getByRole('button', { name: 'Refresh Bitcoin pending transactions', exact: true })
            .click();
          await pending.getByText('No pending transactions observed.', { exact: true }).waitFor();
          assert.equal(await pending.getByText(payment.txid, { exact: true }).count(), 0);
          assert.equal(rpcCalls.filter((method) => method === 'scantxoutset').length, scans + 1);
          await page.getByRole('button', { name: 'Recover with Core', exact: true }).click();
          await balance
            .getByText('Recovered account · receiving/change 0–999', { exact: true })
            .waitFor();
          const watch = JSON.parse(
            compose([
              'exec',
              '-T',
              'bitcoin',
              'bitcoin-cli',
              '-regtest',
              '-datadir=/home/bitcoin/.bitcoin',
              '-rpcwallet=zebgen-watchonly',
              'getwalletinfo',
            ]),
          );
          assert.equal(watch.private_keys_enabled, false);
          assert.equal(watch.descriptors, true);
          const site = await context.newPage();
          await site.goto('data:text/html,<title>Untrusted page</title>');
          assert.equal(await site.evaluate(() => !!globalThis.chrome?.storage), false);
          await site.close();
          await page.reload();
          await page.locator('#unlock-secret').fill(password);
          await page.getByRole('button', { name: 'Unlock', exact: true }).click();
          await page
            .locator('.chain-tabs')
            .getByRole('button', { name: 'Bitcoin', exact: true })
            .click();
          await balance.getByText('49.99949 BTC', { exact: true }).waitFor();
          await page.getByRole('button', { name: 'Network settings', exact: true }).click();
          await settings.locator('#bitcoin-backend:enabled').waitFor();
          await settings.getByRole('button', { name: 'Remove server', exact: true }).click();
          const remaining = await page.evaluate(async () => ({
            local:
              (await chrome.storage.local.get('zebgen:bitcoin:core:regtest'))[
                'zebgen:bitcoin:core:regtest'
              ] !== undefined,
          }));
          assert.deepEqual(remaining, { local: false });
          assert.deepEqual(errors, []);
          check.diagnostic(
            'Real extension-to-Core confirmed UTXO lookup found exactly 50 BTC before any node wallet/import/history scan. A locally signed pending payment and its fee appeared without recovery, disappeared after confirmation, and pending-only refresh did not rescan UTXOs. No automatic Core mempool/UTXO polling. Optional historical recovery, watch-only descriptors, reload, credential custody and disconnect passed. No native messaging or public requests.',
          );
        },
        'watchonly',
      );
    } finally {
      await context?.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  'built Bitcoin mnemonic UI preserves custody, isolation, backup and restart behavior',
  { timeout: 90000 },
  async (check) => {
    const extension = resolve(
      process.env.ZEBGEN_TEST_CHROME_EXTENSION ?? '.output-bitcoin-wallet-ui/chrome-mv3',
    );
    const directory = await mkdtemp(join(tmpdir(), 'zebgen-bitcoin-wallet-ui-'));
    let context;
    let dashboard;
    let balanceNode;
    let coreNode;
    const errors = [];
    const nodeErrors = [];
    async function launch() {
      context = await chromium.launchPersistentContext(join(directory, 'profile'), {
        channel: 'chromium',
        headless: true,
        ignoreDefaultArgs: ['--disable-extensions'],
        args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
      });
      context.setDefaultTimeout(15000);
      context.on('console', (message) => {
        if (
          message.type() === 'error' &&
          /Unable to (connect Bitcoin node|refresh Bitcoin balance|save Bitcoin network settings)/.test(
            message.text(),
          )
        )
          nodeErrors.push(message.text());
      });
      await context.route(/^https?:\/\//, (route) => route.abort());
      const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
      dashboard = `chrome-extension://${new URL(worker.url()).host}/dashboard.html`;
      const page = await context.newPage();
      page.on('pageerror', (error) => errors.push(error.stack ?? error.message));
      await page.goto(dashboard);
      return page;
    }
    async function unlock(page) {
      await page.locator('#unlock-secret').fill(password);
      await page.getByRole('button', { name: 'Unlock', exact: true }).click();
      await page
        .locator('.chain-tabs')
        .getByRole('button', { name: 'Bitcoin', exact: true })
        .click();
    }
    async function address(page, expected) {
      await page.getByText(expected, { exact: true }).waitFor();
      assert.equal(
        await page.locator('.bitcoin-wallet .address-row .address').textContent(),
        expected,
      );
      const selected = await page.locator('#bitcoin-wallet-selector option:checked').textContent();
      const badge = await page.locator('.bitcoin-wallet .net-badge').textContent();
      const label = selected.includes('Regtest')
        ? 'Local Regtest'
        : selected.includes('Mainnet')
          ? 'Mainnet'
          : selected.includes('Testnet4')
            ? 'Testnet4'
            : 'Signet';
      assert.equal(badge.trim(), label);
      assert.equal(await page.locator('.bitcoin-wallet button.net-badge').count(), 0);
      assert.equal(
        await page.locator('.bitcoin-wallet .address-details').getAttribute('open'),
        null,
      );
      await page.locator('.bitcoin-wallet .address-details summary').click();
      await page
        .locator('.bitcoin-wallet .address-details')
        .getByText(`Network: ${label === 'Local Regtest' ? 'Regtest' : label}`, { exact: true })
        .waitFor();
      await page.locator('.bitcoin-wallet .address-details summary').click();
    }
    async function storage(page) {
      return page.evaluate(async () => {
        const read = (name, stores) =>
          new Promise((accept, reject) => {
            const request = indexedDB.open(name);
            request.onerror = () => reject(request.error);
            request.onsuccess = async () => {
              const db = request.result;
              try {
                const result = {};
                for (const store of stores)
                  result[store] = await new Promise((resolve, reject) => {
                    const query = db.transaction(store).objectStore(store).getAll();
                    query.onsuccess = () => resolve(query.result);
                    query.onerror = () => reject(query.error);
                  });
                accept(result);
              } catch (error) {
                reject(error);
              } finally {
                db.close();
              }
            };
          });
        const bitcoin = await read('zebgen-bitcoin-wallet', ['wallets', 'settings']);
        const other = await read('zebgen-wallet', ['seeds', 'moneroKeys', 'app']);
        return {
          bitcoinCount: bitcoin.wallets.length,
          activeBitcoin: bitcoin.settings[0],
          encryptedOnly: bitcoin.wallets.every(
            (record) =>
              record.encryptedSeed.byteLength > 0 &&
              !('mnemonic' in record) &&
              !('passphrase' in record),
          ),
          algoCount: other.seeds.length,
          moneroCount: other.moneroKeys.length,
          activeAlgo: other.app[0].activeSeedId,
          activeMonero: other.app[0].activeMoneroKeyId ?? null,
        };
      });
    }
    async function layout(page, name) {
      for (const width of [320, 390, 1180]) {
        await page.setViewportSize({ width, height: 900 });
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          true,
          `${name} overflow at ${width}px`,
        );
        assert.equal(
          await page
            .locator('.bitcoin-wallet button:visible, .bitcoin-network-settings button:visible')
            .evaluateAll((buttons) =>
              buttons.every((button) => button.scrollWidth <= button.clientWidth + 1),
            ),
          true,
          `${name} button text overflow at ${width}px`,
        );
        await page.screenshot({
          path: join(tmpdir(), `zebgen-bitcoin-${name}-${width}.png`),
          fullPage: true,
        });
      }
    }
    try {
      let page = await launch();
      await page.locator('#setup-secret').fill(password);
      await page.locator('#setup-secret-confirm').fill(password);
      await page.getByRole('button', { name: 'Set Wallet Lock', exact: true }).click();
      await page
        .locator('.chain-tabs')
        .getByRole('button', { name: 'Bitcoin', exact: true })
        .click();
      await page.getByRole('heading', { name: 'Add Bitcoin address?', exact: true }).waitFor();
      const rail = page.getByRole('navigation', { name: 'Wallet navigation', exact: true });
      assert.equal(
        await rail.getByRole('group', { name: 'Chains', exact: true }).getByRole('button').count(),
        3,
      );
      assert.equal(
        await rail
          .getByRole('group', { name: 'Applications', exact: true })
          .getByRole('button')
          .count(),
        1,
      );
      for (const width of [320, 390, 1180]) {
        await page.setViewportSize({ width, height: 900 });
        const boxes = await rail.getByRole('button').evaluateAll((buttons) =>
          buttons.map((button) => {
            const { x, y, width, height } = button.getBoundingClientRect();
            return { x, y, width, height };
          }),
        );
        const content = await page.locator('.wallet-content').boundingBox();
        boxes.forEach((box, index) => {
          assert.equal(box.width, 44);
          assert.equal(box.height, 44);
          assert.ok(box.x + box.width < content.x);
          if (index) {
            assert.equal(box.x, boxes[0].x);
            assert.ok(box.y > boxes[index - 1].y + boxes[index - 1].height);
          }
        });
        for (const name of ['Algorand', 'Monero', 'Bitcoin', 'LeakSwap']) {
          const button = rail.getByRole('button', { name, exact: true });
          await page.getByRole('heading', { name: 'Zebgen Wallet', exact: true }).click();
          await page.mouse.move(width - 1, 880);
          assert.equal(await button.getByRole('tooltip').isVisible(), false);
          const before = await button.boundingBox();
          await button.hover();
          await button.getByRole('tooltip').waitFor();
          assert.equal(await button.getByRole('tooltip').textContent(), name);
          assert.deepEqual(await button.boundingBox(), before);
          await page.getByRole('heading', { name: 'Zebgen Wallet', exact: true }).click();
          await button.focus();
          await page.keyboard.press('Shift+Tab');
          await page.keyboard.press('Tab');
          assert.equal(
            await button.evaluate((element) => document.activeElement === element),
            true,
          );
          await button.getByRole('tooltip').waitFor();
        }
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          true,
        );
        await page.screenshot({
          path: join(tmpdir(), `zebgen-navigation-rail-${width}.png`),
          fullPage: true,
        });
      }
      await rail.getByRole('button', { name: 'LeakSwap', exact: true }).click();
      assert.equal(
        await rail
          .getByRole('button', { name: 'LeakSwap', exact: true })
          .getAttribute('aria-pressed'),
        'true',
      );
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      const logo = rail.getByRole('button', { name: 'LeakSwap', exact: true }).locator('img');
      const logoMotion = await logo.evaluate(async (image) => {
        await image.decode();
        const [animation] = image.getAnimations();
        await animation.ready;
        const running = animation.playState;
        animation.pause();
        animation.currentTime = 0;
        const start = getComputedStyle(image).transform;
        animation.currentTime = 1250;
        const turned = getComputedStyle(image).transform;
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 32;
        const context = canvas.getContext('2d');
        context.drawImage(image, 0, 0, 32, 32);
        const pixels = context.getImageData(0, 0, 32, 32).data;
        let red = 0;
        for (let index = 0; index < pixels.length; index += 4)
          if (
            pixels[index] > 170 &&
            pixels[index + 1] < 85 &&
            pixels[index + 2] < 85 &&
            pixels[index + 3] > 0
          )
            red++;
        return { running, duration: animation.effect.getTiming().duration, start, turned, red };
      });
      assert.equal(logoMotion.running, 'running');
      assert.equal(logoMotion.duration, 5000);
      assert.equal(
        await logo.evaluate((image) => getComputedStyle(image.parentElement).backgroundColor),
        'rgb(0, 0, 0)',
      );
      assert.notEqual(logoMotion.start, logoMotion.turned);
      assert.ok(logoMotion.red > 0);
      await page.getByRole('heading', { name: 'LeakSwap', exact: true }).click();
      await page.mouse.move(1100, 800);
      assert.equal(
        await logo.evaluate((image) => getComputedStyle(image.parentElement).borderTopColor),
        'rgb(255, 255, 255)',
      );
      await rail.getByRole('button', { name: 'Bitcoin', exact: true }).click();
      await page.mouse.move(1100, 800);
      assert.equal(
        await logo.evaluate((image) => getComputedStyle(image.parentElement).borderTopColor),
        'rgba(0, 0, 0, 0)',
      );
      await rail.getByRole('button', { name: 'LeakSwap', exact: true }).click();
      const pair = page.getByRole('img', {
        name: 'ALGO or USDC swaps with XMR or BTC',
        exact: true,
      });
      await pair.waitFor();
      await pair
        .locator('img')
        .evaluateAll((images) => Promise.all(images.map((image) => image.decode())));
      assert.equal(await pair.locator('img').count(), 4);
      const animationCount = await pair.evaluate(async (element) => {
        const animations = element.getAnimations({ subtree: true });
        await Promise.all(animations.map((animation) => animation.ready));
        const running = animations.every((animation) => animation.playState === 'running');
        animations.forEach((animation) => {
          animation.pause();
          animation.currentTime = 0;
        });
        return { count: animations.length, running };
      });
      assert.deepEqual(animationCount, { count: 4, running: true });
      for (const width of [320, 390, 1180]) {
        await page.setViewportSize({ width, height: 900 });
        const initialBox = await pair.boundingBox();
        for (const [time, labels] of [
          [0, ['Algorand', 'Monero']],
          [4500, ['USDC', 'Monero']],
          [7000, ['USDC', 'Bitcoin']],
          [9000, ['Algorand', 'Bitcoin']],
        ]) {
          await pair.evaluate(
            (element, time) =>
              element.getAnimations({ subtree: true }).forEach((animation) => {
                animation.currentTime = time;
              }),
            time,
          );
          const visible = await pair
            .locator('.swap-pair-token')
            .evaluateAll((tokens) =>
              tokens
                .filter((token) => Number(getComputedStyle(token).opacity) > 0.99)
                .map((token) => token.querySelector('strong').textContent),
            );
          assert.deepEqual(visible, labels);
          assert.deepEqual(await pair.boundingBox(), initialBox);
          assert.equal(
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
            true,
          );
          await page.screenshot({
            path: join(tmpdir(), `zebgen-leakswap-animation-${width}-${time}.png`),
            fullPage: true,
          });
        }
      }
      await page.emulateMedia({ reducedMotion: 'reduce' });
      assert.equal(
        await pair.evaluate((element) => element.getAnimations({ subtree: true }).length),
        0,
      );
      assert.equal(await logo.evaluate((image) => image.getAnimations().length), 0);
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await rail.getByRole('button', { name: 'Bitcoin', exact: true }).click();
      await page.getByRole('heading', { name: 'Add Bitcoin address?', exact: true }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Connect', exact: true }).count(), 0);
      await page.getByRole('button', { name: 'Network settings', exact: true }).click();
      const initialSettings = page.getByRole('region', { name: 'Bitcoin Network', exact: true });
      await initialSettings.locator('#bitcoin-node-endpoint:enabled').waitFor();
      assert.equal(
        await initialSettings.locator('#bitcoin-node-endpoint').inputValue(),
        'https://mempool.space/signet/api',
      );
      assert.equal(
        await initialSettings.locator('#bitcoin-backend option[value="core"]').isDisabled(),
        true,
      );
      await initialSettings.getByRole('button', { name: 'Mainnet', exact: true }).click();
      await initialSettings.locator('#bitcoin-node-endpoint:enabled').waitFor();
      assert.equal(
        await initialSettings.locator('#bitcoin-node-endpoint').inputValue(),
        'https://mempool.space/api',
      );
      await initialSettings.locator('#bitcoin-backend').selectOption('core');
      assert.equal(await initialSettings.locator('#bitcoin-node-endpoint').count(), 0);
      assert.equal(await initialSettings.locator('#bitcoin-core-username').inputValue(), '');
      assert.equal(await initialSettings.locator('#bitcoin-core-password').inputValue(), '');
      await initialSettings.locator('#bitcoin-core-endpoint').fill('https://core.fixture.invalid');
      await initialSettings.locator('#bitcoin-core-username').fill('fixture');
      await initialSettings.locator('#bitcoin-core-password').fill('fixture-only');
      await page.evaluate(() => {
        const original = chrome.permissions.request;
        globalThis.restoreCorePermissionRequest = () => {
          chrome.permissions.request = original;
        };
        chrome.permissions.request = async () => false;
      });
      await initialSettings.getByRole('button', { name: 'Save and test', exact: true }).click();
      await initialSettings.getByRole('alert').filter({ hasText: 'was declined' }).waitFor();
      assert.equal(
        await page.evaluate(
          async () =>
            (await chrome.storage.local.get('zebgen:bitcoin:backend:mainnet'))[
              'zebgen:bitcoin:backend:mainnet'
            ],
        ),
        undefined,
      );
      await page.evaluate(() => {
        globalThis.restoreCorePermissionRequest();
        delete globalThis.restoreCorePermissionRequest;
      });
      await initialSettings.locator('#bitcoin-backend').selectOption('esplora');
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      await page.getByRole('heading', { name: 'Add Bitcoin address?', exact: true }).waitFor();
      await page.getByRole('button', { name: 'Generate mnemonic', exact: true }).click();
      await page.locator('#bitcoin-network').selectOption('regtest');
      await page.locator('#bitcoin-passphrase').fill('fixture-backup-passphrase');
      await page.locator('#bitcoin-passphrase-confirm').fill('different');
      await page.getByRole('button', { name: 'Continue', exact: true }).click();
      await page
        .getByRole('alert')
        .filter({ hasText: 'BIP39 passphrases do not match.' })
        .waitFor();
      await page.locator('#bitcoin-passphrase-confirm').fill('fixture-backup-passphrase');
      const readWords = () =>
        page
          .locator('[aria-label="Generated Bitcoin mnemonic"] .seed-word > span:last-child')
          .allTextContents();
      const originalMnemonic = (await readWords()).join(' ');
      await page.getByRole('button', { name: 'Regenerate mnemonic', exact: true }).click();
      const words = await readWords();
      assert.notEqual(words.join(' '), originalMnemonic);
      assert.equal(words.length, 24);
      const generatedAddress = deriveBitcoinWalletAddress(words.join(' '), {
        network: 'regtest',
        account: 0,
        passphrase: 'fixture-backup-passphrase',
      }).address;
      await layout(page, 'generated-mnemonic');
      await page.getByRole('button', { name: 'Continue', exact: true }).click();
      assert.equal(await page.locator('[aria-label="Generated Bitcoin mnemonic"]').count(), 0);
      for (const position of [3, 12, 24])
        await page.locator(`#bitcoin-backup-word-${position}`).fill('wrong');
      await page.getByRole('button', { name: 'Create wallet', exact: true }).click();
      await page.getByRole('alert').filter({ hasText: 'Backup words do not match.' }).waitFor();
      assert.equal((await storage(page)).bitcoinCount, 0);
      for (const position of [3, 12, 24])
        await page.locator(`#bitcoin-backup-word-${position}`).fill(words[position - 1]);
      await page.getByRole('button', { name: 'Create wallet', exact: true }).click();
      await address(page, generatedAddress);
      await page.getByRole('button', { name: 'Recovery phrase', exact: true }).click();
      await page.locator('#bitcoin-reveal-secret').fill('wrong-password');
      await page.getByRole('button', { name: 'Reveal', exact: true }).click();
      await page.getByRole('alert').filter({ hasText: 'Invalid wallet password' }).waitFor();
      assert.equal(await page.locator('[aria-label="Bitcoin recovery phrase"]').count(), 0);
      await page.clock.install();
      await page.locator('#bitcoin-reveal-secret').fill(password);
      await page.getByRole('button', { name: 'Reveal', exact: true }).click();
      await page.locator('[aria-label="Bitcoin recovery phrase"]').waitFor();
      assert.equal(
        await page.locator('.bitcoin-passphrase span').textContent(),
        'fixture-backup-passphrase',
      );
      const downloaded = page.waitForEvent('download');
      await page.getByRole('button', { name: 'Recovery metadata', exact: true }).click();
      const download = await downloaded;
      const stream = await download.createReadStream();
      const chunks = [];
      for await (const chunk of stream) chunks.push(chunk);
      const metadataFile = JSON.parse(Buffer.concat(chunks));
      assert.equal(metadataFile.kind, 'zebgen-bitcoin-recovery');
      assert.equal(metadataFile.network, 'regtest');
      assert.equal(metadataFile.address, generatedAddress);
      assert.equal(metadataFile.recovery.origin, 'generated');
      assert.equal(metadataFile.recovery.birth, null);
      assert.equal(metadataFile.mnemonic, undefined);
      assert.equal(metadataFile.passphrase, undefined);
      assert.ok(!JSON.stringify(metadataFile).includes('fixture-backup-passphrase'));
      await page.clock.runFor(30_001);
      await address(page, generatedAddress);
      assert.equal(await page.locator('[aria-label="Bitcoin recovery phrase"]').count(), 0);
      await page.getByRole('button', { name: 'Add wallet', exact: true }).click();
      await page.getByRole('button', { name: 'Import mnemonic', exact: true }).click();
      await page.locator('#bitcoin-mnemonic').fill('invalid phrase');
      assert.equal(
        await page.getByRole('button', { name: 'Import wallet', exact: true }).isDisabled(),
        true,
      );
      await page.locator('#bitcoin-network').selectOption('mainnet');
      await page.locator('#bitcoin-mnemonic').fill(mnemonic);
      await layout(page, 'import-mnemonic');
      await page.getByRole('button', { name: 'Import wallet', exact: true }).click();
      const knownAddress = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu';
      await address(page, knownAddress);
      const before = await storage(page);
      assert.deepEqual(before, {
        bitcoinCount: 2,
        activeBitcoin: 2,
        encryptedOnly: true,
        algoCount: 0,
        moneroCount: 0,
        activeAlgo: null,
        activeMonero: null,
      });
      await page.getByRole('button', { name: 'Add wallet', exact: true }).click();
      await page.getByRole('button', { name: 'Import mnemonic', exact: true }).click();
      await page.locator('#bitcoin-network').selectOption('mainnet');
      await page.locator('#bitcoin-mnemonic').fill(mnemonic);
      await page.getByRole('button', { name: 'Import wallet', exact: true }).click();
      await page.getByRole('alert').filter({ hasText: 'already been imported' }).waitFor();
      assert.deepEqual(await storage(page), before);
      await page.locator('#bitcoin-account').fill('2');
      await page.evaluate(() => {
        const original = IDBObjectStore.prototype.put;
        globalThis.restoreBitcoinPut = () => {
          IDBObjectStore.prototype.put = original;
        };
        IDBObjectStore.prototype.put = function (...args) {
          if (this.transaction.db.name === 'zebgen-bitcoin-wallet' && this.name === 'settings')
            throw new Error('Fixture storage failure.');
          return original.apply(this, args);
        };
      });
      await page.getByRole('button', { name: 'Import wallet', exact: true }).click();
      await page.getByRole('alert').filter({ hasText: 'Fixture storage failure.' }).waitFor();
      await page.evaluate(() => {
        globalThis.restoreBitcoinPut();
        delete globalThis.restoreBitcoinPut;
      });
      assert.deepEqual(await storage(page), before);
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      await page.locator('#bitcoin-wallet-selector').selectOption('1');
      await address(page, generatedAddress);
      await page.locator('#bitcoin-wallet-selector').selectOption('2');
      await address(page, knownAddress);
      await layout(page, 'wallet');
      await context.close();
      page = await launch();
      await unlock(page);
      await address(page, knownAddress);
      assert.deepEqual(await storage(page), before);
      await page.locator('#bitcoin-wallet-selector').selectOption('1');
      await address(page, generatedAddress);
      await page.getByRole('button', { name: 'Recovery phrase', exact: true }).click();
      await page.locator('#bitcoin-reveal-secret').fill(password);
      await page.getByRole('button', { name: 'Reveal', exact: true }).click();
      await page.locator('[aria-label="Bitcoin recovery phrase"]').waitFor();
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
        document.dispatchEvent(new Event('visibilitychange'));
        delete document.visibilityState;
      });
      await address(page, generatedAddress);
      assert.equal(await page.locator('[aria-label="Bitcoin recovery phrase"]').count(), 0);
      await page.getByRole('button', { name: 'Recovery phrase', exact: true }).click();
      await page.evaluate(() => {
        const prototype = Object.getPrototypeOf(crypto.subtle);
        const original = prototype.decrypt;
        let intercepted = false;
        globalThis.restoreBitcoinDecrypt = () => {
          prototype.decrypt = original;
        };
        prototype.decrypt = function (...args) {
          if (intercepted) return original.apply(this, args);
          intercepted = true;
          return new Promise((accept, reject) => {
            globalThis.releaseBitcoinDecrypt = () => {
              original
                .apply(this, args)
                .then(accept, reject)
                .finally(() => {
                  globalThis.bitcoinDecryptFinished = true;
                });
            };
          });
        };
      });
      await page.locator('#bitcoin-reveal-secret').fill(password);
      await page.getByRole('button', { name: 'Reveal', exact: true }).click();
      await page.waitForFunction(() => typeof globalThis.releaseBitcoinDecrypt === 'function');
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
        document.dispatchEvent(new Event('visibilitychange'));
        delete document.visibilityState;
        document.dispatchEvent(new Event('visibilitychange'));
        globalThis.releaseBitcoinDecrypt();
      });
      await page.waitForFunction(() => globalThis.bitcoinDecryptFinished === true);
      await page.locator('.bitcoin-wallet[aria-busy="false"]').waitFor();
      await page.evaluate(() => {
        globalThis.restoreBitcoinDecrypt();
        delete globalThis.restoreBitcoinDecrypt;
        delete globalThis.releaseBitcoinDecrypt;
        delete globalThis.bitcoinDecryptFinished;
      });
      await page.getByRole('button', { name: 'Recovery phrase', exact: true }).click();
      await page.locator('#bitcoin-reveal-secret').waitFor();
      assert.equal(await page.locator('[aria-label="Bitcoin recovery phrase"]').count(), 0);
      const popup = await context.newPage();
      await popup.clock.install();
      await popup.setViewportSize({ width: 390, height: 700 });
      await popup.goto(dashboard.replace('dashboard.html', 'popup.html'));
      await unlock(popup);
      await address(popup, generatedAddress);
      assert.equal(
        await popup.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
      );
      await popup.screenshot({
        path: join(tmpdir(), 'zebgen-bitcoin-wallet-popup.png'),
        fullPage: true,
      });
      const testAddress = deriveBitcoinWalletAddress(mnemonic, {
        network: 'signet',
        account: 0,
      }).address;
      assert.equal(
        testAddress,
        deriveBitcoinWalletAddress(mnemonic, { network: 'testnet4', account: 0 }).address,
      );
      for (const [network, label] of [
        ['signet', 'Signet'],
        ['testnet4', 'Testnet4'],
      ]) {
        await popup.getByRole('button', { name: 'Add wallet', exact: true }).click();
        await popup.getByRole('button', { name: 'Import mnemonic', exact: true }).click();
        await popup.locator('#bitcoin-network').selectOption(network);
        await popup.locator('#bitcoin-mnemonic').fill(mnemonic);
        await popup.getByRole('button', { name: 'Import wallet', exact: true }).click();
        await popup
          .locator('.bitcoin-wallet .address-row .address')
          .filter({ hasText: testAddress })
          .waitFor();
        await popup.locator('.bitcoin-wallet .net-badge').filter({ hasText: label }).waitFor();
      }
      assert.equal((await storage(popup)).bitcoinCount, 4);
      for (const [id, label] of [
        ['3', 'Signet'],
        ['4', 'Testnet4'],
      ]) {
        await popup.locator('#bitcoin-wallet-selector').selectOption(id);
        await popup.locator('.bitcoin-wallet .net-badge').filter({ hasText: label }).waitFor();
        assert.equal(
          await popup.locator('.bitcoin-wallet .address-row .address').textContent(),
          testAddress,
        );
      }
      const nodeCalls = [];
      const modes = {
        regtest: { confirmed: 0, pending: 0 },
        mainnet: { confirmed: 1, pending: 0 },
        signet: { confirmed: 100_000_000, pending: -25_000_000 },
        testnet4: { confirmed: 200_000_000, pending: 50_000_000 },
      };
      let holdSignet = false,
        heldSignet,
        releaseSignet;
      balanceNode = createServer((request, response) => {
        nodeCalls.push({ method: request.method, path: request.url });
        const [, network, ...rest] = request.url.split('/');
        const path = rest.join('/');
        if (request.method !== 'GET') {
          response.writeHead(405);
          response.end();
          return;
        }
        if (path === 'block-height/0') {
          response.end(
            network === 'wrong' ? BITCOIN_GENESIS_HASHES.mainnet : BITCOIN_GENESIS_HASHES[network],
          );
          return;
        }
        if (!modes[network] || !path.startsWith('address/')) {
          response.writeHead(404);
          response.end();
          return;
        }
        const mode = modes[network];
        if (mode.fail) {
          response.writeHead(typeof mode.fail === 'number' ? mode.fail : 503);
          response.end('Fixture node unavailable');
          return;
        }
        if (path.endsWith('/txs/mempool')) {
          const address = decodeURIComponent(path.split('/')[1]);
          const script = Buffer.from(
            OutScript.encode(
              Address(
                bitcoinNetwork({
                  network,
                  genesisHash: BITCOIN_GENESIS_HASHES[network],
                  signetChallenge: '',
                }),
              ).decode(address),
            ),
          ).toString('hex');
          const foreign = '0014' + '99'.repeat(20);
          response.setHeader('Content-Type', 'application/json');
          response.end(
            JSON.stringify(
              mode.pending === 0
                ? []
                : [
                    {
                      txid: '77'.repeat(32),
                      status: { confirmed: false },
                      fee: 1000,
                      vin: [
                        {
                          txid: '88'.repeat(32),
                          vout: 0,
                          is_coinbase: false,
                          prevout: {
                            scriptpubkey: mode.pending > 0 ? foreign : script,
                            value: Math.abs(mode.pending) + (mode.pending > 0 ? 1000 : 0),
                          },
                        },
                      ],
                      vout: [
                        {
                          scriptpubkey: mode.pending > 0 ? script : foreign,
                          value: Math.abs(mode.pending) - (mode.pending < 0 ? 1000 : 0),
                        },
                      ],
                    },
                  ],
            ),
          );
          return;
        }
        const stats = (amount) => ({
          funded_txo_count: 1,
          spent_txo_count: 1,
          tx_count: 2,
          funded_txo_sum: Math.max(amount, 0),
          spent_txo_sum: Math.max(-amount, 0),
        });
        const body = JSON.stringify({
          address: decodeURIComponent(path.slice('address/'.length)),
          chain_stats: stats(mode.confirmed),
          mempool_stats: stats(mode.pending),
        });
        response.setHeader('Content-Type', 'application/json');
        if (network === 'signet' && holdSignet) {
          holdSignet = false;
          releaseSignet = () => response.end(body);
          heldSignet();
        } else response.end(body);
      });
      await new Promise((resolve) => balanceNode.listen(0, '127.0.0.1', resolve));
      const origin = `http://127.0.0.1:${balanceNode.address().port}`;
      await context.route(`${origin}/**`, (route) => route.continue());
      const balance = popup.getByRole('status', { name: 'Bitcoin balance', exact: true });
      const connection = popup.getByRole('region', { name: 'Bitcoin Network', exact: true });
      for (const [id, network, expected, defaultEndpoint] of [
        ['1', 'regtest', '0 BTC', ''],
        ['2', 'mainnet', '0.00000001 BTC', 'https://mempool.space/api'],
        ['3', 'signet', '0.75 BTC', 'https://mempool.space/signet/api'],
        ['4', 'testnet4', '2.5 BTC', 'https://mempool.space/testnet4/api'],
      ]) {
        await popup.locator('#bitcoin-wallet-selector').selectOption(id);
        await popup
          .locator('.bitcoin-wallet .net-badge')
          .filter({
            hasText:
              network === 'regtest'
                ? 'Local Regtest'
                : network === 'mainnet'
                  ? 'Mainnet'
                  : network === 'signet'
                    ? 'Signet'
                    : 'Testnet4',
          })
          .waitFor();
        assert.equal(await balance.count(), 1);
        await balance.getByText('No server configured', { exact: true }).waitFor();
        assert.equal(await balance.getByText('0 BTC', { exact: true }).count(), 0);
        await popup.getByRole('button', { name: 'Network settings', exact: true }).click();
        await connection.waitFor();
        await connection.locator('#bitcoin-node-endpoint:enabled').waitFor();
        assert.equal(await popup.locator('#bitcoin-node-endpoint').inputValue(), defaultEndpoint);
        assert.equal(await popup.locator('#bitcoin-wallet-selector').count(), 0);
        assert.equal(
          await connection.locator('button[aria-pressed="true"]').textContent(),
          network === 'regtest'
            ? 'Local Regtest'
            : network === 'mainnet'
              ? 'Mainnet'
              : network === 'signet'
                ? 'Signet'
                : 'Testnet4',
        );
        if (network === 'signet') {
          await popup.evaluate(() => {
            const original = chrome.permissions.request;
            globalThis.restoreBitcoinPermissionRequest = () => {
              chrome.permissions.request = original;
            };
            chrome.permissions.request = async () => false;
          });
          await connection.getByRole('button', { name: 'Save and test', exact: true }).click();
          await connection.getByRole('alert').filter({ hasText: 'was declined' }).waitFor();
          await popup.evaluate(() => {
            globalThis.restoreBitcoinPermissionRequest();
            delete globalThis.restoreBitcoinPermissionRequest;
          });
          await popup.locator('#bitcoin-node-endpoint').fill(`${origin}/wrong`);
          await connection.getByRole('button', { name: 'Save and test', exact: true }).click();
          await connection.getByRole('alert').filter({ hasText: 'genesis' }).waitFor();
          assert.equal(
            await popup.evaluate(
              async () =>
                (await chrome.storage.local.get('zebgen:bitcoin:connection:signet'))[
                  'zebgen:bitcoin:connection:signet'
                ],
            ),
            undefined,
          );
          assert.equal(
            nodeCalls.some((call) => call.path.startsWith('/wrong/address/')),
            false,
          );
        }
        await popup.locator('#bitcoin-node-endpoint').fill(`${origin}/${network}`);
        await layout(popup, `connection-${network}`);
        await connection.getByRole('button', { name: 'Save and test', exact: true }).click();
        try {
          await connection.locator('.probe-ok').waitFor();
        } catch (failure) {
          check.diagnostic(
            JSON.stringify({
              network,
              connection: await connection.textContent(),
              nodeCalls,
              nodeErrors,
            }),
          );
          throw failure;
        }
        await popup.getByRole('button', { name: 'Back', exact: true }).click();
        await connection.waitFor({ state: 'detached' });
        await balance.getByText(expected, { exact: true }).waitFor();
        const pending = popup.getByRole('region', {
          name: 'Bitcoin pending transactions',
          exact: true,
        });
        await pending
          .getByText(
            network === 'signet'
              ? '-0.25 BTC'
              : network === 'testnet4'
                ? '+0.5 BTC'
                : 'No pending transactions observed.',
            { exact: true },
          )
          .waitFor();
        assert.equal(await popup.getByRole('button', { name: 'Connect', exact: true }).count(), 0);
        await layout(popup, `balance-${network}`);
      }
      assert.ok((await balance.textContent()).includes('Pending: 0.5 BTC'));
      await popup.getByRole('button', { name: 'Network settings', exact: true }).click();
      await connection.locator('#bitcoin-node-endpoint:enabled').waitFor();
      await connection.getByRole('button', { name: 'Mainnet', exact: true }).click();
      await connection.locator('#bitcoin-node-endpoint:enabled').waitFor();
      assert.equal(await popup.locator('#bitcoin-node-endpoint').inputValue(), `${origin}/mainnet`);
      await connection.getByRole('button', { name: 'Mainnet', exact: true }).click();
      assert.equal(await popup.locator('#bitcoin-node-endpoint').isEnabled(), true);
      await connection.getByRole('button', { name: 'Testnet4', exact: true }).click();
      await connection.locator('#bitcoin-node-endpoint:enabled').waitFor();
      assert.equal(
        await popup.locator('#bitcoin-node-endpoint').inputValue(),
        `${origin}/testnet4`,
      );
      await popup.getByRole('button', { name: 'Back', exact: true }).click();
      await balance.getByText('2.5 BTC', { exact: true }).waitFor();
      await popup.locator('.bitcoin-wallet .net-badge').filter({ hasText: 'Testnet4' }).waitFor();
      modes.signet.fail = true;
      await popup.locator('#bitcoin-wallet-selector').selectOption('3');
      await balance.getByText('Unavailable', { exact: true }).waitFor();
      await popup
        .getByRole('alert', { name: 'Bitcoin node error' })
        .filter({ hasText: 'Server unavailable (HTTP 503)' })
        .waitFor();
      assert.equal(await balance.locator('.balance-amount').count(), 0);
      modes.signet.fail = false;
      await popup.getByRole('button', { name: 'Refresh Bitcoin balance', exact: true }).click();
      await balance.getByText('0.75 BTC', { exact: true }).waitFor();
      assert.ok((await balance.textContent()).includes('Pending: -0.25 BTC'));
      modes.signet.fail = 403;
      await popup.getByRole('button', { name: 'Refresh Bitcoin balance', exact: true }).click();
      await popup
        .getByRole('alert', { name: 'Bitcoin node error' })
        .filter({ hasText: 'Server denied access (HTTP 403)' })
        .waitFor();
      await balance.getByText('0.75 BTC', { exact: true }).waitFor();
      await balance.getByText(/Last verified balance.*out of date/).waitFor();
      assert.ok((await balance.textContent()).includes('Pending: -0.25 BTC'));
      for (const width of [360, 1000]) {
        await popup.setViewportSize({ width, height: 800 });
        assert.ok(await popup.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await popup.screenshot({
          path: join(tmpdir(), `zebgen-bitcoin-node-outage-${width}.png`),
          fullPage: true,
        });
      }
      modes.signet.fail = false;
      await popup.getByRole('button', { name: 'Refresh Bitcoin balance', exact: true }).click();
      await popup.getByRole('alert', { name: 'Bitcoin node error' }).waitFor({ state: 'detached' });
      await balance.getByText('0.75 BTC', { exact: true }).waitFor();
      const held = new Promise((resolve) => {
        heldSignet = resolve;
      });
      holdSignet = true;
      await popup.getByRole('button', { name: 'Refresh Bitcoin balance', exact: true }).click();
      await held;
      await popup.locator('#bitcoin-wallet-selector').selectOption('4');
      await balance.getByText('2.5 BTC', { exact: true }).waitFor();
      releaseSignet();
      await popup.reload();
      await unlock(popup);
      await balance.getByText('2.5 BTC', { exact: true }).waitFor();
      modes.testnet4.confirmed = 250_000_000;
      await popup.clock.runFor(60_001);
      await balance.getByText('3 BTC', { exact: true }).waitFor();
      await popup.getByRole('button', { name: 'Network settings', exact: true }).click();
      await connection.locator('#bitcoin-node-endpoint:enabled').waitFor();
      assert.equal(
        await popup.locator('#bitcoin-node-endpoint').inputValue(),
        `${origin}/testnet4`,
      );
      await connection.getByRole('button', { name: 'Remove server', exact: true }).click();
      await connection.getByRole('button', { name: 'Save and test', exact: true }).waitFor();
      await popup.getByRole('button', { name: 'Back', exact: true }).click();
      await connection.waitFor({ state: 'detached' });
      await balance.getByText('No server configured', { exact: true }).waitFor();
      await popup
        .getByRole('button', { name: 'Open Bitcoin network settings', exact: true })
        .click();
      await connection.locator('#bitcoin-node-endpoint:enabled').waitFor();
      assert.equal(
        await connection
          .getByRole('button', { name: 'Testnet4', exact: true })
          .getAttribute('aria-pressed'),
        'true',
      );
      await popup.getByRole('button', { name: 'Back', exact: true }).click();
      await balance.getByText('No server configured', { exact: true }).waitFor();
      await popup.locator('#bitcoin-wallet-selector').selectOption('3');
      await balance.getByText('0.75 BTC', { exact: true }).waitFor();
      assert.ok(nodeCalls.every((call) => call.method === 'GET' && !call.path.includes('/tx/')));

      const publicDescriptors = deriveBitcoinPublicDescriptors(words.join(' '), {
        network: 'regtest',
        account: 0,
        passphrase: 'fixture-backup-passphrase',
      });
      const publicAccount = HDKey.fromExtendedKey(
        publicDescriptors.receiving.slice(5).split('/')[0],
        { public: 0x043587cf, private: 0x04358394 },
      );
      const coreCoins = [
        [0, 0, 0.25, 250],
        [1, 5, 0.5, 1],
      ].map(([branch, index, amount, confirmations]) => {
        const output = p2wpkh(
          publicAccount.deriveChild(branch).deriveChild(index).publicKey,
          bitcoinNetwork({
            network: 'regtest',
            genesisHash: BITCOIN_GENESIS_HASHES.regtest,
            signetChallenge: '',
          }),
        );
        return {
          branch,
          index,
          address: output.address,
          scriptPubKey: Buffer.from(output.script).toString('hex'),
          txid: String(branch + 3).repeat(64),
          vout: 0,
          amount,
          confirmations,
        };
      });
      const coreUiCalls = [];
      let wrongCoreGenesis = false;
      let pendingCoreLimit = false;
      let descriptors = [];
      const genesis = BITCOIN_GENESIS_HASHES.regtest;
      const coins = coreCoins;
      coreNode = createServer(async (request, response) => {
        if (
          request.headers.authorization !==
          `Basic ${Buffer.from('fixture:core-sealed-secret').toString('base64')}`
        ) {
          response.writeHead(401);
          response.end();
          return;
        }
        try {
          assert.equal(request.method, 'POST');
          const chunks = [];
          for await (const chunk of request) chunks.push(chunk);
          const message = JSON.parse(Buffer.concat(chunks).toString());
          const tip = '11'.repeat(32);
          coreUiCalls.push(message);
          let result;
          switch (message.method) {
            case 'getrawmempool':
              result = {
                txids: pendingCoreLimit ? Array.from({ length: 501 }, () => '77'.repeat(32)) : [],
                mempool_sequence: 1,
              };
              break;
            case 'scantxoutset': {
              const matched = coins.filter(
                (coin) => message.params[1][0] === `addr(${coin.address})`,
              );
              result = {
                success: true,
                height: 500,
                bestblock: tip,
                total_amount: matched.reduce((sum, coin) => sum + coin.amount, 0),
                unspents: matched.map((coin) => ({
                  ...coin,
                  height: 500 - coin.confirmations + 1,
                })),
              };
              break;
            }
            case 'getblockhash':
              result =
                message.params[0] === 0
                  ? wrongCoreGenesis
                    ? BITCOIN_GENESIS_HASHES.mainnet
                    : genesis
                  : message.params[0] === 500
                    ? tip
                    : '22'.repeat(32);
              break;
            case 'getblockchaininfo':
              result = {
                blocks: 500,
                headers: 500,
                bestblockhash: tip,
                initialblockdownload: false,
                pruned: false,
              };
              break;
            case 'getwalletinfo':
              result = {
                private_keys_enabled: false,
                descriptors: true,
                scanning: false,
                lastprocessedblock: { height: 500, hash: tip },
              };
              break;
            case 'createwallet':
              result = {};
              break;
            case 'getblockheader':
              result = { height: 500, time: 1700000000 };
              break;
            case 'getdescriptorinfo':
              result = {
                descriptor: `${message.params[0]}#aaaaaaaa`,
                hasprivatekeys: false,
                isrange: true,
                issolvable: true,
              };
              break;
            case 'listdescriptors':
              result = { descriptors };
              break;
            case 'importdescriptors':
              descriptors = message.params[0];
              result = [{ success: true }, { success: true }];
              break;
            case 'rescanblockchain':
              result = { start_height: message.params[0], stop_height: 500 };
              break;
            case 'getaddressinfo':
              const found = coins.find((coin) => coin.address === message.params[0]);
              result = found
                ? {
                    ismine: true,
                    solvable: true,
                    parent_desc: descriptors[found.branch].desc,
                    hdkeypath: `m/${found.branch}/${found.index}`,
                  }
                : { ismine: false };
              break;
            case 'listunspent':
              result = coins.map((coin) => ({
                ...coin,
                parent_descs: [descriptors[coin.branch].desc],
              }));
              break;
            case 'gettxout':
              const coin = coins.find((item) => item.txid === message.params[0]);
              result = {
                bestblock: tip,
                value: coin.amount,
                confirmations: coin.confirmations,
                coinbase: coin.branch === 1,
                scriptPubKey: { hex: coin.scriptPubKey },
              };
              break;
            case 'listsinceblock':
              result = {
                transactions:
                  message.params[0] === genesis
                    ? coins.map((coin) => ({
                        category: coin.branch === 1 ? 'immature' : 'receive',
                        address: coin.address,
                        confirmations: coin.confirmations,
                      }))
                    : [],
                lastblock: tip,
              };
              break;
            default:
              throw new Error(`Unexpected HTTP UI fixture method ${message.method}.`);
          }
          response.setHeader('Content-Type', 'application/json');
          response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
        } catch (error) {
          errors.push(error.stack ?? error.message);
          response.writeHead(500);
          response.end();
        }
      });
      await new Promise((resolve) => coreNode.listen(0, '127.0.0.1', resolve));
      const coreOrigin = `http://127.0.0.1:${coreNode.address().port}`;
      await context.route(`${coreOrigin}/**`, (route) => route.continue());
      await popup.getByRole('button', { name: 'Network settings', exact: true }).click();
      await connection.getByRole('button', { name: 'Local Regtest', exact: true }).click();
      await connection.locator('#bitcoin-backend:enabled').waitFor();
      await connection.locator('#bitcoin-backend').selectOption('core');
      await connection.locator('#bitcoin-core-endpoint').fill(coreOrigin);
      await connection.locator('#bitcoin-core-username').fill('fixture');
      await connection.locator('#bitcoin-core-password').fill('wrong');
      await connection.getByRole('button', { name: 'Save and test', exact: true }).click();
      await connection.getByText(/Bitcoin Core RPC authentication failed/).waitFor();
      await connection.locator('#bitcoin-core-password').fill('core-sealed-secret');
      wrongCoreGenesis = true;
      await connection.getByRole('button', { name: 'Save and test', exact: true }).click();
      await connection
        .getByText('Bitcoin Core genesis does not match the selected network.', { exact: true })
        .waitFor();
      wrongCoreGenesis = false;
      await connection.getByRole('button', { name: 'Save and test', exact: true }).click();
      await connection.getByRole('status').filter({ hasText: 'Server verified' }).waitFor();
      assert.equal(await connection.locator('#bitcoin-core-password').inputValue(), '');
      assert.deepEqual(
        await popup.evaluate(async () => ({
          onDisk: JSON.stringify(await chrome.storage.local.get(null)).includes(
            'core-sealed-secret',
          ),
          sealed: Object.keys(
            (await chrome.storage.local.get('zebgen:bitcoin:core:regtest'))[
              'zebgen:bitcoin:core:regtest'
            ].password,
          ).sort(),
          nativePermission:
            chrome.runtime.getManifest().optional_permissions?.includes('nativeMessaging') ?? false,
        })),
        { onDisk: false, sealed: ['ciphertext', 'iv', 'salt', 'version'], nativePermission: false },
      );
      await layout(popup, 'core-rpc-settings');
      await popup.getByRole('button', { name: 'Back', exact: true }).click();
      await popup.locator('#bitcoin-wallet-selector').selectOption('1');
      const recoveryMode = popup.locator('#bitcoin-recovery-start');
      await recoveryMode.waitFor();
      const corePending = popup.getByRole('region', {
        name: 'Bitcoin pending transactions',
        exact: true,
      });
      await corePending.getByText('No pending transactions observed.', { exact: true }).waitFor();
      await balance.getByText('0.25 BTC', { exact: true }).waitFor();
      const balanceScans = coreUiCalls.filter((call) => call.method === 'scantxoutset').length;
      pendingCoreLimit = true;
      await corePending
        .getByRole('button', { name: 'Refresh Bitcoin pending transactions', exact: true })
        .click();
      await corePending
        .getByRole('status')
        .filter({ hasText: 'Pending activity unavailable.' })
        .waitFor();
      assert.equal(
        await corePending.getByText('No pending transactions observed.', { exact: true }).count(),
        0,
      );
      assert.equal(await balance.getByText('0.25 BTC', { exact: true }).count(), 1);
      pendingCoreLimit = false;
      await corePending
        .getByRole('button', { name: 'Refresh Bitcoin pending transactions', exact: true })
        .click();
      await corePending.getByText('No pending transactions observed.', { exact: true }).waitFor();
      assert.equal(
        coreUiCalls.filter((call) => call.method === 'scantxoutset').length,
        balanceScans,
      );
      assert.equal(await recoveryMode.inputValue(), 'full');
      assert.equal(await recoveryMode.locator('option[value="birth"]').isDisabled(), true);
      await recoveryMode.selectOption('custom');
      await popup
        .getByText('Limited history: funds received before the starting height may be missing.', {
          exact: true,
        })
        .waitFor();
      await popup.locator('#bitcoin-recovery-height').fill('');
      await popup.getByRole('button', { name: 'Recover with Core', exact: true }).click();
      await popup
        .getByRole('alert')
        .filter({ hasText: 'Invalid recovery starting height' })
        .waitFor();
      assert.equal(
        coreUiCalls.some((call) => call.method === 'createwallet'),
        false,
      );
      await popup.locator('#bitcoin-recovery-height').fill('200');
      await popup.locator('#bitcoin-recovery-range').fill('2999');
      await popup.evaluate(() => window.dispatchEvent(new Event('focus')));
      assert.equal(await popup.locator('#bitcoin-recovery-range').inputValue(), '2999');
      for (const width of [320, 390, 1180]) {
        await popup.setViewportSize({ width, height: 900 });
        assert.equal(
          await popup.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          true,
        );
        await popup.screenshot({
          path: join(tmpdir(), `zebgen-core-recovery-${width}.png`),
          fullPage: true,
        });
      }
      await popup.getByRole('button', { name: 'Recover with Core', exact: true }).click();
      await popup
        .getByText('Limited history from block 200 · earlier funds may be missing.', {
          exact: true,
        })
        .waitFor();
      await balance.getByText('0.75 BTC', { exact: true }).waitFor();
      await balance
        .getByText('Recovered account · receiving/change 0–2999', { exact: true })
        .waitFor();
      await balance
        .getByText('Immature coinbase: 0.5 BTC · included in total, not spendable', { exact: true })
        .waitFor();
      await balance.getByText('Confirmed: 0.25 BTC · Pending: 0 BTC', { exact: true }).waitFor();
      assert.deepEqual(
        coreUiCalls.filter((call) => call.method === 'rescanblockchain').map((call) => call.params),
        [[200]],
      );
      assert.deepEqual(
        coreUiCalls
          .find((call) => call.method === 'importdescriptors')
          .params[0].map((entry) => entry.range),
        [
          [0, 2999],
          [0, 2999],
        ],
      );
      await popup.locator('#bitcoin-wallet-selector').selectOption('3');
      await balance.getByText('0.75 BTC', { exact: true }).waitFor();
      await popup.locator('#bitcoin-wallet-selector').selectOption('1');
      await popup
        .getByText('Limited history from block 200 · earlier funds may be missing.', {
          exact: true,
        })
        .waitFor();
      assert.equal(await recoveryMode.inputValue(), 'full');
      assert.equal(await popup.locator('#bitcoin-recovery-range').inputValue(), '2999');
      await popup.clock.runFor(60_001);
      await popup.getByRole('button', { name: 'Refresh Bitcoin balance', exact: true }).click();
      await popup
        .getByText('Limited history from block 200 · earlier funds may be missing.', {
          exact: true,
        })
        .waitFor();
      assert.equal(
        coreUiCalls.filter((call) =>
          ['importdescriptors', 'rescanblockchain'].includes(call.method),
        ).length,
        2,
      );
      await popup.getByRole('checkbox', { name: 'Discover unused gap' }).check();
      await popup.locator('#bitcoin-recovery-range').fill('19');
      await popup.locator('#bitcoin-discovery-maximum').fill('25');
      for (const width of [320, 390, 1180]) {
        await popup.setViewportSize({ width, height: 900 });
        assert.equal(
          await popup.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          true,
        );
        await popup.screenshot({
          path: join(tmpdir(), `zebgen-core-discovery-${width}.png`),
          fullPage: true,
        });
      }
      await popup.getByRole('button', { name: 'Recover with Core', exact: true }).click();
      await popup.locator('.address-details summary').click();
      await popup.getByText(/Gap found on both branches/).waitFor();
      assert.equal(await popup.locator('#bitcoin-recovery-range').inputValue(), '25');
      await popup.locator('#bitcoin-discovery-gap').fill('1000');
      await popup.getByRole('button', { name: 'Recover with Core', exact: true }).click();
      const limitWarning = popup.getByText(
        'Discovery limit reached at index 25 · addresses beyond the verified range may be missing.',
        { exact: true },
      );
      await limitWarning.waitFor();
      const scansAfterDiscovery = coreUiCalls.filter((call) =>
        ['importdescriptors', 'rescanblockchain'].includes(call.method),
      ).length;
      await popup.locator('#bitcoin-wallet-selector').selectOption('3');
      await balance.getByText('0.75 BTC', { exact: true }).waitFor();
      await popup.locator('#bitcoin-wallet-selector').selectOption('1');
      await limitWarning.waitFor();
      assert.equal(
        coreUiCalls.filter((call) =>
          ['importdescriptors', 'rescanblockchain'].includes(call.method),
        ).length,
        scansAfterDiscovery,
      );
      await popup.evaluate(async () => {
        const key = 'zebgen:bitcoin:core:regtest';
        const saved = (await chrome.storage.local.get(key))[key];
        await chrome.storage.local.set({ [key]: { ...saved, revision: 'stale' } });
      });
      await popup
        .locator('.bitcoin-balance')
        .getByRole('alert')
        .filter({ hasText: 'Saved Bitcoin Core RPC credentials do not match' })
        .waitFor();
      await popup.getByRole('button', { name: 'Network settings', exact: true }).click();
      await connection.locator('#bitcoin-backend:enabled').waitFor();
      await connection.getByRole('button', { name: 'Remove server', exact: true }).click();
      assert.equal(
        await popup.evaluate(
          async () =>
            (await chrome.storage.local.get('zebgen:bitcoin:core:regtest'))[
              'zebgen:bitcoin:core:regtest'
            ],
        ),
        undefined,
      );
      await popup.getByRole('button', { name: 'Back', exact: true }).click();
      await balance.getByText('No server configured', { exact: true }).waitFor();

      for (const [chain, label, count] of [
        ['Algorand', 'Generated Algorand mnemonic', 24],
        ['Monero', 'Generated Monero mnemonic', 25],
      ]) {
        await popup
          .locator('.chain-tabs')
          .getByRole('button', { name: chain, exact: true })
          .click();
        const source = popup.getByRole('button', { name: 'Generate mnemonic', exact: true });
        await source.waitFor();
        if (chain === 'Monero')
          assert.equal(await popup.getByRole('button', { name: 'Back', exact: true }).count(), 0);
        for (const name of ['Generate mnemonic', 'Import mnemonic']) {
          const button = popup.getByRole('button', { name, exact: true });
          assert.equal(await button.locator('svg').count(), 1);
          assert.equal(
            await button.evaluate((element) => getComputedStyle(element).justifyContent),
            'center',
          );
        }
        await source.click();
        const grid = popup.locator(`[aria-label="${label}"]`);
        await grid.waitFor();
        const words = await grid.locator('.seed-word > span:last-child').allTextContents();
        assert.equal(words.length, count);
        assert.deepEqual(
          await grid.locator('.seed-word-index').allTextContents(),
          Array.from({ length: count }, (_, index) => String(index + 1)),
        );
        for (const width of [320, 390, 1180]) {
          await popup.setViewportSize({ width, height: 900 });
          assert.equal(
            await popup.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
            true,
          );
          await popup.screenshot({
            path: join(tmpdir(), `zebgen-${chain.toLowerCase()}-mnemonic-${width}.png`),
            fullPage: true,
          });
        }
        await popup.getByRole('button', { name: 'Continue', exact: true }).click();
        await popup.getByRole('heading', { name: 'Confirm backup', exact: true }).waitFor();
        assert.equal(await grid.count(), 0);
        const prefix = chain === 'Algorand' ? 'algorand' : 'monero';
        for (const position of [3, 12, count])
          await popup.locator(`#${prefix}-backup-word-${position}`).fill('wrong');
        await popup.getByRole('button', { name: 'Encrypt and Save', exact: true }).click();
        await popup.getByText('Backup words do not match.', { exact: true }).waitFor();
        const state = await storage(popup);
        assert.equal(state.algoCount, 0);
        assert.equal(state.moneroCount, 0);
        if (chain === 'Monero') {
          await popup.getByRole('button', { name: 'Back', exact: true }).click();
          await grid.waitFor();
          await popup.getByRole('button', { name: 'Back', exact: true }).click();
          await popup.getByRole('heading', { name: 'Add Monero address?', exact: true }).waitFor();
          assert.equal(await popup.getByRole('button', { name: 'Back', exact: true }).count(), 0);
          assert.equal(
            await popup
              .locator('.chain-tabs')
              .getByRole('button', { name: 'Monero', exact: true })
              .getAttribute('aria-pressed'),
            'true',
          );
        }
      }
      assert.deepEqual(errors, []);
      check.diagnostic(
        'Verified real IndexedDB custody and wallet layouts; local Esplora on all four networks and direct authenticated HTTP Core transport through settings, scoped totals, immature breakdowns, recovery/discovery and no polling rescans. Wrong credentials/genesis, wallet-sealed secrets, stale-credential fail-closed behavior, permission denial, wallet switching and disconnect passed. No native messaging, public node requests or transactions; Core responses in this test are synthetic.',
      );
    } finally {
      if (coreNode) {
        coreNode.closeAllConnections();
        await new Promise((resolve) => coreNode.close(resolve));
      }
      if (balanceNode) {
        balanceNode.closeAllConnections();
        await new Promise((resolve) => balanceNode.close(resolve));
      }
      if (errors.length) check.diagnostic(errors.join('\n'));
      try {
        await context?.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  },
);
