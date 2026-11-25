import { BITCOIN_GENESIS_HASHES } from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import type { BitcoinNetworkId } from './wallet/keyMaterial.ts';

export interface BitcoinCheckpoint {
  readonly height: number;
  readonly blockHash: string;
}

export interface BitcoinCoreRecovery {
  readonly version: 1 | 2;
  readonly network: BitcoinNetworkId;
  readonly genesisHash: string;
  readonly receiving: string;
  readonly change: string;
  readonly fromHeight: number;
  readonly rangeEnd: number;
  readonly start?: BitcoinCheckpoint;
  readonly timestamp?: number;
  readonly through: BitcoinCheckpoint;
  readonly discovery?: BitcoinCoreDiscovery;
}

export interface BitcoinCoreDiscovery {
  readonly gapLimit: number;
  readonly maxRangeEnd: number;
  readonly receivingLastUsed: number | null;
  readonly changeLastUsed: number | null;
  readonly status: 'gap-found' | 'range-limit';
}

export interface BitcoinRecoveryMetadata {
  readonly version: 1;
  readonly origin: 'generated' | 'imported' | 'legacy';
  readonly birth: BitcoinCheckpoint | null;
  readonly core: BitcoinCoreRecovery | null;
}

export interface BitcoinRecoveryBackup {
  readonly version: 1;
  readonly kind: 'zebgen-bitcoin-recovery';
  readonly network: BitcoinNetworkId;
  readonly account: number;
  readonly address: string;
  readonly recovery: BitcoinRecoveryMetadata;
}

export function validateBitcoinRecoveryBackup(
  value: unknown,
  wallet: { network: BitcoinNetworkId; account: number; address: string },
): BitcoinRecoveryMetadata {
  const backup = object(value);
  if (
    backup.version !== 1 ||
    backup.kind !== 'zebgen-bitcoin-recovery' ||
    backup.network !== wallet.network ||
    backup.account !== wallet.account ||
    backup.address !== wallet.address ||
    Object.keys(backup).sort().join(',') !== 'account,address,kind,network,recovery,version'
  )
    throw new Error('Bitcoin recovery backup does not match this network, account and mnemonic.');
  return validateBitcoinRecoveryMetadata(backup.recovery, wallet.network);
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid Bitcoin recovery metadata.');
  return value as Record<string, unknown>;
}

export function validateBitcoinCheckpoint(
  value: unknown,
  network: BitcoinNetworkId,
): BitcoinCheckpoint {
  const checkpoint = object(value);
  if (
    !Number.isSafeInteger(checkpoint.height) ||
    (checkpoint.height as number) < 0 ||
    typeof checkpoint.blockHash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(checkpoint.blockHash) ||
    (checkpoint.height === 0 && checkpoint.blockHash !== BITCOIN_GENESIS_HASHES[network])
  )
    throw new Error('Invalid Bitcoin recovery checkpoint.');
  return { height: checkpoint.height as number, blockHash: checkpoint.blockHash };
}

