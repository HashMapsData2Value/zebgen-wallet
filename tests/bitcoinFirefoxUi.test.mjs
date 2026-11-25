import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { Builder, By, until } from 'selenium-webdriver';
import firefox from 'selenium-webdriver/firefox.js';
import { Address, OutScript, TEST_NETWORK } from '@scure/btc-signer';
import { BITCOIN_GENESIS_HASHES } from 'leakswap-utils/dist/bitcoinSwapHandshake.js';

test(
  'Selenium Firefox built wallet displays incoming, outgoing, removed and unavailable pending activity',
  { timeout: 120000 },
  async (check) => {
    const source = resolve(
      process.env.ZEBGEN_TEST_FIREFOX_EXTENSION ?? '.output-firefox-test/firefox-mv2',
    );
    const directory = await mkdtemp(join(tmpdir(), 'zebgen-firefox-bitcoin-'));
    const extension = join(directory, 'extension');
    const requests = [];
    const incomingId = '77'.repeat(32);
    const outgoingId = '66'.repeat(32);
    let mode = 'incoming';
    let driver;
    const stats = (amount) => ({
      funded_txo_count: amount > 0 ? 1 : 0,
      spent_txo_count: amount < 0 ? 1 : 0,
      tx_count: amount === 0 ? 0 : 1,
      funded_txo_sum: Math.max(amount, 0),
      spent_txo_sum: Math.max(-amount, 0),
    });
    const server = createServer((request, response) => {
      requests.push({ method: request.method, path: request.url, mode });
      response.setHeader('Connection', 'close');
      if (request.method !== 'GET') {
        response.writeHead(405).end();
        return;
      }
      if (request.url === '/block-height/0') {
        response.end(BITCOIN_GENESIS_HASHES.regtest);
        return;
      }
      const match = /^\/address\/(bcrt1q[a-z0-9]+)(\/txs\/mempool)?$/.exec(request.url);
      if (!match) {
        response.writeHead(404).end();
        return;
      }
      const address = match[1];
      response.setHeader('Content-Type', 'application/json');
      if (!match[2]) {
        response.end(
          JSON.stringify({
            address,
            chain_stats: stats(100_000_000),
            mempool_stats: stats(mode === 'incoming' ? 1000 : mode === 'outgoing' ? -3000 : 0),
          }),
        );
        return;
      }
      if (mode === 'unavailable') {
        response.writeHead(503).end('Fixture unavailable');
        return;
      }
      if (mode === 'empty') {
        response.end('[]');
        return;
      }
      const script = Buffer.from(
        OutScript.encode(Address({ ...TEST_NETWORK, bech32: 'bcrt' }).decode(address)),
      ).toString('hex');
      const foreign = '0014' + '99'.repeat(20);
      response.end(
        JSON.stringify([
          {
            txid: mode === 'incoming' ? incomingId : outgoingId,
            status: { confirmed: false },
            fee: 1000,
            vin: [
              {
                txid: '88'.repeat(32),
                vout: 0,
                is_coinbase: false,
                prevout: {
                  scriptpubkey: mode === 'incoming' ? foreign : script,
                  value: mode === 'incoming' ? 2000 : 3000,
                },
              },
            ],
            vout: [
              {
                scriptpubkey: mode === 'incoming' ? script : foreign,
                value: mode === 'incoming' ? 1000 : 2000,
              },
            ],
          },
        ]),
      );
    });
    try {
      await new Promise((accept, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', accept);
      });
      const endpoint = `http://127.0.0.1:${server.address().port}`;
      await cp(source, extension, { recursive: true });
      const manifest = JSON.parse(await readFile(join(extension, 'manifest.json'), 'utf8'));
      assert.equal(manifest.manifest_version, 2);
      const addonId =
        manifest.browser_specific_settings?.gecko?.id ?? 'bitcoin-selenium@zebgen.test';
      manifest.browser_specific_settings = {
        ...manifest.browser_specific_settings,
        gecko: { ...manifest.browser_specific_settings?.gecko, id: addonId },
      };
      await writeFile(join(extension, 'manifest.json'), JSON.stringify(manifest));
      const uuid = randomUUID();
      const options = new firefox.Options()
        .setBinary(
          process.env.FIREFOX_BINARY ??
            (process.platform === 'darwin'
              ? '/Applications/Firefox.app/Contents/MacOS/firefox'
              : 'firefox'),
        )
        .addArguments('-headless')
        .setPreference('extensions.webextensions.uuids', JSON.stringify({ [addonId]: uuid }))
        .setPreference('browser.shell.checkDefaultBrowser', false);
      driver = await new Builder()
        .forBrowser('firefox')
        .setFirefoxOptions(options)
        .setFirefoxService(new firefox.ServiceBuilder().addArguments('--allow-system-access'))
        .build();
      assert.equal(await driver.installAddon(extension, true), addonId);
      await driver.setContext(firefox.Context.CHROME);
      await driver.executeScript(function (url) {
        gBrowser.selectedBrowser.loadURI(Services.io.newURI(url), {
          triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
        });
      }, `moz-extension://${uuid}/dashboard.html`);
      await driver.setContext(firefox.Context.CONTENT);
      await driver.wait(until.elementLocated(By.id('setup-secret')), 15000);
      await driver.executeScript(() => {
        const errors = [];
        const record = (message) => {
          errors.push(message);
          document.documentElement.setAttribute('data-zebgen-test-errors', JSON.stringify(errors));
        };
        document.documentElement.setAttribute('data-zebgen-test-errors', '[]');
        window.addEventListener('error', (event) => {
          record(event.message);
        });
        window.addEventListener('unhandledrejection', (event) => {
          record(String(event.reason));
        });
      });
      const find = async (selector, root = driver) =>
        driver.wait(
          async () => {
            const elements = await root.findElements(By.css(selector));
            for (const element of elements)
              if ((await element.isDisplayed()) && (await element.isEnabled())) return element;
            return false;
          },
          15000,
          `Expected enabled Firefox control: ${selector}`,
        );
      const fill = async (selector, value) => {
        const element = await find(selector);
        await element.clear();
        await element.sendKeys(value);
      };
      const click = async (label, root = driver) => {
        const locator = By.xpath(
          `.//button[normalize-space(.)='${label}' or @aria-label='${label}']`,
        );
        const button = await driver.wait(
          async () => {
            for (const element of await root.findElements(locator))
              if ((await element.isDisplayed()) && (await element.isEnabled())) return element;
            return false;
          },
          15000,
          `Expected Firefox button: ${label}`,
        );
        await button.click();
      };
      const text = async (element, expected) => {
        await driver.wait(
          until.elementTextContains(element, expected),
          15000,
          `Expected Firefox text: ${expected}`,
        );
      };
      await fill('#setup-secret', 'firefox-bitcoin-fixture-only');
      await fill('#setup-secret-confirm', 'firefox-bitcoin-fixture-only');
      await click('Set Wallet Lock');
      await click('Bitcoin', await find('.chain-tabs'));
      await click('Import mnemonic');
      await (await find('#bitcoin-network option[value="regtest"]')).click();
      await fill(
        '#bitcoin-mnemonic',
        'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
      );
      await click('Import wallet');
      const address = await (await find('.bitcoin-wallet .address-row .address')).getText();
      assert.match(address, /^bcrt1q[a-z0-9]+$/);
      await click('Network settings');
      await fill('#bitcoin-node-endpoint', endpoint);
      await click('Save and test');
      await text(await find('.bitcoin-network-settings'), 'Server verified');
      await click('Back');
      const pending = await find('[aria-label="Bitcoin pending transactions"]');
      const balance = await find('.bitcoin-balance');
      const pendingPath = `/address/${address}/txs/mempool`;
      const observe = async (txid, amount) => {
        await text(pending, txid);
        const rows = await pending.findElements(By.css('li'));
        assert.equal(rows.length, 1);
        assert.equal(await rows[0].findElement(By.css('code')).getText(), txid);
        assert.equal(await rows[0].findElement(By.css('strong')).getText(), amount);
        assert.equal(
          await rows[0].findElement(By.css('.hint')).getText(),
          'Transaction fee: 0.00001 BTC',
        );
        assert.ok(
          requests.filter((request) => request.path === pendingPath && request.mode === mode)
            .length >= 2,
        );
      };
      await observe(incomingId, '+0.00001 BTC');
      await text(balance, '1 BTC');
      mode = 'outgoing';
      await click('Refresh Bitcoin pending transactions', pending);
      await observe(outgoingId, '-0.00003 BTC');
      assert.ok(!(await pending.getText()).includes(incomingId));
      mode = 'empty';
      await click('Refresh Bitcoin pending transactions', pending);
      await text(pending, 'No pending transactions observed.');
      assert.equal((await pending.findElements(By.css('li'))).length, 0);
      assert.ok(
        requests.filter((request) => request.path === pendingPath && request.mode === 'empty')
          .length >= 2,
      );
      mode = 'unavailable';
      await click('Refresh Bitcoin pending transactions', pending);
      await text(pending, 'Pending activity unavailable.');
      assert.ok(!(await pending.getText()).includes('No pending transactions observed.'));
      assert.equal((await pending.findElements(By.css('li'))).length, 0);
      assert.ok(
        requests.some((request) => request.path === pendingPath && request.mode === 'unavailable'),
      );
      await text(balance, '1 BTC');
      assert.deepEqual(
        JSON.parse(
          await (await driver.findElement(By.css('html'))).getAttribute('data-zebgen-test-errors'),
        ),
        [],
      );
      check.diagnostic(
        `Verified real Firefox ${(await driver.getCapabilities()).get('browserVersion')} with native Selenium input, unchanged background/permissions, and address-bound loopback requests for incoming/outgoing/empty/error states.`,
      );
    } catch (error) {
      if (driver) {
        try {
          const artifacts = await mkdtemp(join(tmpdir(), 'zebgen-firefox-bitcoin-failure-'));
          await writeFile(
            join(artifacts, 'screenshot.png'),
            await driver.takeScreenshot(),
            'base64',
          );
          const ui = await driver.executeScript(() => ({
            pending: document.querySelector('[aria-label="Bitcoin pending transactions"]')
              ?.innerText,
            alerts: [...document.querySelectorAll('[role="alert"]')].map(
              (element) => element.innerText,
            ),
            visibility: document.visibilityState,
            errors: document.documentElement.getAttribute('data-zebgen-test-errors'),
          }));
          await writeFile(
            join(artifacts, 'diagnostics.json'),
            JSON.stringify({ ui, requests }, null, 2),
          );
          check.diagnostic(`Firefox failure screenshot and UI/request diagnostics: ${artifacts}`);
        } catch (diagnosticError) {
          console.error('Unable to capture Firefox failure diagnostics', diagnosticError);
        }
      }
      throw error;
    } finally {
      try {
        if (driver) await driver.quit();
      } finally {
        server.closeAllConnections();
        await new Promise((accept, reject) =>
          server.close((error) => (error ? reject(error) : accept())),
        );
        await rm(directory, { recursive: true, force: true });
      }
    }
  },
);
