export interface AgreementUseIdentity {
  genesisHash: string;
  digest: string;
}

// Binds an agreement to its first verified application; the deployment journal prevents a second deploy.
export interface AgreementUseRecord extends AgreementUseIdentity {
  version: 1;
  appId: string;
}

export type AgreementUse = { appId: string };

export interface AgreementUseStore {
  withLock<T>(action: () => Promise<T>): Promise<T>;
  read(key: string): Promise<unknown>;
  write(key: string, record: AgreementUseRecord): Promise<void>;
  savedAppIds(identity: AgreementUseIdentity): Promise<string[]>;
}

export function agreementUseKey(identity: AgreementUseIdentity): string {
  if (
    !/^[A-Za-z0-9+/]{43}=$/.test(identity.genesisHash) ||
    !/^[0-9a-f]{64}$/.test(identity.digest)
  ) {
    throw new Error('Invalid agreement use identity.');
  }
  return 'leakswapAgreementUse:' + JSON.stringify([identity.genesisHash, identity.digest]);
}

function validateUse(value: unknown): asserts value is AgreementUseRecord {
  const record = value as AgreementUseRecord | null;
  if (
    !record ||
    record.version !== 1 ||
    Object.keys(record).sort().join(',') !== 'appId,digest,genesisHash,version' ||
    typeof record.appId !== 'string' ||
    !/^[1-9][0-9]*$/.test(record.appId) ||
    BigInt(record.appId) > 0xffffffffffffffffn
  )
    throw new Error('Invalid agreement use record.');
  agreementUseKey(record);
}

export function nextAgreementUse(
  identity: AgreementUseIdentity,
  previous: unknown,
  use: AgreementUse,
  savedAppIds: string[],
): AgreementUseRecord {
  const key = agreementUseKey(identity);
  let appId: string | undefined;
  if (previous !== null) {
    validateUse(previous);
    if (agreementUseKey(previous) !== key)
      throw new Error('Agreement use index does not match its identity.');
    appId = previous.appId;
  }
  for (const saved of [...savedAppIds, use.appId]) {
    validateUse({ version: 1, ...identity, appId: saved });
    if (appId !== undefined && appId !== saved)
      throw new Error('Agreement is already bound to another application.');
    appId = saved;
  }
  return { version: 1, ...identity, appId: appId! };
}

export async function reserveAgreementUse(
  store: AgreementUseStore,
  identity: AgreementUseIdentity,
  use: AgreementUse,
): Promise<void> {
  const key = agreementUseKey(identity);
  await store.withLock(async () => {
    const previous = await store.read(key);
    const record = nextAgreementUse(identity, previous, use, await store.savedAppIds(identity));
    await store.write(key, record);
  });
}
