// Older wallets used 100,000 and will no longer unlock; acceptable while the wallet is testnet-only.
const PBKDF2_ITERATIONS = 600_000;

function asArrayBufferView(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

export async function deriveAesKeyFromPassword(password: string, salt: Uint8Array) {
  const safeSalt = asArrayBufferView(salt);
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveKey'],
  );

  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: safeSalt as BufferSource,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptSeed(seedBytes: Uint8Array, password: string) {
  const salt = asArrayBufferView(crypto.getRandomValues(new Uint8Array(16)));
  const iv = asArrayBufferView(crypto.getRandomValues(new Uint8Array(12)));
  const safeSeedBytes = asArrayBufferView(seedBytes);
  const key = await deriveAesKeyFromPassword(password, salt);

  const encryptedSeed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    key,
    safeSeedBytes as BufferSource,
  );

  return { encryptedSeed, salt, iv };
}

export async function decryptSeed(
  encryptedSeed: ArrayBuffer,
  password: string,
  salt: Uint8Array,
  iv: Uint8Array,
) {
  const safeIv = asArrayBufferView(iv);
  const key = await deriveAesKeyFromPassword(password, salt);
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: safeIv as BufferSource },
    key,
    encryptedSeed,
  );

  return new Uint8Array(decrypted);
}

// The single on-disk format for every encrypted wallet record.
export interface SealedRecord {
  version: 1;
  ciphertext: number[];
  salt: number[];
  iv: number[];
}

const byteArray = (value: unknown, min: number, max: number): value is number[] =>
  Array.isArray(value) &&
  value.length >= min &&
  value.length <= max &&
  Array.from(value).every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255);

export async function sealRecord(value: unknown, secret: string): Promise<SealedRecord> {
  const plaintext = new TextEncoder().encode(JSON.stringify(value));
  try {
    const encrypted = await encryptSeed(plaintext, secret);
    return {
      version: 1,
      ciphertext: Array.from(new Uint8Array(encrypted.encryptedSeed)),
      salt: Array.from(encrypted.salt),
      iv: Array.from(encrypted.iv),
    };
  } finally {
    plaintext.fill(0);
  }
}

export async function openRecord<T>(
  envelope: unknown,
  secret: string,
  unavailable = 'Encrypted wallet record is unavailable or damaged.',
): Promise<T> {
  const sealed = envelope as Record<string, unknown> | null | undefined;
  if (
    !sealed ||
    typeof sealed !== 'object' ||
    Array.isArray(sealed) ||
    Object.keys(sealed).sort().join(',') !== 'ciphertext,iv,salt,version' ||
    sealed.version !== 1 ||
    !byteArray(sealed.ciphertext, 16, 8_000_000) ||
    !byteArray(sealed.salt, 16, 16) ||
    !byteArray(sealed.iv, 12, 12)
  )
    throw new Error(unavailable);
  const plaintext = await decryptSeed(
    new Uint8Array(sealed.ciphertext).buffer,
    secret,
    new Uint8Array(sealed.salt),
    new Uint8Array(sealed.iv),
  );
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)) as T;
  } finally {
    plaintext.fill(0);
  }
}

export async function deriveLockVerifier(secret: string, salt: Uint8Array) {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    'PBKDF2',
    false,
    ['deriveBits'],
  );

  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: asArrayBufferView(salt) as BufferSource,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    256,
  );

  return new Uint8Array(bits);
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) {
    return false;
  }

  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }

  return diff === 0;
}
