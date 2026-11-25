import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import algosdk from 'algosdk';
import {
  parseHandshakeLink,
  verifyHandshake,
  handshakeSigningBytes,
  buildHandshakeUrl,
  offerDigest,
} from 'leakswap-utils/dist/swapHandshake.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { artifactApi, asaCanonical } from './helpers/swapAgreementArtifact.mjs';
import { chromium } from 'playwright';

test(
  'Testnet USDC invitation passes real provider approval and signing without broadcasting',
  {
    timeout: 90000,
  },
  async (t) => {
    const extension = resolve(
      process.env.ZEBGEN_TEST_EXTENSION ?? '.output-swap-invite-ui/chrome-mv3-dev',
    );
    const manifest = JSON.parse(await readFile(join(extension, 'manifest.json'), 'utf8'));
    assert.ok(
      manifest.content_scripts.some((script) => script.matches.includes('http://127.0.0.1/*')),
      'Build the localhost-enabled extension before running this test.',
    );
    const swapUrl = process.env.SWAP_URL ?? 'http://127.0.0.1:5188/';
    const swapOrigin = new URL(swapUrl).origin;
    assert.ok(['127.0.0.1', 'localhost'].includes(new URL(swapUrl).hostname));
    const profile = await mkdtemp(join(tmpdir(), 'zebgen-usdc-invite-'));
    const secret = 'disposable-invitation-test-only';
    const failures = [];
    const unexpectedRequests = [];
    const rpcRequests = [];
    const genesisHash = 'SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=';
    let context;
    let refundFixture;
    const launchContext = () =>
      chromium.launchPersistentContext(profile, {
        headless: process.env.HEADED !== '1',
        channel: 'chromium',
        ignoreDefaultArgs: ['--disable-extensions'],
        args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
      });
    try {
      context = await launchContext();
      context.setDefaultTimeout(15000);
      context.on('page', (page) => page.on('pageerror', (error) => failures.push(error.message)));
      const configureWorker = async () => {
        const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
        await worker.evaluate(
          ({ genesisHash }) => {
            const originalFetch = globalThis.fetch;
            globalThis.__testUnexpectedRpc = [];
            globalThis.fetch = async (input, init) => {
              const url = new URL(
                typeof input === 'string' || input instanceof URL ? input : input.url,
              );
              if (!['http:', 'https:'].includes(url.protocol)) return originalFetch(input, init);
              const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
              if (url.origin === 'https://testnet-api.algonode.cloud' && method === 'GET') {
                if (url.pathname === '/v2/transactions/params')
                  return Response.json({
                    'genesis-id': 'testnet-v1.0',
                    'genesis-hash': genesisHash,
                    'last-round': 70000000,
                    'min-fee': 1000,
                    fee: 0,
                  });
                if (url.pathname === '/v2/status') return Response.json({ 'last-round': 70000000 });
              }
              if (url.pathname === '/get_info' && method === 'GET')
                return Response.json({
                  status: 'OK',
                  height: 1700000,
                  target_height: 1700000,
                  mainnet: false,
                  testnet: false,
                  stagenet: true,
                  nettype: 'stagenet',
                });
              if (url.pathname === '/json_rpc' && method === 'POST' && init?.body) {
                const body = JSON.parse(String(init.body));
                if (body.method === 'get_info')
                  return Response.json({
                    id: body.id,
                    jsonrpc: '2.0',
                    result: {
                      status: 'OK',
                      height: 1700000,
                      target_height: 1700000,
                      mainnet: false,
                      testnet: false,
                      stagenet: true,
                      nettype: 'stagenet',
                    },
                  });
              }
              globalThis.__testUnexpectedRpc.push(`${method} ${url.origin}${url.pathname}`);
              throw new Error('Unfixtureed external RPC blocked by invitation test');
            };
          },
          { genesisHash },
        );
        return worker;
      };
      const worker = await configureWorker();
      const wallet = await context.newPage();
      await wallet.goto(`chrome-extension://${new URL(worker.url()).host}/dashboard.html`);
      await wallet.locator('#setup-secret').fill(secret);
      await wallet.locator('#setup-secret-confirm').fill(secret);
      await wallet.getByRole('button', { name: 'Set Wallet Lock', exact: true }).click();
      await wallet.getByRole('button', { name: 'Generate mnemonic', exact: true }).click();
      const words = await wallet
        .locator('[aria-label="Generated Algorand mnemonic"] .seed-word > span:last-child')
        .allTextContents();
      assert.equal(words.length, 24);
      await wallet.getByRole('button', { name: 'Continue', exact: true }).click();
      for (const position of [3, 12, 24])
        await wallet.locator(`#algorand-backup-word-${position}`).fill(words[position - 1]);
      await wallet.getByRole('button', { name: 'Encrypt and Save', exact: true }).click();
      await wallet.locator('p.address[title]').waitFor();
      const sender = await wallet.locator('p.address[title]').getAttribute('title');

      const page = await context.newPage();
      const installNetworkRoutes = () =>
        context.route('**/*', async (route) => {
          const request = route.request();
          const url = new URL(request.url());
          if (url.protocol === 'chrome-extension:') return route.continue();
          if (request.method() !== 'GET') {
            unexpectedRequests.push(`${request.method()} ${url.pathname}`);
            return route.abort();
          }
          if (url.origin === swapOrigin) return route.continue();
          if (url.origin === 'https://testnet-api.algonode.cloud') {
            rpcRequests.push(url.pathname);
            if (url.pathname === '/v2/transactions/params')
              return route.fulfill({
                json: {
                  'genesis-id': 'testnet-v1.0',
                  'genesis-hash': genesisHash,
                  'last-round': 70000000,
                  'min-fee': 1000,
                  fee: 0,
                },
              });
            if (url.pathname === '/v2/status')
              return route.fulfill({ json: { 'last-round': refundFixture?.round ?? 70000000 } });
            if (refundFixture && url.pathname === '/v2/applications/123')
              return route.fulfill({ json: refundFixture.application });
            if (
              refundFixture &&
              [refundFixture.sponsor, refundFixture.appAddress].some(
                (address) => url.pathname === `/v2/accounts/${address}`,
              )
            ) {
              const address = url.pathname.split('/').at(-1);
              const amount =
                address === refundFixture.sponsor ? refundFixture.sponsorBalance : 10000000;
              return route.fulfill({
                json: {
                  address,
                  amount,
                  'amount-without-pending-rewards': amount,
                  'min-balance': 200000,
                  round: refundFixture.round,
                  status: 'Offline',
                  assets:
                    address === refundFixture.appAddress
                      ? [{ 'asset-id': 10458941, amount: 1250000, 'is-frozen': false }]
                      : [],
                },
              });
            }
            if (url.pathname === '/v2/assets/10458941')
              return route.fulfill({
                json: {
                  index: 10458941,
                  params: {
                    decimals: 6,
                    'unit-name': 'USDC',
                    name: 'USD Coin',
                    'default-frozen': false,
                  },
                },
              });
            if (url.pathname === `/v2/accounts/${sender}`)
              return route.fulfill({
                json: {
                  address: sender,
                  amount: 10000000,
                  'amount-without-pending-rewards': 10000000,
                  'min-balance': 200000,
                  round: 70000000,
                  status: 'Offline',
                  assets:
                    refundFixture && !refundFixture.optedIn
                      ? []
                      : [{ 'asset-id': 10458941, amount: 5000000, 'is-frozen': false }],
                },
              });
          }
          unexpectedRequests.push(`${request.method()} ${url.origin}${url.pathname}`);
          return route.abort();
        });
      await installNetworkRoutes();
      await page.addInitScript(() => {
        localStorage.setItem('leakswap.networkPair', 'testnet');
        window.addEventListener('message', (event) => {
          if (
            event.source === window &&
            event.data?.source === 'zebgen-page' &&
            event.data.type === 'createSwapInvite'
          ) {
            window.__testInviteRequest = event.data.params;
            window.__testInviteRequestId = event.data.id;
          }
          if (
            event.source === window &&
            event.data?.source === 'zebgen-content' &&
            event.data.id === window.__testInviteRequestId &&
            event.data.ok
          )
            window.__testSignedInvite = event.data.result;
        });
      });
      await page.goto(swapUrl);
      await page.waitForFunction(() => window.zebgen?.isZebgen === true);
      await page.getByRole('button', { name: 'Next asset', exact: true }).click();
      await page.getByRole('button', { name: 'Confirm swap pair?', exact: true }).click();
      const connectionOpened = context.waitForEvent('page');
      await page.getByRole('button', { name: 'Connect Zebgen Wallet', exact: true }).click();
      const connection = await connectionOpened;
      await connection.getByText('Requested chains: Algorand / Monero', { exact: true }).waitFor();
      await connection.getByRole('button', { name: 'Allow', exact: true }).click();
      await page.getByRole('button', { name: 'I am the USDC holder', exact: true }).waitFor();
      const openPages = context.pages().length;
      for (const changes of [
        { feePolicy: 'none' },
        { reservePolicy: 'keep-in-escrow' },
        { contract: 'algo' },
        { algoAmount: '1250000' },
        { domain: 'TX' },
        { asset: { id: '10458941', amount: '0', decimals: 6 } },
        ...['-1', '1.25', '01', '18446744073709551616'].map((amount) => ({
          asset: { id: '10458941', amount, decimals: 6 },
        })),
        ...['0', '-1', '18446744073709551616', 10458941].map((id) => ({
          asset: { id, amount: '1250000', decimals: 6 },
        })),
        { asset: { id: '10458941', amount: '1250000', decimals: 5 } },
        { asset: { id: '10458941', amount: '1250000', decimals: 6, symbol: 'USDC' } },
        { xmrAmount: '0' },
        { xmrAmount: '18446744073709551616' },
        { t0: 70007300.5 },
        { t1: 70007300 },
        { t1: 8640000000001 },
      ]) {
        await t.test(
          `rejects malformed terms before approval: ${JSON.stringify(changes)}`,
          async () => {
            const error = await page.evaluate(async (overrides) => {
              try {
                await window.zebgen.createSwapInvite({
                  contract: 'asa',
                  asset: { id: '10458941', amount: '1250000', decimals: 6 },
                  feePolicy: 'asa-0.5%-if-eligible',
                  reservePolicy: 'return-to-ali',
                  xmrAmount: '2000000000',
                  deadlineUnit: 'round',
                  t0: 70007300,
                  t1: 70014500,
                  ...overrides,
                });
                return null;
              } catch (failure) {
                return failure.message;
              }
            }, changes);
            assert.match(error, /Invalid swap invite terms/);
            assert.equal(
              context.pages().length,
              openPages,
              'Malformed terms must not open approval',
            );
          },
        );
      }
      await page.getByRole('button', { name: 'I am the USDC holder', exact: true }).click();
      await page
        .getByRole('button', { name: 'Create swap invitation as the USDC holder?', exact: true })
        .click();
      assert.equal(await page.getByLabel('Swap asset', { exact: true }).inputValue(), '10458941');
      await page.getByLabel('USDC amount', { exact: true }).fill('1.25');
      await page.getByLabel('XMR amount', { exact: true }).fill('0.002');
      await page.getByRole('button', { name: 'Continue to deadlines', exact: true }).click();
      await page.getByLabel(/^Timing preset/).selectOption({ label: 'Balanced' });
      const approvalOpened = context.waitForEvent('page');
      await page.getByRole('button', { name: 'Create Swap Invite', exact: true }).click();
      const approval = await approvalOpened;
      assert.equal(new URL(approval.url()).host, new URL(worker.url()).host);
      await approval
        .getByRole('heading', { name: 'Authenticate LeakSwap Offer', exact: true })
        .waitFor();
      await approval.getByText('USDC (ID 10458941)', { exact: true }).waitFor();
      const logo = approval.locator('img[data-asset-logo="10458941"]');
      await logo.evaluate((image) => image.decode());
      assert.ok(await logo.evaluate((image) => image.naturalWidth > 0));
      await approval.getByText('1.25', { exact: true }).waitFor();
      await approval.getByText('0.00625 in the same ASA', { exact: true }).waitFor();
      await approval.getByText('0.002000000000', { exact: true }).waitFor();
      await approval.getByText('Round 70007300', { exact: true }).waitFor();
      await approval.getByText('Round 70014500', { exact: true }).waitFor();
      assert.deepEqual(await page.evaluate(() => window.__testInviteRequest), {
        contract: 'asa',
        asset: { id: '10458941', amount: '1250000', decimals: 6 },
        feePolicy: 'asa-0.5%-if-eligible',
        reservePolicy: 'return-to-ali',
        xmrAmount: '2000000000',
        deadlineUnit: 'round',
        t0: 70007300,
        t1: 70014500,
      });
      assert.equal(await approval.locator('#external-secret').inputValue(), '');
      assert.equal(
        await approval
          .getByRole('button', { name: 'Unlock and Approve', exact: true })
          .isDisabled(),
        true,
      );
      await approval.screenshot({
        path: '/tmp/zebgen-usdc-invite-real-approval.png',
        fullPage: true,
      });
      await approval.getByRole('button', { name: 'Deny', exact: true }).click();
      await page
        .getByText(/reject|denied|declined/i)
        .last()
        .waitFor();
      const closingOpened = context.waitForEvent('page');
      await page.getByRole('button', { name: 'Create Swap Invite', exact: true }).click();
      const closing = await closingOpened;
      await closing
        .getByRole('heading', { name: 'Authenticate LeakSwap Offer', exact: true })
        .waitFor();
      await closing.close();
      await page
        .getByText(/closed|cancelled|canceled/i)
        .last()
        .waitFor();
      const retryOpened = context.waitForEvent('page');
      await page.getByRole('button', { name: 'Create Swap Invite', exact: true }).click();
      const retry = await retryOpened;
      await retry.locator('#external-secret').fill('incorrect-disposable-wallet-password');
      await retry.getByRole('button', { name: 'Unlock and Approve', exact: true }).click();
      await retry.locator('p.error').waitFor();
      assert.equal(await page.evaluate(() => window.__testSignedInvite ?? null), null);
      await retry.locator('#external-secret').fill(secret);
      await retry.getByRole('button', { name: 'Unlock and Approve', exact: true }).click();
      await page.waitForFunction(() => window.__testSignedInvite?.offer?.signature);
      const result = await page.evaluate(() => window.__testSignedInvite);
      const parsed = await parseHandshakeLink(result.link);
      await verifyHandshake(parsed, algosdk.decodeAddress(sender).publicKey);
      assert.equal(parsed.kind, 'invite');
      assert.equal(parsed.payload.contract, 'asa');
      assert.deepEqual(parsed.payload.asset, { id: '10458941', amount: '1250000', decimals: 6 });
      assert.equal(parsed.payload.xmrAmount, '2000000000');
      assert.equal(parsed.payload.t0, 70007300);
      assert.equal(parsed.payload.t1, 70014500);
      assert.equal(parsed.payload.algoGenesisHash, genesisHash);
      assert.equal(parsed.payload.moneroNetwork, 'stagenet');
      assert.deepEqual(await worker.evaluate(() => globalThis.__testUnexpectedRpc), []);
      const terms = await page.evaluate(() => window.__testInviteRequest);
      await t.test(
        'browser restart preserves identity and creates a fresh independently verifiable swap share',
        async (restartTest) => {
          await context.close();
          context = await launchContext();
          context.setDefaultTimeout(15000);
          const restartedWorker = await configureWorker();
          await installNetworkRoutes();
          const resumedPage = await context.newPage();
          resumedPage.on('pageerror', (error) => failures.push(error.message));
          await resumedPage.goto(swapUrl);
          await resumedPage.waitForFunction(() => window.zebgen?.isZebgen === true);
          await resumedPage.getByRole('button', { name: 'Next asset', exact: true }).click();
          await resumedPage
            .getByRole('button', { name: 'Confirm swap pair?', exact: true })
            .click();
          const connectionOpened = context.waitForEvent('page');
          await resumedPage
            .getByRole('button', { name: 'Connect Zebgen Wallet', exact: true })
            .click();
          const connection = await connectionOpened;
          await connection.getByRole('button', { name: 'Allow', exact: true }).click();
          const approvalOpened = context.waitForEvent('page');
          await resumedPage.evaluate((params) => {
            window.zebgen.createSwapInvite(params).then(
              (result) => {
                window.__testRestartResult = result;
              },
              (error) => {
                window.__testRestartError = error.message;
              },
            );
          }, terms);
          const approval = await approvalOpened;
          await approval.locator('#external-secret').fill(secret);
          await approval.getByRole('button', { name: 'Unlock and Approve', exact: true }).click();
          await resumedPage.waitForFunction(
            () => window.__testRestartResult || window.__testRestartError,
          );
          assert.equal(await resumedPage.evaluate(() => window.__testRestartError ?? null), null);
          const restartedResult = await resumedPage.evaluate(() => window.__testRestartResult);
          const restartedOffer = await parseHandshakeLink(restartedResult.link);
          await verifyHandshake(restartedOffer, algosdk.decodeAddress(sender).publicKey);
          assert.equal(restartedOffer.payload.aliAlgoAddress, sender);
          assert.deepEqual(restartedOffer.payload.asset, parsed.payload.asset);
          assert.notEqual(restartedOffer.payload.offerId, parsed.payload.offerId);
          assert.notEqual(
            restartedOffer.payload.aliPublicSpendKey,
            parsed.payload.aliPublicSpendKey,
          );
          const approveRequest = async (method, params, expectedError) => {
            const opened = context.waitForEvent('page');
            await resumedPage.evaluate(
              ({ method, params }) => {
                window.__testSigningResult = null;
                window.__testSigningError = null;
                window.zebgen[method](params).then(
                  (result) => {
                    window.__testSigningResult = result;
                  },
                  (error) => {
                    window.__testSigningError = error.message;
                  },
                );
              },
              { method, params },
            );
            const popup = await opened;
            await popup.locator('#external-secret').fill(secret);
            await popup.getByRole('button', { name: 'Unlock and Approve', exact: true }).click();
            if (expectedError) {
              await popup.locator('p.error').waitFor();
              assert.match(await popup.locator('p.error').innerText(), expectedError);
              await popup.getByRole('button', { name: 'Deny', exact: true }).click();
            }
            try {
              await resumedPage.waitForFunction(
                () => window.__testSigningResult || window.__testSigningError,
              );
            } catch (error) {
              if (!popup.isClosed())
                console.error(
                  'Browser signing approval failed',
                  await popup.locator('p.error').allTextContents(),
                );
              throw error;
            }
            if (expectedError) {
              assert.equal(await resumedPage.evaluate(() => window.__testSigningResult), null);
              return null;
            }
            assert.equal(await resumedPage.evaluate(() => window.__testSigningError), null);
            return resumedPage.evaluate(() => window.__testSigningResult);
          };
          const counterparty = algosdk.generateAccount();
          const digest = await offerDigest(restartedOffer.payload);
          const acceptancePayload = {
            contract: 'asa',
            offerDigest: digest,
            xinAlgoAddress: counterparty.addr.toString(),
            xinPublicSpendKey: Buffer.from(ed25519.Point.BASE.multiply(7n).toBytes()).toString(
              'hex',
            ),
            xinPrivateViewKey: '0b' + '00'.repeat(31),
          };
          const acceptance = {
            kind: 'accept',
            payload: acceptancePayload,
            signature: Buffer.from(
              ed25519.sign(
                handshakeSigningBytes('accept', acceptancePayload),
                counterparty.sk.slice(0, 32),
              ),
            ).toString('hex'),
          };
          await approveRequest('confirmSwapAcceptance', {
            link: await buildHandshakeUrl(swapUrl, acceptance),
          });
          const sponsor = artifactApi.agreementSponsorLogicSig(123n, {
            offer: restartedOffer,
            acceptance,
          });
          const globalState = [
            [
              'aliAlgoAddr',
              { bytes: Buffer.from(algosdk.decodeAddress(sender).publicKey).toString('base64') },
            ],
            ['xinAlgoAddr', { bytes: Buffer.from(counterparty.addr.publicKey).toString('base64') }],
            [
              'aliXternalPK',
              {
                bytes: Buffer.from(restartedOffer.payload.aliPublicSpendKey, 'hex').toString(
                  'base64',
                ),
              },
            ],
            [
              'xinXternalPK',
              { bytes: Buffer.from(acceptancePayload.xinPublicSpendKey, 'hex').toString('base64') },
            ],
            ['t0', { uint: restartedOffer.payload.t0 }],
            ['t1', { uint: restartedOffer.payload.t1 }],
            ['swapAsset', { uint: 10458941 }],
            ['quantity', { uint: 1250000 }],
            ['initialized', { uint: 1 }],
            ['aliReady', { uint: 0 }],
          ].map(([key, value]) => ({ key: Buffer.from(key).toString('base64'), value }));
          refundFixture = {
            round: 70014500,
            optedIn: true,
            sponsorBalance: 320000,
            sponsor: sponsor.address().toString(),
            appAddress: algosdk.getApplicationAddress(123n).toString(),
            application: {
              id: 123,
              params: {
                creator: sender,
                'approval-program': asaCanonical.byteCode.approval,
                'clear-state-program': asaCanonical.byteCode.clear,
                'global-state': globalState,
                'global-state-schema': { 'num-uint': 6, 'num-byte-slice': 4 },
              },
            },
          };
          await restartedWorker.evaluate(
            ({ globalState, approval, clear, sender, sponsor }) => {
              const previousFetch = globalThis.fetch;
              globalThis.__testRefundState = {
                round: 70014500,
                optedIn: true,
                sponsorBalance: 320000,
              };
              globalThis.fetch = async (input, init) => {
                const url = new URL(
                  typeof input === 'string' || input instanceof URL ? input : input.url,
                );
                const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
                if (url.origin === 'https://testnet-api.algonode.cloud' && method === 'GET') {
                  const state = globalThis.__testRefundState;
                  if (url.pathname === '/v2/status')
                    return Response.json({ 'last-round': state.round });
                  if (url.pathname === '/v2/applications/123')
                    return Response.json({
                      id: 123,
                      params: {
                        creator: sender,
                        'approval-program': approval,
                        'clear-state-program': clear,
                        'global-state': globalState,
                        'global-state-schema': { 'num-uint': 6, 'num-byte-slice': 4 },
                      },
                    });
                  if (url.pathname.startsWith('/v2/accounts/')) {
                    const address = url.pathname.split('/').at(-1);
                    return Response.json({
                      address,
                      amount: address === sponsor ? state.sponsorBalance : 10000000,
                      'amount-without-pending-rewards': 10000000,
                      'min-balance': 200000,
                      round: state.round,
                      status: 'Offline',
                      assets:
                        address === sender && !state.optedIn
                          ? []
                          : [{ 'asset-id': 10458941, amount: 1250000, 'is-frozen': false }],
                    });
                  }
                }
                return previousFetch(input, init);
              };
            },
            {
              globalState,
              approval: asaCanonical.byteCode.approval,
              clear: asaCanonical.byteCode.clear,
              sender,
              sponsor: sponsor.address().toString(),
            },
          );
          const punishParams = (optIn, fee = 12000n, assetId = 10458941n) => {
            const suggestedParams = {
              fee: 0n,
              flatFee: true,
              minFee: 1000n,
              firstValid: 70014500n,
              lastValid: 70015500n,
              genesisHash: new Uint8Array(Buffer.from(genesisHash, 'base64')),
            };
            const group = [
              algosdk.makePaymentTxnWithSuggestedParamsFromObject({
                sender: sponsor.address(),
                receiver: sender,
                amount: 0n,
                closeRemainderTo: sender,
                suggestedParams,
              }),
              ...(optIn
                ? [
                    algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
                      sender,
                      receiver: sender,
                      amount: 0n,
                      assetIndex: assetId,
                      suggestedParams,
                    }),
                  ]
                : []),
              algosdk.makeApplicationDeleteTxnFromObject({
                sender,
                appIndex: 123n,
                appArgs: [algosdk.ABIMethod.fromSignature('punishRefund()void').getSelector()],
                foreignAssets: [10458941n],
                suggestedParams: { ...suggestedParams, fee },
              }),
            ];
            algosdk.assignGroupID(group);
            return {
              agreementDigest: digest,
              agreementAppId: '123',
              indexesToSign: optIn ? [1, 2] : [1],
              txns: group.map((txn) =>
                Buffer.from(algosdk.encodeUnsignedTransaction(txn)).toString('base64'),
              ),
            };
          };
          for (const optIn of [false, true])
            await restartTest.test(
              `real browser signs ASA punish refund; recipient opt-in=${optIn}`,
              async () => {
                refundFixture.optedIn = !optIn;
                await restartedWorker.evaluate((optedIn) => {
                  globalThis.__testRefundState.optedIn = optedIn;
                }, !optIn);
                const params = punishParams(optIn);
                const signed = await approveRequest('signAlgorandTransactions', params);
                assert.equal(signed.signedTxns.length, optIn ? 2 : 1);
                for (const [position, bytes] of signed.signedTxns.entries()) {
                  const transaction = algosdk.decodeSignedTransaction(
                    new Uint8Array(Buffer.from(bytes, 'base64')),
                  );
                  assert.equal(
                    ed25519.verify(
                      transaction.sig,
                      transaction.txn.bytesToSign(),
                      algosdk.decodeAddress(sender).publicKey,
                    ),
                    true,
                  );
                  const unsigned = algosdk.decodeUnsignedTransaction(
                    new Uint8Array(
                      Buffer.from(params.txns[params.indexesToSign[position]], 'base64'),
                    ),
                  );
                  assert.equal(transaction.txn.txID(), unsigned.txID());
                }
              },
            );
          await restartTest.test(
            'real browser rejects ASA punish fee drain and wrong opt-in asset',
            async () => {
              await approveRequest(
                'signAlgorandTransactions',
                punishParams(false, 20001n),
                /unusually high fee/,
              );
              await approveRequest(
                'signAlgorandTransactions',
                punishParams(true, 12000n, 31566704n),
                /authenticated asset/,
              );
            },
          );
          assert.deepEqual(
            await restartedWorker.evaluate(() => globalThis.__testUnexpectedRpc),
            [],
          );
        },
      );
      assert.ok(rpcRequests.includes(`/v2/accounts/${sender}`));
      assert.ok(rpcRequests.includes('/v2/status'));
      assert.deepEqual(unexpectedRequests, []);
      assert.deepEqual(failures, []);
    } finally {
      await context?.close();
      await rm(profile, { recursive: true, force: true });
    }
  },
);
