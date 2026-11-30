import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const expectedSecret = 'disposable-popup-input-probe';
const headed = process.env.HEADED === '1';
const virtualId = '\0approval-input-probe';
const fixture = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
const expectedSecret = ${JSON.stringify(expectedSecret)};
window.approvalEvents = [];
document.addEventListener('input', (event) => {
  window.approvalEvents.push({
    type: event.inputType,
    trusted: event.isTrusted,
    matches: event.target.value === expectedSecret,
    duplicated: event.target.value === expectedSecret.repeat(2),
    focused: document.hasFocus(),
  });
}, true);
function Approval() {
  const [secret, setSecret] = useState('');
  const [prepared, setPrepared] = useState(false);
  return React.createElement('form', {
    onSubmit: (event) => { event.preventDefault(); setPrepared(true); },
  },
    React.createElement('h2', null, 'Approval input probe'),
    React.createElement('label', { htmlFor: 'external-secret' }, 'Password or PIN'),
    React.createElement('input', {
      id: 'external-secret', type: 'password', value: secret, autoFocus: true,
      onChange: (event) => { setSecret(event.target.value); setPrepared(false); },
    }),
    React.createElement('button', { disabled: !secret }, prepared ? 'Prepared' : 'Review'),
    React.createElement('output', { id: 'state-matches' }, String(secret === expectedSecret)),
  );
}
createRoot(document.getElementById('root')).render(
  location.pathname === '/approval'
    ? React.createElement(Approval)
    : React.createElement('button', {
        onClick: () => window.open('/approval', '_blank', 'popup,width=420,height=700'),
      }, 'Open approval'),
);
`;

test(
  'isolated popup input preserves DOM and React state across contexts',
  {
    timeout: 180_000,
  },
  async () => {
    const server = await createServer({
      configFile: false,
      root: new URL('..', import.meta.url).pathname,
      logLevel: 'error',
      server: { host: '127.0.0.1', port: 0 },
      optimizeDeps: { include: ['react', 'react-dom/client'] },
      plugins: [
        {
          name: 'approval-input-probe',
          resolveId: (id) => (id === virtualId ? virtualId : undefined),
          load: (id) => (id === virtualId ? fixture : undefined),
          configureServer(instance) {
            instance.middlewares.use((request, response, next) => {
              if (!['/', '/approval'].includes(request.url)) return next();
              response.setHeader('Content-Type', 'text/html');
              response.end(
                '<div id="root"></div><script type="module" src="/@id/__x00__approval-input-probe"></script>',
              );
            });
          },
        },
      ],
    });
    const browsers = [];
    try {
      await server.listen();
      const url = server.resolvedUrls.local[0];
      const pages = [];
      for (let count = 0; count < 2; count++) {
        const browser = await chromium.launch({
          channel: 'chromium',
          headless: !headed,
          slowMo: headed ? 120 : 0,
        });
        browsers.push(browser);
        const page = await browser.newPage();
        await page.goto(url);
        pages.push(page);
      }
      for (const method of ['fill', 'pressSequentially']) {
        for (let count = 0; count < 12; count++) {
          const page = pages[count % pages.length];
          const opened = page.waitForEvent('popup');
          await page.getByRole('button', { name: 'Open approval', exact: true }).click();
          const popup = await opened;
          try {
            await popup.getByRole('heading', { name: 'Approval input probe' }).waitFor();
            await popup.bringToFront();
            const input = popup.locator('#external-secret');
            if (method === 'fill') await input.fill(expectedSecret);
            else {
              await input.fill('');
              await input.pressSequentially(expectedSecret);
            }
            const result = await popup.evaluate(
              (expected) => ({
                domMatches: document.querySelector('#external-secret').value === expected,
                stateMatches: document.querySelector('#state-matches').textContent === 'true',
                events: window.approvalEvents,
              }),
              expectedSecret,
            );
            assert.ok(
              result.domMatches && result.stateMatches,
              JSON.stringify({ method, iteration: count, ...result }),
            );
            await popup.getByRole('button', { name: 'Review', exact: true }).click();
            await popup.getByRole('button', { name: 'Prepared', exact: true }).waitFor();
          } finally {
            await popup.close();
          }
        }
      }
    } finally {
      await Promise.all(browsers.map((browser) => browser.close()));
      await server.close();
    }
  },
);

test(
  'built extension approval input survives alternating disposable popup windows',
  {
    timeout: 180_000,
  },
  async () => {
    // Built by `npm run build:e2e`, the same extension the e2e-ui browser runs load.
    const extension = new URL('../.output/chrome-mv3-e2e', import.meta.url).pathname;
    const directory = await mkdtemp(join(tmpdir(), 'bitcoin-approval-input-'));
    const contexts = [];
    const workers = [];
    try {
      for (let count = 0; count < 2; count++) {
        const context = await chromium.launchPersistentContext(join(directory, String(count)), {
          channel: 'chromium',
          headless: !headed,
          slowMo: headed ? 120 : 0,
          ignoreDefaultArgs: ['--disable-extensions'],
          args: [
            '--disable-background-timer-throttling',
            '--disable-renderer-backgrounding',
            '--disable-backgrounding-occluded-windows',
            `--disable-extensions-except=${extension}`,
            `--load-extension=${extension}`,
          ],
        });
        contexts.push(context);
        context.setDefaultTimeout(10_000);
        await context.exposeBinding('__traceBitcoinApproval', () => {});
        await context.addInitScript(
          ({ expectedSecret }) => {
            const original = chrome.runtime.sendMessage.bind(chrome.runtime);
            chrome.runtime.sendMessage = (message, ...args) => {
              if (message.channel === 'zebgen-pending' && message.action === 'get')
                return Promise.resolve({
                  ok: true,
                  request: {
                    id: message.id,
                    type: 'listSavedSwaps',
                    params: { chain: 'BTC' },
                    origin: 'http://127.0.0.1',
                    tabId: 1,
                    createdAt: Date.now(),
                  },
                });
              return original(message, ...args);
            };
            window.approvalEvents = [];
            document.addEventListener(
              'input',
              (event) => {
                const entry = {
                  type: event.inputType,
                  trusted: event.isTrusted,
                  matches: event.target.value === expectedSecret,
                  duplicated: event.target.value === expectedSecret.repeat(2),
                  focused: document.hasFocus(),
                };
                window.approvalEvents.push(entry);
                void window.__traceBitcoinApproval(entry);
              },
              true,
            );
          },
          { expectedSecret: `${expectedSecret}-${count}` },
        );
        workers.push(context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker')));
      }
      for (const method of ['fill', 'pressSequentially']) {
        for (let count = 0; count < 12; count++) {
          const index = count % contexts.length;
          const opened = contexts[index].waitForEvent('page');
          await workers[index].evaluate(async () => {
            await chrome.windows.create({
              url: chrome.runtime.getURL('popup.html?zebgenRequestId=input-probe'),
              type: 'popup',
              width: 420,
              height: 720,
            });
          });
          const popup = await opened;
          try {
            const secret = `${expectedSecret}-${index}`;
            const input = popup.locator('#external-secret');
            await input.waitFor();
            await popup.bringToFront();
            if (method === 'fill') await input.fill(secret);
            else {
              await input.fill('');
              await input.pressSequentially(secret);
            }
            const result = await popup.evaluate(
              (expected) => ({
                domMatches: document.querySelector('#external-secret').value === expected,
                enabled: !document.querySelector('button[type="submit"]').disabled,
                events: window.approvalEvents,
              }),
              secret,
            );
            assert.ok(
              result.domMatches && result.enabled,
              JSON.stringify({ method, iteration: count, ...result }),
            );
            for (const width of [360, 1000]) {
              await popup.setViewportSize({ width, height: 900 });
              await popup.screenshot({ fullPage: true });
            }
          } finally {
            await popup.close();
          }
        }
      }
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
      await rm(directory, { recursive: true, force: true });
    }
  },
);
