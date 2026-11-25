import type { MoneroNetworkId } from '../network/networks';
import { openRecord, sealRecord } from './seedVault.ts';

export interface CombinedAddressBinding {
  walletId: number;
  network: MoneroNetworkId;
  combinedAddress: string;
}

export interface CombinedAddressContext extends CombinedAddressBinding {
  version: 1;
  counterpartyPublicSpendKey: string;
  counterpartyPrivateViewKey: string;
  restoreHeight: number;
}

export interface ContextStorage {
  get(key: string | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<unknown>;
}

const PREFIX = 'moneroCombinedContext:';
const KEY_PATTERN = /^[0-9a-f]{64}$/i;

export function combinedContextStorageKey(binding: CombinedAddressBinding): string {
  if (
    !Number.isSafeInteger(binding.walletId) ||
    binding.walletId === 0 ||
    !['mainnet', 'testnet', 'stagenet', 'regtest'].includes(binding.network) ||
    !/^[1-9A-HJ-NP-Za-km-z]{95}$/.test(binding.combinedAddress)
  ) {
    throw new Error('Invalid combined-address context metadata.');
  }
  return PREFIX + JSON.stringify([binding.walletId, binding.network, binding.combinedAddress]);
}

export function validateCombinedContext(
  value: unknown,
  binding: CombinedAddressBinding,
): asserts value is CombinedAddressContext {
  combinedContextStorageKey(binding);
  const context = value as CombinedAddressContext | null;
  if (
    !context ||
    context.version !== 1 ||
    context.walletId !== binding.walletId ||
    context.network !== binding.network ||
    context.combinedAddress !== binding.combinedAddress ||
    typeof context.counterpartyPublicSpendKey !== 'string' ||
    !KEY_PATTERN.test(context.counterpartyPublicSpendKey) ||
    typeof context.counterpartyPrivateViewKey !== 'string' ||
    !KEY_PATTERN.test(context.counterpartyPrivateViewKey) ||
    !Number.isInteger(context.restoreHeight) ||
    context.restoreHeight < 0 ||
    context.restoreHeight > 0xffffffff
  ) {
    throw new Error('Invalid or mismatched combined-address context.');
  }
}

export async function loadCombinedContext(
  storage: ContextStorage,
  binding: CombinedAddressBinding,
  secret: string,
): Promise<CombinedAddressContext | null> {
  const key = combinedContextStorageKey(binding);
  const record = (await storage.get(key))[key];
  if (record === undefined) return null;
  const context: unknown = await openRecord(
    record,
    secret,
    'Invalid encrypted combined-address context.',
  );
  validateCombinedContext(context, binding);
  return context;
}

export async function saveCombinedContext(
  storage: ContextStorage,
  context: CombinedAddressContext,
  secret: string,
): Promise<void> {
  validateCombinedContext(context, context);
  const previous = await loadCombinedContext(storage, context, secret);
  if (
    previous &&
    (previous.counterpartyPrivateViewKey.toLowerCase() !==
      context.counterpartyPrivateViewKey.toLowerCase() ||
      previous.counterpartyPublicSpendKey.toLowerCase() !==
        context.counterpartyPublicSpendKey.toLowerCase())
  ) {
    throw new Error('Counterparty keys do not match the saved combined-address context.');
  }
  const saved: CombinedAddressContext = {
    version: 1,
    walletId: context.walletId,
    network: context.network,
    combinedAddress: context.combinedAddress,
    counterpartyPublicSpendKey: context.counterpartyPublicSpendKey.toLowerCase(),
    counterpartyPrivateViewKey: context.counterpartyPrivateViewKey.toLowerCase(),
    restoreHeight: Math.min(
      previous?.restoreHeight ?? context.restoreHeight,
      context.restoreHeight,
    ),
  };
  await storage.set({ [combinedContextStorageKey(context)]: await sealRecord(saved, secret) });
}

export async function listCombinedContextBindings(
  storage: ContextStorage,
): Promise<CombinedAddressBinding[]> {
  return Object.keys(await storage.get(null))
    .filter((key) => key.startsWith(PREFIX))
    .map((key) => {
      const [walletId, network, combinedAddress] = JSON.parse(key.slice(PREFIX.length));
      const binding = { walletId, network, combinedAddress };
      if (combinedContextStorageKey(binding) !== key)
        throw new Error('Invalid combined-address context index.');
      return binding;
    });
}
