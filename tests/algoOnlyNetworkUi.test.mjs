import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';

test('Algo-only wallet can select and persist Stagenet without creating a Monero wallet', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'zebgen-algo-only-network-'));
  const extension = resolve(process.env.ZEBGEN_TEST_EXTENSION ?? '.output/chrome-mv3');
  const secret = 'disposable-network-test-only';
  const errors = [];
  let nodeBlocked = true;
  let context;
  async function launch() {
    context = await chromium.launchPersistentContext(profile, {
      headless: false,
      ignoreDefaultArgs: ['--disable-extensions'],
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
    });
    await context.route('https://**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.hostname !== 'testnet-api.algonode.cloud') return route.abort();
      if (nodeBlocked)
        return route.fulfill({
          status: 403,
          contentType: 'text/plain',
          body: 'private server response',
        });
      const body =
        url.pathname === '/v2/transactions/params'
          ? {
              'consensus-version': 'fixture',
              fee: 1000,
              'min-fee': 1000,
              'last-round': 123,
              'genesis-id': 'testnet-v1.0',
              'genesis-hash': Buffer.alloc(32, 1).toString('base64'),
            }
          : {
              address: url.pathname.split('/').at(-1),
              amount: 7_500_000,
              'amount-without-pending-rewards': 7_500_000,
              'min-balance': 100_000,
              'pending-rewards': 0,
              rewards: 0,
              round: 123,
              status: 'Offline',
              'total-apps-opted-in': 0,
              'total-assets-opted-in': 0,
              'total-created-apps': 0,
              'total-created-assets': 0,
            };
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(body),
      });
    });
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`chrome-extension://${new URL(worker.url()).host}/dashboard.html`);
    return page;
  }
  async function settings(page) {
    await page
      .locator('.header-actions')
      .getByRole('button', { name: 'Network settings', exact: true })
      .click();
  }
  async function assertNetworks(page, monero) {
    await page
      .getByRole('group', { name: 'Algorand network', exact: true })
      .locator('button.net-tab-active')
      .filter({ hasText: /^testnet$/ })
      .waitFor();
    await page
      .getByRole('group', { name: 'Monero network', exact: true })
      .locator('button.net-tab-active')
      .filter({ hasText: new RegExp(`^${monero}$`, 'i') })
      .waitFor();
  }
  try {
    let page = await launch();
    await page.locator('#setup-secret').fill(secret);
    await page.locator('#setup-secret-confirm').fill(secret);
    await page.getByRole('button', { name: 'Set Wallet Lock', exact: true }).click();
    await page.getByRole('button', { name: 'Generate mnemonic', exact: true }).click();
    const words = await page
      .locator('[aria-label="Generated Algorand mnemonic"] .seed-word > span:last-child')
      .allTextContents();
    assert.equal(words.length, 24);
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    for (const position of [3, 12, 24])
      await page.locator(`#algorand-backup-word-${position}`).fill(words[position - 1]);
    await page.getByRole('button', { name: 'Encrypt and Save', exact: true }).click();
    await page.locator('p.address[title]').waitFor();
    const nodeAlert = page.getByRole('alert', { name: 'Algorand node error', exact: true });
    await nodeAlert.filter({ hasText: 'Server denied access (HTTP 403)' }).waitFor();
    assert.ok(!(await nodeAlert.textContent()).includes('private server response'));
    nodeBlocked = false;
    await page.getByRole('button', { name: 'Retry Algorand node', exact: true }).click();
    await nodeAlert.waitFor({ state: 'detached' });
    await page
      .locator('#algorand-address-selector option')
      .filter({ hasText: '7.5 ALGO' })
      .waitFor({ state: 'attached' });
    nodeBlocked = true;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await nodeAlert.waitFor();
    await page
      .locator('#algorand-address-selector option')
      .filter({ hasText: '7.5 ALGO (last verified, out of date)' })
      .waitFor({ state: 'attached' });
    nodeBlocked = false;
    await page.getByRole('button', { name: 'Retry Algorand node', exact: true }).click();
    await nodeAlert.waitFor({ state: 'detached' });
    await settings(page);
    await assertNetworks(page, 'stagenet');
    await page
      .getByRole('group', { name: 'Monero network', exact: true })
      .getByRole('button', { name: /^mainnet$/i })
      .click();
    await assertNetworks(page, 'mainnet');
    await page
      .getByRole('group', { name: 'Monero network', exact: true })
      .getByRole('button', { name: /^stagenet$/i })
      .click();
    await assertNetworks(page, 'stagenet');
    for (const width of [360, 1000]) {
      await page.setViewportSize({ width, height: 800 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.screenshot({ path: join(profile, `settings-${width}.png`), fullPage: true });
    }
    await context.close();
    page = await launch();
    await page.locator('#unlock-secret').fill(secret);
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();
    await page.locator('p.address[title]').waitFor();
    await settings(page);
    await assertNetworks(page, 'stagenet');
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await page
      .getByRole('navigation', { name: 'Wallet navigation' })
      .getByRole('button', { name: 'Monero', exact: true })
      .click();
    await page.getByRole('button', { name: 'Generate mnemonic', exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Send XMR', exact: true }).count(), 0);
    assert.deepEqual(errors, []);
    console.log(`Algo-only network screenshots: ${profile}`);
  } finally {
    await context?.close();
  }
});
