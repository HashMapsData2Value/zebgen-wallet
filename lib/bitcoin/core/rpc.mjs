import { readFile } from 'node:fs/promises';
import { validateCoreRequest } from './requests.mjs';
export { isPublicCoreDescriptor, validateCoreRequest } from './requests.mjs';

const maximumResponse = 900_000;
const walletName = 'zebgen-watchonly';
const walletMethods = new Set([
  'getwalletinfo',
  'getaddressinfo',
  'listunspent',
  'gettransaction',
  'listsinceblock',
  'importdescriptors',
  'listdescriptors',
  'rescanblockchain',
]);

export function createCookieCoreRpc({ endpoint, cookieFile, fetcher = globalThis.fetch }) {
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error('Invalid Bitcoin Core RPC endpoint.');
  }
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  )
    throw new Error('Bitcoin Core RPC must use a loopback HTTP endpoint without credentials.');
  if (typeof cookieFile !== 'string' || !cookieFile.startsWith('/'))
    throw new Error('Bitcoin Core cookie must use an absolute local file path.');
  let nextId = 0;
  return async (method, params = [], signal) => {
    validateCoreRequest(method, params);
    const requestSignal = signal
      ? AbortSignal.any([
          signal,
          AbortSignal.timeout(
            ['importdescriptors', 'rescanblockchain'].includes(method) ? 1_800_000 : 15_000,
          ),
        ])
      : AbortSignal.timeout(
          ['importdescriptors', 'rescanblockchain'].includes(method) ? 1_800_000 : 15_000,
        );
    requestSignal.throwIfAborted();
    const cookie = (await readFile(cookieFile, 'utf8')).trim();
    if (!/^__cookie__:[^\s:]+$/.test(cookie) || cookie.length > 512)
      throw new Error('Invalid Bitcoin Core authentication cookie.');
    requestSignal.throwIfAborted();
    const id = ++nextId;
    const requestUrl = new URL(url);
    if (walletMethods.has(method)) requestUrl.pathname = `/wallet/${walletName}`;
    const response = await fetcher(requestUrl.href, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Basic ${Buffer.from(cookie).toString('base64')}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      signal: requestSignal,
      redirect: 'error',
      cache: 'no-store',
    });
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Bitcoin Core response is empty.');
    const chunks = [];
    let size = 0;
    try {
      if (response.redirected || !response.ok)
        throw new Error(`Bitcoin Core request failed (${response.status}).`);
      while (true) {
        requestSignal.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maximumResponse)
          throw new Error('Bitcoin Core response exceeds the download limit.');
        chunks.push(value);
      }
      const envelope = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)),
      );
      if (!envelope || envelope.id !== id || envelope.jsonrpc !== '2.0')
        throw new Error('Invalid Bitcoin Core response.');
      if (envelope.error !== undefined && envelope.error !== null) {
        if (!Number.isInteger(envelope.error.code)) throw new Error('Invalid Bitcoin Core error.');
        throw new Error(`Bitcoin Core RPC error (${envelope.error.code}).`);
      }
      if (!Object.hasOwn(envelope, 'result')) throw new Error('Invalid Bitcoin Core response.');
      return envelope.result;
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    } finally {
      reader.releaseLock();
    }
  };
}
