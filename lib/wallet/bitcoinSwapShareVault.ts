import { browser } from 'wxt/browser';
import algosdk from 'algosdk';
import {
  canonicalBitcoinOffer,
  bitcoinOfferDigest,
  type BitcoinSwapOffer,
} from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import {
  getSecp256k1PublicKey,
  combineSecp256k1PublicKeys,
} from 'leakswap-utils/dist/secp256k1.js';
import { deriveActiveSeedAlgoAddressAtIndex } from './algoWallet';
import { getNetworkSettings } from '../network/networkStore';
import { verifyAlgorandGenesis } from '../network/chainIdentity';
import { bytesToBase64 } from '../provider/base64';
import { swapOrigin } from '../provider/swapOrigin.ts';
import { decryptSeed, encryptSeed } from './seedVault';

type Role = 'ali' | 'xin';
interface BitcoinShareRecord {
  version: 1;
  role: Role;
  offer: BitcoinSwapOffer;
  algoAddress: string;
  origin: string;
  publicKey: string;
  privateKey: string;
}

const PREFIX = 'leakswapBitcoinShare:';
const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

function privateBytes(value: string): Uint8Array {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value))
    throw new Error('Invalid Bitcoin swap private share.');
  return Uint8Array.from(value.match(/../g)!, (byte) => parseInt(byte, 16));
}

function storageKey(record: Pick<BitcoinShareRecord, 'offer' | 'role' | 'algoAddress'>): string {
  return `${PREFIX}${bitcoinOfferDigest(record.offer)}:${record.role}:${record.algoAddress}`;
}

async function binding(value: BitcoinSwapOffer, role: Role, origin: string, secret: string) {
  const offer = canonicalBitcoinOffer(value);
  if (role !== 'ali' && role !== 'xin') throw new Error('Invalid Bitcoin swap share role.');
  const site = swapOrigin(origin);
  const settings = await getNetworkSettings();
  const endpoint = settings.algorand.algod;
  const params = await new algosdk.Algodv2(endpoint.token, endpoint.server, endpoint.port)
    .getTransactionParams()
    .do();
  verifyAlgorandGenesis(settings.algorand.network, params.genesisID ?? '', endpoint.server);
  const { algoAddress } = await deriveActiveSeedAlgoAddressAtIndex(secret, 0);
  if (
    !params.genesisHash ||
    bytesToBase64(params.genesisHash) !== offer.algoGenesisHash ||
    (role === 'ali' ? algoAddress !== offer.aliAlgoAddress : algoAddress === offer.aliAlgoAddress)
  )
    throw new Error('Bitcoin swap share does not match the active Algorand identity and network.');
  return { offer, role, algoAddress, origin: site };
}

async function readRecord(key: string, secret: string): Promise<BitcoinShareRecord> {
  const envelope = (await browser.storage.local.get(key))[key] as
    | Record<string, unknown>
    | undefined;
  const bytes = (value: unknown): value is number[] =>
    Array.isArray(value) &&
    value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255);
  if (
    !envelope ||
    typeof envelope !== 'object' ||
    Array.isArray(envelope) ||
    envelope.version !== 1 ||
    Object.keys(envelope).sort().join(',') !== 'ciphertext,iv,salt,version' ||
    !bytes(envelope.ciphertext) ||
    envelope.ciphertext.length < 16 ||
    envelope.ciphertext.length > 12000 ||
    !bytes(envelope.salt) ||
    envelope.salt.length !== 16 ||
    !bytes(envelope.iv) ||
    envelope.iv.length !== 12
  )
    throw new Error('Bitcoin swap share is unavailable or damaged.');
  const plaintext = await decryptSeed(
    new Uint8Array(envelope.ciphertext).buffer,
    secret,
    new Uint8Array(envelope.salt),
    new Uint8Array(envelope.iv),
  );
  try {
    const record = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(plaintext),
    ) as BitcoinShareRecord;
    if (
      !record ||
      Object.keys(record).sort().join(',') !==
        'algoAddress,offer,origin,privateKey,publicKey,role,version' ||
      record.version !== 1 ||
      !['ali', 'xin'].includes(record.role) ||
      !algosdk.isValidAddress(record.algoAddress) ||
      swapOrigin(record.origin) !== record.origin ||
      storageKey(record) !== key
    )
      throw new Error('Invalid Bitcoin swap share record.');
    const privateKey = privateBytes(record.privateKey);
    try {
      if (
        hex(getSecp256k1PublicKey(privateKey)) !== record.publicKey ||
        (record.role === 'ali'
          ? record.publicKey !== record.offer.aliPublicKey ||
            record.algoAddress !== record.offer.aliAlgoAddress
          : record.algoAddress === record.offer.aliAlgoAddress)
      )
        throw new Error('Bitcoin swap share keys do not match their saved context.');
    } finally {
      privateKey.fill(0);
    }
    return record;
  } finally {
    plaintext.fill(0);
  }
}

