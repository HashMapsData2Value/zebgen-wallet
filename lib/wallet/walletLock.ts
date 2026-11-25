import { getWalletMeta, setWalletMeta } from './db';
import { constantTimeEqual, deriveLockVerifier } from './seedVault';

export interface WalletAuthentication {
  authenticate(secret: string): Promise<void>;
}

export async function verifyWalletLock(
  secret: string,
  salt: Uint8Array,
  verifier: Uint8Array,
): Promise<boolean> {
  const candidate = await deriveLockVerifier(secret, salt);
  try {
    return constantTimeEqual(candidate, verifier);
  } finally {
    candidate.fill(0);
  }
}

export async function getWalletLockState(): Promise<{ isConfigured: boolean }> {
  const meta = await getWalletMeta();
  return { isConfigured: Boolean(meta?.lockSalt && meta.lockVerifier) };
}

export async function createWalletLock(secret: string): Promise<void> {
  if (secret.trim().length < 8)
    throw new Error('Use at least 8 characters for your password or PIN.');
  const meta = (await getWalletMeta()) ?? { activeSeedId: null, algoAddress: null };
  if (meta.lockSalt && meta.lockVerifier)
    throw new Error('Wallet password or PIN is already configured.');
  const lockSalt = crypto.getRandomValues(new Uint8Array(16));
  const lockVerifier = await deriveLockVerifier(secret, lockSalt);
  await setWalletMeta({ ...meta, lockSalt, lockVerifier });
}

export async function authenticateWallet(secret: string): Promise<void> {
  if (!secret.trim()) throw new Error('Password or PIN is required.');
  const meta = await getWalletMeta();
  if (!meta?.lockSalt || !meta.lockVerifier) throw new Error('Set a wallet password or PIN first.');
  if (!(await verifyWalletLock(secret, meta.lockSalt, meta.lockVerifier)))
    throw new Error('Invalid wallet password or PIN.');
}

export const walletAuthentication: WalletAuthentication = { authenticate: authenticateWallet };
