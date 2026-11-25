import { browser } from 'wxt/browser';
import { openRecord, sealRecord } from './seedVault';

export async function scanCheckpointStorageKey(identity: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
  return `moneroScan:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

export async function loadScanCheckpoint(
  identity: string,
  secret: string,
): Promise<unknown | undefined> {
  const key = await scanCheckpointStorageKey(identity);
  const envelope = (await browser.storage.local.get(key))[key];
  if (envelope === undefined) return undefined;
  const record = await openRecord<{ version: number; identity: string; checkpoint: unknown }>(
    envelope,
    secret,
    'Invalid Monero scan checkpoint.',
  );
  if (record.identity !== identity || record.version !== 1)
    throw new Error('Monero scan checkpoint identity mismatch.');
  return record.checkpoint;
}

export async function saveScanCheckpoint(
  identity: string,
  checkpoint: unknown,
  secret: string,
): Promise<void> {
  await browser.storage.local.set({
    [await scanCheckpointStorageKey(identity)]: await sealRecord(
      { version: 1, identity, checkpoint },
      secret,
    ),
  });
}