function assertBinding(
  record: BitcoinShareRecord,
  expected: Awaited<ReturnType<typeof binding>>,
): void {
  if (
    record.origin !== expected.origin ||
    record.algoAddress !== expected.algoAddress ||
    record.role !== expected.role ||
    bitcoinOfferDigest(record.offer) !== bitcoinOfferDigest(expected.offer)
  )
    throw new Error('Bitcoin swap share does not match the requesting origin and agreement.');
}

export async function storeBitcoinSwapShare(
  offer: BitcoinSwapOffer,
  role: Role,
  origin: string,
  privateKey: Uint8Array,
  secret: string,
): Promise<{ publicKey: string; offerDigest: string }> {
  if (!(privateKey instanceof Uint8Array)) throw new Error('Invalid Bitcoin swap private share.');
  const candidate = privateKey.slice();
  try {
    return await navigator.locks.request('leakswap-bitcoin-share-vault', async () => {
      const expected = await binding(offer, role, origin, secret);
      const publicKey = hex(getSecp256k1PublicKey(candidate));
      if (role === 'ali' && publicKey !== expected.offer.aliPublicKey)
        throw new Error('Bitcoin Ali share does not match the authenticated offer.');
      const key = storageKey(expected);
      const entries = await browser.storage.local.get(null);
      if (entries[key] !== undefined) {
        const previous = await readRecord(key, secret);
        assertBinding(previous, expected);
        return { publicKey: previous.publicKey, offerDigest: bitcoinOfferDigest(previous.offer) };
      }
      for (const saved of Object.keys(entries).filter((key) => key.startsWith(PREFIX))) {
        const previous = await readRecord(saved, secret);
        if (previous.publicKey.slice(0, 64) === publicKey.slice(0, 64))
          throw new Error('Use a fresh dedicated Bitcoin share for each swap.');
      }
      if (role === 'xin') {
        combineSecp256k1PublicKeys(
          Uint8Array.from(expected.offer.aliPublicKey.match(/../g)!, (byte) => parseInt(byte, 16)),
          getSecp256k1PublicKey(candidate),
        );
      }
      const record: BitcoinShareRecord = {
        ...expected,
        version: 1,
        publicKey,
        privateKey: hex(candidate),
      };
      const plaintext = new TextEncoder().encode(JSON.stringify(record));
      try {
        const encrypted = await encryptSeed(plaintext, secret);
        await browser.storage.local.set({
          [key]: {
            version: 1,
            ciphertext: Array.from(new Uint8Array(encrypted.encryptedSeed)),
            salt: Array.from(encrypted.salt),
            iv: Array.from(encrypted.iv),
          },
        });
      } finally {
        plaintext.fill(0);
      }
      return { publicKey, offerDigest: bitcoinOfferDigest(expected.offer) };
    });
  } finally {
    candidate.fill(0);
  }
}

export async function unlockBitcoinSwapShare(
  offer: BitcoinSwapOffer,
  role: Role,
  origin: string,
  expectedPublicKey: string,
  secret: string,
): Promise<Uint8Array> {
  const expected = await binding(offer, role, origin, secret);
  const record = await readRecord(storageKey(expected), secret);
  assertBinding(record, expected);
  if (record.publicKey !== expectedPublicKey)
    throw new Error('Bitcoin swap share does not match the authenticated public key.');
  return privateBytes(record.privateKey);
}
