import type { BitcoinCoreRpc } from './client.ts';
import { validateCoreRequest } from './requests.mjs';

export interface BitcoinCoreConnection {
  endpoint: string;
  username: string;
  password: string;
}

export function coreEndpoint(endpoint: string): string {
  const url = new URL(endpoint.trim());
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  )
    throw new Error(
      'Bitcoin Core requires HTTPS or loopback HTTP, without URL credentials or a path.',
    );
  return url.href;
}

export function createHttpCoreRpc(
  connection: BitcoinCoreConnection,
  fetcher: typeof fetch = globalThis.fetch,
): BitcoinCoreRpc {
  const endpoint = coreEndpoint(connection.endpoint);
  if (
    !connection.username ||
    !connection.password ||
    /[:\r\n]/.test(connection.username) ||
    /[\r\n]/.test(connection.password) ||
    connection.username.length > 256 ||
    connection.password.length > 4096
  )
    throw new Error('Enter a Bitcoin Core RPC username and password.');
  const encoded = new TextEncoder().encode(`${connection.username}:${connection.password}`);
  const authorization = `Basic ${btoa(String.fromCharCode(...encoded))}`;
  encoded.fill(0);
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
  return async (method, params, signal) => {
    validateCoreRequest(method, params);
    const timeout = AbortSignal.timeout(
      ['importdescriptors', 'rescanblockchain', 'scantxoutset'].includes(method)
        ? 1_800_000
        : 15_000,
    );
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    requestSignal.throwIfAborted();
    const url = new URL(endpoint);
    if (walletMethods.has(method)) url.pathname = '/wallet/zebgen-watchonly';
    const id = crypto.randomUUID();
    const response = await fetcher(url.href, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: authorization },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      signal: requestSignal,
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
    });
    const reader = response.body?.getReader();
    try {
      if (response.status === 401 || response.status === 403)
        throw new Error(
          'Bitcoin Core RPC authentication failed. Check your username, password and RPC access settings.',
        );
      if (response.redirected || !response.ok)
        throw new Error(`Bitcoin Core request failed (${response.status}).`);
      if (!reader) throw new Error('Bitcoin Core response is empty.');
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        requestSignal.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 900_000) throw new Error('Bitcoin Core response exceeds the download limit.');
        chunks.push(value);
      }
      requestSignal.throwIfAborted();
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      let envelope;
      try {
        envelope = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      } catch {
        throw new Error('Invalid Bitcoin Core response.');
      }
      if (!envelope || envelope.id !== id || envelope.jsonrpc !== '2.0')
        throw new Error('Invalid Bitcoin Core response.');
      if (envelope.error !== undefined && envelope.error !== null) {
        if (!Number.isInteger(envelope.error.code)) throw new Error('Invalid Bitcoin Core error.');
        throw new Error(`Bitcoin Core RPC error (${envelope.error.code}).`);
      }
      if (!Object.hasOwn(envelope, 'result')) throw new Error('Invalid Bitcoin Core response.');
      return envelope.result;
    } finally {
      await reader?.cancel().catch(() => {});
      reader?.releaseLock();
    }
  };
}