export function validateBitcoinCoreRecovery(
  value: unknown,
  network: BitcoinNetworkId,
): BitcoinCoreRecovery {
  const recovery = object(value);
  const prefix = network === 'mainnet' ? 'xpub' : 'tpub';
  const pattern = new RegExp(
    `^wpkh\\(${prefix}[1-9A-HJ-NP-Za-km-z]{107}\\/[01]\\/\\*\\)#[a-z0-9]{8}$`,
  );
  const legacy = recovery.version === 1;
  if (
    network === 'signet' ||
    (!legacy && recovery.version !== 2) ||
    recovery.network !== network ||
    recovery.genesisHash !== BITCOIN_GENESIS_HASHES[network] ||
    !Number.isSafeInteger(recovery.fromHeight) ||
    (recovery.fromHeight as number) < 0 ||
    !Number.isSafeInteger(recovery.rangeEnd) ||
    (recovery.rangeEnd as number) < 19 ||
    (recovery.rangeEnd as number) > 9999 ||
    (legacy && (recovery.fromHeight !== 0 || recovery.rangeEnd !== 999)) ||
    typeof recovery.receiving !== 'string' ||
    typeof recovery.change !== 'string' ||
    !pattern.test(recovery.receiving) ||
    !pattern.test(recovery.change) ||
    !recovery.receiving.includes('/0/*)') ||
    !recovery.change.includes('/1/*)') ||
    recovery.receiving.split('/0/*)')[0] !== recovery.change.split('/1/*)')[0]
  )
    throw new Error('Invalid Bitcoin Core recovery metadata.');
  const through = validateBitcoinCheckpoint(recovery.through, network);
  if ((recovery.fromHeight as number) > through.height)
    throw new Error('Bitcoin recovery starts after its verified coverage.');
  let start: BitcoinCheckpoint | undefined;
  let timestamp: number | undefined;
  if (!legacy) {
    start = validateBitcoinCheckpoint(recovery.start, network);
    if (
      start.height !== recovery.fromHeight ||
      !Number.isSafeInteger(recovery.timestamp) ||
      (recovery.timestamp as number) < 0 ||
      (recovery.timestamp as number) > 0xffffffff ||
      (start.height === 0 && recovery.timestamp !== 0)
    )
      throw new Error('Invalid Bitcoin Core recovery start checkpoint.');
    timestamp = recovery.timestamp as number;
  }
  let discovery: BitcoinCoreDiscovery | undefined;
  if (recovery.discovery !== undefined) {
    const found = object(recovery.discovery);
    const lastUsed = (value: unknown) =>
      value === null ||
      (Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 0x7fffffff);
    if (
      legacy ||
      !Number.isSafeInteger(found.gapLimit) ||
      (found.gapLimit as number) < 1 ||
      (found.gapLimit as number) > 1000 ||
      !Number.isSafeInteger(found.maxRangeEnd) ||
      (found.maxRangeEnd as number) < (recovery.rangeEnd as number) ||
      (found.maxRangeEnd as number) > 9999 ||
      !lastUsed(found.receivingLastUsed) ||
      !lastUsed(found.changeLastUsed) ||
      !['gap-found', 'range-limit'].includes(found.status as string)
    )
      throw new Error('Invalid Bitcoin Core discovery metadata.');
    const requiredEnd =
      Math.max((found.receivingLastUsed as number) ?? -1, (found.changeLastUsed as number) ?? -1) +
      (found.gapLimit as number);
    if (
      (found.status === 'gap-found' && requiredEnd > (recovery.rangeEnd as number)) ||
      (found.status === 'range-limit' &&
        (requiredEnd <= (recovery.rangeEnd as number) || recovery.rangeEnd !== found.maxRangeEnd))
    )
      throw new Error('Bitcoin discovery status does not match its coverage.');
    discovery = {
      gapLimit: found.gapLimit as number,
      maxRangeEnd: found.maxRangeEnd as number,
      receivingLastUsed: found.receivingLastUsed as number | null,
      changeLastUsed: found.changeLastUsed as number | null,
      status: found.status as BitcoinCoreDiscovery['status'],
    };
  }
  return {
    version: legacy ? 1 : 2,
    network,
    genesisHash: BITCOIN_GENESIS_HASHES[network],
    receiving: recovery.receiving,
    change: recovery.change,
    fromHeight: recovery.fromHeight as number,
    rangeEnd: recovery.rangeEnd as number,
    ...(legacy ? {} : { start, timestamp }),
    through,
    ...(discovery ? { discovery: { ...discovery } } : {}),
  };
}

export function validateBitcoinRecoveryMetadata(
  value: unknown,
  network: BitcoinNetworkId,
): BitcoinRecoveryMetadata {
  const metadata = object(value);
  if (
    metadata.version !== 1 ||
    !['generated', 'imported', 'legacy'].includes(metadata.origin as string) ||
    (metadata.birth !== null && metadata.origin !== 'generated')
  )
    throw new Error('Invalid Bitcoin recovery metadata.');
  return {
    version: 1,
    origin: metadata.origin as BitcoinRecoveryMetadata['origin'],
    birth: metadata.birth === null ? null : validateBitcoinCheckpoint(metadata.birth, network),
    core: metadata.core === null ? null : validateBitcoinCoreRecovery(metadata.core, network),
  };
}
