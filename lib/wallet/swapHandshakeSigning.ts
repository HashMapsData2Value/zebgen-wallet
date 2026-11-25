import { KeyContext, XHDWalletAPI } from '@algorandfoundation/xhd-wallet-api';
import { handshakeSigningBytes, type Handshake } from 'leakswap-utils/dist/swapHandshake.js';
import {
  bitcoinHandshakeAlgoAddress,
  bitcoinHandshakeSigningBytes,
  bitcoinProofContext,
  type BitcoinHandshake,
} from 'leakswap-utils/dist/bitcoinSwapHandshake.js';

export type UnsignedBitcoinHandshake =
  | Omit<Extract<BitcoinHandshake, { kind: 'bitcoin-invite' }>, 'signature'>
  | Omit<Extract<BitcoinHandshake, { kind: 'bitcoin-accept' }>, 'signature'>;

export async function signCanonicalBitcoinSwapHandshake(
  root: Uint8Array,
  message: UnsignedBitcoinHandshake,
): Promise<Uint8Array> {
  if (
    !message ||
    typeof message !== 'object' ||
    Array.isArray(message) ||
    Object.keys(message).sort().join(',') !== 'kind,payload,possessionProof'
  )
    throw new Error('Only structured Bitcoin LeakSwap messages can be signed.');
  const context = bitcoinProofContext(message.kind, message.payload);
  const bytes = bitcoinHandshakeSigningBytes(
    message.kind,
    message.payload,
    message.possessionProof,
  );
  const domain = `LeakSwap/Bitcoin/Identity/${message.kind}/beta`;
  if (!new TextDecoder().decode(bytes).startsWith(`{"domain":"${domain}","payload":`))
    throw new Error('Only Bitcoin application-domain LeakSwap messages can be signed.');
  const wallet = new XHDWalletAPI();
  const publicKey = await wallet.keyGen(root, KeyContext.Address, 0, 0);
  if (bitcoinHandshakeAlgoAddress(publicKey) !== context.algoAddress)
    throw new Error('Bitcoin swap authentication signer does not match the active wallet.');
  return wallet.signAlgoTransaction(root, KeyContext.Address, 0, 0, bytes);
}

export async function signCanonicalSwapHandshake(
  root: Uint8Array,
  message: Omit<Handshake, 'signature'>,
): Promise<Uint8Array> {
  if (
    !message ||
    typeof message !== 'object' ||
    Array.isArray(message) ||
    Object.keys(message).sort().join(',') !== 'kind,payload'
  )
    throw new Error('Only structured LeakSwap messages can be signed.');
  const bytes = handshakeSigningBytes(message.kind, message.payload);
  const text = new TextDecoder().decode(bytes);
  const variant =
    'contract' in message.payload && message.payload.contract === 'asa' ? 'ASA' : 'v1';
  const domain = `LeakSwap/${message.kind === 'invite' ? 'Offer' : 'Acceptance'}/${variant}`;
  if (
    ['TX', 'MX', 'Program', 'ProgData'].some((prefix) => text.startsWith(prefix)) ||
    !text.startsWith(`{"domain":"${domain}","payload":`)
  ) {
    throw new Error('Only application-domain LeakSwap messages can be signed.');
  }
  const wallet = new XHDWalletAPI();
  return wallet.signAlgoTransaction(root, KeyContext.Address, 0, 0, bytes);
}
