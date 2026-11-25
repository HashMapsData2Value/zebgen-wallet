import { browser } from 'wxt/browser';
import { bitcoinNetwork, type BitcoinNetworkIdentity } from '../network.ts';
import type { BitcoinCoreRpc } from './client.ts';

export const BITCOIN_CORE_NATIVE_HOST = 'org.zebgen.bitcoin_core';

export function createNativeCoreRpc(
  identity: BitcoinNetworkIdentity,
  send: (message: object) => Promise<unknown> = (message) =>
    browser.runtime.sendNativeMessage(BITCOIN_CORE_NATIVE_HOST, message),
): BitcoinCoreRpc {
  bitcoinNetwork(identity);
  const network = identity.network;
  return async (method, params, signal) => {
    const operationSignal = signal
      ? AbortSignal.any([
          signal,
          AbortSignal.timeout(
            ['importdescriptors', 'rescanblockchain'].includes(method) ? 1_800_000 : 15_000,
          ),
        ])
      : AbortSignal.timeout(
          ['importdescriptors', 'rescanblockchain'].includes(method) ? 1_800_000 : 15_000,
        );
    operationSignal.throwIfAborted();
    const id = crypto.randomUUID();
    const response = await new Promise<unknown>((resolve, reject) => {
      const abort = () => reject(operationSignal.reason);
      operationSignal.addEventListener('abort', abort, { once: true });
      Promise.resolve()
        .then(() => send({ version: 1, id, network, method, params }))
        .then(resolve, reject)
        .finally(() => operationSignal.removeEventListener('abort', abort));
    });
    operationSignal.throwIfAborted();
    if (!response || typeof response !== 'object' || Array.isArray(response))
      throw new Error('Invalid Bitcoin Core native response.');
    const envelope = response as Record<string, unknown>;
    if (envelope.version !== 1 || envelope.id !== id || typeof envelope.ok !== 'boolean')
      throw new Error('Invalid Bitcoin Core native response.');
    if (envelope.ok !== true)
      throw new Error('Bitcoin Core helper request failed; see local helper logs.');
    if (!Object.hasOwn(envelope, 'result'))
      throw new Error('Invalid Bitcoin Core native response.');
    return envelope.result;
  };
}
