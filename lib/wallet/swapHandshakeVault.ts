import algosdk from 'algosdk';
import { verifySwapAgreement, type SwapAgreement } from 'leakswap-utils/dist/swapAgreement.js';
import { browser } from 'wxt/browser';
import {
  canonicalOffer,
  buildHandshakeUrl,
  offerDigest,
  parseHandshakeLink,
  verifyHandshake,
  isAsaOffer,
  type AsaSwapOffer,
  type SignedOffer,
  type SignedAcceptance,
} from 'leakswap-utils/dist/swapHandshake.js';
import { getNetworkSettings } from '../network/networkStore';
import { listBitcoinWallets, loadBitcoinWallet } from '../bitcoin/wallet/walletVault';
import { verifyAlgorandGenesis } from '../network/chainIdentity';
import { bytesToBase64 } from '../provider/base64';
import {
  deriveActiveSeedAlgoAddressAtIndex,
  signSwapHandshake,
  signBitcoinSwapHandshake,
} from './algoWallet';
import {
  canonicalBitcoinOffer,
  bitcoinOfferDigest,
  bitcoinProofContext,
  createBitcoinKeyProof,
  bitcoinFundingScript,
  verifyBitcoinHandshake,
  verifyBitcoinSwapAgreement,
  encodeBitcoinHandshake,
  decodeBitcoinHandshake,
  type BitcoinSwapOffer,
  type BitcoinHandshake,
  type BitcoinSwapAgreement,
} from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import {
  generateSecp256k1KeyPair,
  combineSecp256k1PublicKeys,
} from 'leakswap-utils/dist/secp256k1.js';
import { storeBitcoinSwapShare, unlockBitcoinSwapShare } from './bitcoinSwapShareVault';
import { encryptSeed, decryptSeed } from './seedVault';
import { reserveSwapKey } from './swapKeyUse';
import { currentRestoreHeight } from '../monero/restoreHeight';
import {
  generateMoneroKeyMaterial,
  computeCombinedAddressWithPrivateAndPublic,
} from './moneroWallet';
import { assertSwapAffordability } from './swapAffordability';
import type { MoneroFundingControl } from '../monero/moneroDaemon';
import { findSwapShare, storeSwapShare, unlockSwapShare } from './swapShareVault';
import { assertUsablePublicSpendKey } from './spendKeyValidation';
import { assertSwapFundingTime } from './swapTimingPolicy';
import { swapOrigin } from '../provider/swapOrigin.ts';

interface AlgoInviteTerms {
  algoAmount: string;
  xmrAmount: string;
  t0: number;
  t1: number;
  deadlineUnit: 'round';
}
export type SwapInviteTerms =
  | AlgoInviteTerms
  | (Omit<AlgoInviteTerms, 'algoAmount'> &
      Pick<AsaSwapOffer, 'contract' | 'asset' | 'feePolicy' | 'reservePolicy'>);

export function validateInviteTerms(value: unknown): asserts value is SwapInviteTerms {
  const terms = value as SwapInviteTerms | null;
  const asset = terms && typeof terms === 'object' && 'asset' in terms ? terms.asset : undefined;
  if (terms && terms.deadlineUnit !== 'round')
    throw new Error(
      'Legacy timestamp invitations are no longer supported for new swaps. Request round-based terms.',
    );
  if (
    !terms ||
    typeof terms !== 'object' ||
    Array.isArray(terms) ||
    Object.keys(terms).sort().join(',') !==
      (asset
        ? 'asset,contract,deadlineUnit,feePolicy,reservePolicy,t0,t1,xmrAmount'
        : 'algoAmount,deadlineUnit,t0,t1,xmrAmount') ||
    (asset &&
      (!('contract' in terms) ||
        terms.contract !== 'asa' ||
        terms.feePolicy !== 'asa-0.5%-if-eligible' ||
        terms.reservePolicy !== 'return-to-ali' ||
        typeof asset !== 'object' ||
        Array.isArray(asset) ||
        Object.keys(asset).sort().join(',') !== 'amount,decimals,id' ||
        typeof asset.id !== 'string' ||
        !/^[1-9][0-9]{0,19}$/.test(asset.id) ||
        BigInt(asset.id) > 0xffffffffffffffffn ||
        asset.decimals !== 6)) ||
    ![
      asset ? asset.amount : 'algoAmount' in terms ? terms.algoAmount : undefined,
      terms.xmrAmount,
    ].every(
      (amount) =>
        typeof amount === 'string' &&
        /^[1-9][0-9]{0,19}$/.test(amount) &&
        BigInt(amount) <= 0xffffffffffffffffn,
    ) ||
    !Number.isSafeInteger(terms.t0) ||
    terms.t0 <= 0 ||
    !Number.isSafeInteger(terms.t1) ||
    terms.t1 <= terms.t0 ||
    terms.t1 > 8640000000000
  )
    throw new Error('Invalid swap invite terms.');
}

async function ownIdentity(secret: string) {
  const settings = await getNetworkSettings();
  const endpoint = settings.algorand.algod;
  const algod = new algosdk.Algodv2(endpoint.token, endpoint.server, endpoint.port);
  const params = await algod.getTransactionParams().do();
  verifyAlgorandGenesis(settings.algorand.network, params.genesisID ?? '', endpoint.server);
  if (!params.genesisHash) throw new Error('Algod genesis hash is unavailable.');
  const { algoAddress } = await deriveActiveSeedAlgoAddressAtIndex(secret, 0);
  return { settings, algod, algoAddress, genesisHash: bytesToBase64(params.genesisHash) };
}

export async function resolveSwapWalletId(
  digest: string | undefined,
  secret: string,
  walletId?: number,
): Promise<number> {
  if (digest) {
    await loadAcceptedSwap(digest, secret);
    const owner = await ownIdentity(secret);
    const resolved = await findSwapShare(
      {
        digest,
        genesisHash: owner.genesisHash,
        algoAddress: owner.algoAddress,
        network: owner.settings.monero.network,
      },
      secret,
    );
    if (resolved === null || (walletId !== undefined && walletId !== resolved))
      throw new Error('Swap key selection conflicts with the agreement.');
    return resolved;
  }
  throw new Error('An agreement digest is required for a dedicated swap share.');
}

async function persist(key: string, value: unknown, secret: string) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  try {
    const encrypted = await encryptSeed(bytes, secret);
    await browser.storage.local.set({
      [key]: {
        version: 1,
        ciphertext: Array.from(new Uint8Array(encrypted.encryptedSeed)),
        salt: Array.from(encrypted.salt),
        iv: Array.from(encrypted.iv),
      },
    });
  } finally {
    bytes.fill(0);
  }
}

export type BitcoinInviteTerms = Pick<
  BitcoinSwapOffer,
  'bitcoin' | 'escrow' | 'satoshis' | 't0' | 't1' | 'policy' | 'deadlineUnit'
>;

interface SavedBitcoinHandshake {
  version: 1;
  origin: string;
  offer: Extract<BitcoinHandshake, { kind: 'bitcoin-invite' }>;
  acceptance?: Extract<BitcoinHandshake, { kind: 'bitcoin-accept' }>;
}

function bitcoinRecordKey(
  owner: Awaited<ReturnType<typeof ownIdentity>>,
  digest: string,
  kind: string,
) {
  return `leakswapBitcoinHandshake:${owner.genesisHash}:${owner.algoAddress}:${digest}:${kind}`;
}

function assertBitcoinFundingTime(offer: BitcoinSwapOffer, round: number) {
  if (
    !Number.isSafeInteger(round) ||
    round < offer.createdRound ||
    round + offer.policy.fundingSafetyRounds > offer.t0
  )
    throw new Error('Insufficient Bitcoin funding safety rounds remain.');
}

async function readBitcoinHandshakeRecord(
  key: string,
  secret: string,
): Promise<SavedBitcoinHandshake | null> {
  const value = (await browser.storage.local.get(key))[key] as Record<string, unknown> | undefined;
  if (value === undefined) return null;
  const bytes = (input: unknown): input is number[] =>
    Array.isArray(input) &&
    input.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255);
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(',') !== 'ciphertext,iv,salt,version' ||
    value.version !== 1 ||
    !bytes(value.ciphertext) ||
    value.ciphertext.length < 16 ||
    value.ciphertext.length > 24000 ||
    !bytes(value.salt) ||
    value.salt.length !== 16 ||
    !bytes(value.iv) ||
    value.iv.length !== 12
  )
    throw new Error('Invalid saved Bitcoin handshake.');
  const plaintext = await decryptSeed(
    new Uint8Array(value.ciphertext).buffer,
    secret,
    new Uint8Array(value.salt),
    new Uint8Array(value.iv),
  );
  try {
    const record = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(plaintext),
    ) as SavedBitcoinHandshake;
    if (
      !record ||
      record.version !== 1 ||
      Object.keys(record).sort().join(',') !==
        (record.acceptance ? 'acceptance,offer,origin,version' : 'offer,origin,version') ||
      swapOrigin(record.origin) !== record.origin
    )
      throw new Error('Invalid saved Bitcoin handshake context.');
    verifyBitcoinHandshake(record.offer);
    if (record.offer.kind !== 'bitcoin-invite') throw new Error('Invalid saved Bitcoin offer.');
    if (record.acceptance)
      verifyBitcoinSwapAgreement({ offer: record.offer, acceptance: record.acceptance });
    return record;
  } finally {
    plaintext.fill(0);
  }
}

export async function createBitcoinSwapInvite(
  terms: BitcoinInviteTerms,
  secret: string,
  origin: string,
) {
  if (
    !terms ||
    typeof terms !== 'object' ||
    Array.isArray(terms) ||
    Object.keys(terms).sort().join(',') !== 'bitcoin,deadlineUnit,escrow,policy,satoshis,t0,t1'
  )
    throw new Error('Invalid Bitcoin invite terms.');
  const site = swapOrigin(origin);
  const owner = await ownIdentity(secret);
  const material = generateSecp256k1KeyPair();
  const hex = (bytes: Uint8Array) =>
    Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  try {
    const createdRound = Number((await owner.algod.status().do()).lastRound);
    const payload = canonicalBitcoinOffer({
      ...terms,
      chain: 'bitcoin',
      curve: 'secp256k1',
      offerId: hex(crypto.getRandomValues(new Uint8Array(16))),
      createdAt: Math.floor(Date.now() / 1000),
      createdRound,
      algoGenesisHash: owner.genesisHash,
      aliAlgoAddress: owner.algoAddress,
      aliPublicKey: hex(material.publicKey),
    });
    const digest = bitcoinOfferDigest(payload);
    await storeBitcoinSwapShare(payload, 'ali', site, material.privateKey, secret);
    const possessionProof = createBitcoinKeyProof(
      bitcoinProofContext('bitcoin-invite', payload),
      material.privateKey,
    );
    const unsigned = { kind: 'bitcoin-invite' as const, payload, possessionProof };
    const offer = { ...unsigned, signature: await signBitcoinSwapHandshake(secret, unsigned) };
    verifyBitcoinHandshake(offer);
    await persist(
      bitcoinRecordKey(owner, digest, 'invite'),
      { version: 1, origin: site, offer },
      secret,
    );
    return { offer, offerDigest: digest, capsule: encodeBitcoinHandshake(offer) };
  } finally {
    material.privateKey.fill(0);
  }
}

export async function acceptBitcoinSwapInvite(capsule: string, secret: string, origin: string) {
  const offer = decodeBitcoinHandshake(capsule);
  if (offer.kind !== 'bitcoin-invite') throw new Error('Expected a Bitcoin invite capsule.');
  const site = swapOrigin(origin);
  return navigator.locks.request('leakswap-bitcoin-handshake-accept', async () => {
    const owner = await ownIdentity(secret);
    if (
      owner.genesisHash !== offer.payload.algoGenesisHash ||
      owner.algoAddress === offer.payload.aliAlgoAddress
    )
      throw new Error('Bitcoin invitation does not match the active counterparty and network.');
    const wallets = await listBitcoinWallets();
    if (wallets.activeWalletId === null)
      throw new Error(
        'BTC holders need a Bitcoin wallet. Create or import one in Zebgen before accepting this invitation.',
      );
    const fundingWallet = await loadBitcoinWallet(wallets.activeWalletId, secret);
    if (fundingWallet.network !== offer.payload.bitcoin.network)
      throw new Error(
        `Select a Bitcoin ${offer.payload.bitcoin.network} wallet in Zebgen before accepting this invitation.`,
      );
    assertBitcoinFundingTime(offer.payload, Number((await owner.algod.status().do()).lastRound));
    const digest = bitcoinOfferDigest(offer.payload);
    const key = bitcoinRecordKey(owner, digest, 'accept');
    const saved = await readBitcoinHandshakeRecord(key, secret);
    if (
      saved &&
      (!saved.acceptance ||
        saved.acceptance.payload.xinAlgoAddress !== owner.algoAddress ||
        saved.origin !== site ||
        bitcoinOfferDigest(saved.offer.payload) !== digest)
    )
      throw new Error('Saved Bitcoin acceptance does not match the requesting origin.');
    if (saved?.acceptance) {
      const privateKey = await unlockBitcoinSwapShare(
        offer.payload,
        'xin',
        site,
        saved.acceptance.payload.xinPublicKey,
        secret,
      );
      privateKey.fill(0);
      return {
        offer: saved.offer,
        acceptance: saved.acceptance,
        capsule: encodeBitcoinHandshake(saved.acceptance),
      };
    }
    const candidate = generateSecp256k1KeyPair();
    let privateKey: Uint8Array | undefined;
    try {
      const share = await storeBitcoinSwapShare(
        offer.payload,
        'xin',
        site,
        candidate.privateKey,
        secret,
      );
      privateKey = await unlockBitcoinSwapShare(
        offer.payload,
        'xin',
        site,
        share.publicKey,
        secret,
      );
      const publicBytes = (value: string) =>
        Uint8Array.from(value.match(/../g)!, (byte) => parseInt(byte, 16));
      const combined = combineSecp256k1PublicKeys(
        publicBytes(offer.payload.aliPublicKey),
        publicBytes(share.publicKey),
      );
      const payload = {
        chain: 'bitcoin' as const,
        curve: 'secp256k1' as const,
        offerDigest: digest,
        xinAlgoAddress: owner.algoAddress,
        xinPublicKey: share.publicKey,
        fundingScript: bitcoinFundingScript(
          Array.from(combined, (byte) => byte.toString(16).padStart(2, '0')).join(''),
        ),
      };
      const possessionProof = createBitcoinKeyProof(
        bitcoinProofContext('bitcoin-accept', payload),
        privateKey,
      );
      const unsigned = { kind: 'bitcoin-accept' as const, payload, possessionProof };
      const acceptance = {
        ...unsigned,
        signature: await signBitcoinSwapHandshake(secret, unsigned),
      };
      verifyBitcoinSwapAgreement({ offer, acceptance });
      await persist(key, { version: 1, origin: site, offer, acceptance }, secret);
      return { offer, acceptance, capsule: encodeBitcoinHandshake(acceptance) };
    } finally {
      candidate.privateKey.fill(0);
      privateKey?.fill(0);
    }
  });
}

export async function confirmBitcoinSwapAcceptance(
  capsule: string,
  secret: string,
  origin: string,
): Promise<BitcoinSwapAgreement> {
  const acceptance = decodeBitcoinHandshake(capsule);
  if (acceptance.kind !== 'bitcoin-accept')
    throw new Error('Expected a Bitcoin acceptance capsule.');
  const site = swapOrigin(origin);
  return navigator.locks.request('leakswap-bitcoin-handshake-confirm', async () => {
    const owner = await ownIdentity(secret);
    const digest = acceptance.payload.offerDigest;
    const saved = await readBitcoinHandshakeRecord(
      bitcoinRecordKey(owner, digest, 'invite'),
      secret,
    );
    if (!saved || saved.origin !== site)
      throw new Error('No Bitcoin offer saved for this identity and origin.');
    const agreement = { offer: saved.offer, acceptance };
    verifyBitcoinSwapAgreement(agreement);
    assertBitcoinFundingTime(
      saved.offer.payload,
      Number((await owner.algod.status().do()).lastRound),
    );
    const privateKey = await unlockBitcoinSwapShare(
      saved.offer.payload,
      'ali',
      site,
      saved.offer.payload.aliPublicKey,
      secret,
    );
    privateKey.fill(0);
    const key = bitcoinRecordKey(owner, digest, 'accepted');
    const previous = await readBitcoinHandshakeRecord(key, secret);
    if (previous?.acceptance && encodeBitcoinHandshake(previous.acceptance) !== capsule)
      throw new Error('This Bitcoin offer already has a different accepted counterparty.');
    await persist(key, { version: 1, origin: site, ...agreement }, secret);
    return agreement;
  });
}

export async function loadAcceptedBitcoinSwap(
  digest: string,
  secret: string,
  origin: string,
): Promise<BitcoinSwapAgreement> {
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error('Invalid Bitcoin agreement digest.');
  const site = swapOrigin(origin);
  const owner = await ownIdentity(secret);
  for (const kind of ['accepted', 'accept']) {
    const record = await readBitcoinHandshakeRecord(bitcoinRecordKey(owner, digest, kind), secret);
    if (!record) continue;
    if (
      !record.acceptance ||
      record.origin !== site ||
      bitcoinOfferDigest(record.offer.payload) !== digest
    )
      throw new Error('Saved Bitcoin agreement does not match the requesting context.');
    const ali = kind === 'accepted';
    if (
      owner.algoAddress !==
      (ali ? record.offer.payload.aliAlgoAddress : record.acceptance.payload.xinAlgoAddress)
    )
      throw new Error('Bitcoin agreement does not match the active party.');
    const publicKey = ali
      ? record.offer.payload.aliPublicKey
      : record.acceptance.payload.xinPublicKey;
    const privateKey = await unlockBitcoinSwapShare(
      record.offer.payload,
      ali ? 'ali' : 'xin',
      site,
      publicKey,
      secret,
    );
    privateKey.fill(0);
    return { offer: record.offer, acceptance: record.acceptance };
  }
  throw new Error('No Bitcoin agreement saved for the active identity.');
}

export async function createSwapInvite(terms: SwapInviteTerms, secret: string, origin?: string) {
  const site = swapOrigin(origin);
  validateInviteTerms(terms);
  const owner = await ownIdentity(secret);
  const material = generateMoneroKeyMaterial(owner.settings.monero.networkType);
  const moneroRestoreHeight = (await currentRestoreHeight(owner.settings.monero)) ?? 0;
  const createdRound = Number((await owner.algod.status().do()).lastRound);
  assertSwapFundingTime({ ...terms, createdRound }, createdRound);
  const payload = canonicalOffer({
    ...terms,
    offerId: Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join(''),
    moneroRestoreHeight,
    createdRound,
    createdAt: Math.floor(Date.now() / 1000),
    algoGenesisHash: owner.genesisHash,
    moneroNetwork: owner.settings.monero.network,
    aliAlgoAddress: owner.algoAddress,
    aliPublicSpendKey: material.publicSpendKey,
    aliPrivateViewKey: material.privateViewKey,
  });
  const digest = await offerDigest(payload);
  const walletId = await storeSwapShare(
    {
      digest,
      genesisHash: owner.genesisHash,
      algoAddress: owner.algoAddress,
      network: owner.settings.monero.network,
    },
    material,
    secret,
  );
  await reserveKeys(material.publicSpendKey, digest, secret);
  const signature = await signSwapHandshake(secret, { kind: 'invite', payload });
  const offer: SignedOffer = { kind: 'invite', payload, signature };
  await persist(
    `leakswapHandshake:${owner.genesisHash}:${owner.algoAddress}:${payload.offerId}:invite`,
    { version: 1, walletId, offer, origin: site },
    secret,
  );
  return {
    offer,
    offerDigest: digest,
    link: await buildHandshakeUrl(site, offer),
  };
}

export async function acceptSwapInvite(
  link: string,
  secret: string,
  control?: MoneroFundingControl,
  origin?: string,
) {
  const site = swapOrigin(origin);
  const offer = await parseHandshakeLink(link);
  if (offer.kind !== 'invite') throw new Error('Expected a swap invite link.');
  await verifyHandshake(offer, algosdk.decodeAddress(offer.payload.aliAlgoAddress).publicKey);
  assertUsablePublicSpendKey(offer.payload.aliPublicSpendKey, 'The ALGO holder’s');
  const owner = await ownIdentity(secret);
  assertSwapFundingTime(offer.payload, Number((await owner.algod.status().do()).lastRound));
  if (
    owner.genesisHash !== offer.payload.algoGenesisHash ||
    owner.settings.monero.network !== offer.payload.moneroNetwork
  )
    throw new Error('Invite networks do not match the wallet networks.');
  if (owner.algoAddress === offer.payload.aliAlgoAddress)
    throw new Error('Use Xin’s wallet to accept this offer.');
  const digest = await offerDigest(offer.payload);
  const savedKey = `leakswapHandshake:${owner.genesisHash}:${owner.algoAddress}:${offer.payload.offerId}:accept`;
  const saved =
    (await browser.storage.local.get(savedKey))[savedKey] !== undefined
      ? await loadAcceptedSwap(digest, secret)
      : null;
  const candidate = saved
    ? await unlockSwapShare(
        await resolveSwapWalletId(digest, secret),
        secret,
        owner.settings.monero.network,
      )
    : generateMoneroKeyMaterial(owner.settings.monero.networkType);
  const combined = computeCombinedAddressWithPrivateAndPublic(
    candidate.privateSpendKey,
    candidate.privateViewKey,
    offer.payload.aliPrivateViewKey,
    offer.payload.aliPublicSpendKey,
    owner.settings.monero.networkType,
  );
  await assertSwapAffordability(owner.settings.monero, offer.payload.xmrAmount, secret, control);
  assertSwapFundingTime(offer.payload, Number((await owner.algod.status().do()).lastRound));
  if (saved) {
    return {
      ...saved,
      link: await buildHandshakeUrl(site, saved.acceptance),
    };
  }
  const walletId = await storeSwapShare(
    {
      digest,
      genesisHash: owner.genesisHash,
      algoAddress: owner.algoAddress,
      network: owner.settings.monero.network,
    },
    candidate,
    secret,
  );
  const material = await unlockSwapShare(walletId, secret, owner.settings.monero.network);
  const payload = {
    ...(isAsaOffer(offer.payload) ? { contract: 'asa' as const } : {}),
    offerDigest: digest,
    xinAlgoAddress: owner.algoAddress,
    xinPublicSpendKey: material.publicSpendKey,
    xinPrivateViewKey: material.privateViewKey,
  };
  await reserveKeys(material.publicSpendKey, payload.offerDigest, secret);
  const signature = await signSwapHandshake(secret, { kind: 'accept', payload });
  const acceptance: SignedAcceptance = { kind: 'accept', payload, signature };
  await persist(
    `leakswapHandshake:${owner.genesisHash}:${owner.algoAddress}:${offer.payload.offerId}:accept`,
    { version: 1, walletId, offer, acceptance, origin: site },
    secret,
  );
  return {
    offer,
    acceptance,
    link: await buildHandshakeUrl(site, acceptance),
  };
}

export async function confirmSwapAcceptance(link: string, secret: string) {
  const acceptance = await parseHandshakeLink(link);
  if (acceptance.kind !== 'accept') throw new Error('Expected a swap acceptance link.');
  await verifyHandshake(
    acceptance,
    algosdk.decodeAddress(acceptance.payload.xinAlgoAddress).publicKey,
  );
  assertUsablePublicSpendKey(acceptance.payload.xinPublicSpendKey, 'The XMR holder’s');
  const owner = await ownIdentity(secret);
  if (owner.algoAddress === acceptance.payload.xinAlgoAddress)
    throw new Error('Use Ali’s wallet to confirm the acceptance.');
  const prefix = `leakswapHandshake:${owner.genesisHash}:${owner.algoAddress}:`;
  const entries = await browser.storage.local.get(null);
  for (const key of Object.keys(entries).filter(
    (key) => key.startsWith(prefix) && key.endsWith(':invite'),
  )) {
    const envelope = entries[key] as {
      version: number;
      ciphertext: number[];
      salt: number[];
      iv: number[];
    };
    if (envelope.version !== 1) throw new Error('Unsupported stored handshake version.');
    const plaintext = await decryptSeed(
      new Uint8Array(envelope.ciphertext).buffer,
      secret,
      new Uint8Array(envelope.salt),
      new Uint8Array(envelope.iv),
    );
    try {
      const record = JSON.parse(new TextDecoder().decode(plaintext)) as {
        version: number;
        walletId: number;
        offer: SignedOffer;
        origin?: string;
      };
      if (record.version !== 1) continue;
      const offer = record.offer;
      if ((await offerDigest(offer.payload)) !== acceptance.payload.offerDigest) continue;
      const material = await unlockSwapShare(
        record.walletId,
        secret,
        owner.settings.monero.network,
      );
      await verifyHandshake(offer, algosdk.decodeAddress(owner.algoAddress).publicKey);
      if (
        key !== `${prefix}${offer.payload.offerId}:invite` ||
        offer.payload.aliAlgoAddress !== owner.algoAddress ||
        offer.payload.algoGenesisHash !== owner.genesisHash ||
        offer.payload.moneroNetwork !== owner.settings.monero.network ||
        offer.payload.aliPublicSpendKey !== material.publicSpendKey ||
        offer.payload.aliPrivateViewKey !== material.privateViewKey
      ) {
        throw new Error('Saved offer no longer matches the active wallets and networks.');
      }
      assertSwapFundingTime(offer.payload, Number((await owner.algod.status().do()).lastRound));
      await persist(
        `${prefix}${offer.payload.offerId}:accepted`,
        {
          version: 1,
          walletId: record.walletId,
          offer,
          acceptance,
          ...(record.origin ? { origin: swapOrigin(record.origin) } : {}),
        },
        secret,
      );
      return { offer, acceptance };
    } finally {
      plaintext.fill(0);
    }
  }
  throw new Error('No matching saved offer for this acceptance and the active wallets.');
}

export async function loadAcceptedSwap(digest: string, secret: string): Promise<SwapAgreement> {
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error('Invalid agreement digest.');
  const owner = await ownIdentity(secret);
  const prefix = `leakswapHandshake:${owner.genesisHash}:${owner.algoAddress}:`;
  const entries = await browser.storage.local.get(null);
  for (const key of Object.keys(entries).filter(
    (key) => key.startsWith(prefix) && (key.endsWith(':accept') || key.endsWith(':accepted')),
  )) {
    const envelope = entries[key] as {
      version: number;
      ciphertext: number[];
      salt: number[];
      iv: number[];
    };
    if (!envelope || envelope.version !== 1) throw new Error('Invalid saved agreement.');
    const plaintext = await decryptSeed(
      new Uint8Array(envelope.ciphertext).buffer,
      secret,
      new Uint8Array(envelope.salt),
      new Uint8Array(envelope.iv),
    );
    try {
      const record = JSON.parse(new TextDecoder().decode(plaintext)) as SwapAgreement & {
        version: number;
        walletId: number;
      };
      if (record.version !== 1 || (await offerDigest(record.offer.payload)) !== digest) continue;
      const material = await unlockSwapShare(
        record.walletId,
        secret,
        owner.settings.monero.network,
      );
      if (
        (await findSwapShare(
          {
            digest,
            genesisHash: owner.genesisHash,
            algoAddress: owner.algoAddress,
            network: owner.settings.monero.network,
          },
          secret,
        )) !== record.walletId
      )
        throw new Error('Share does not match the saved agreement.');
      await verifySwapAgreement(
        record,
        algosdk.decodeAddress(record.offer.payload.aliAlgoAddress).publicKey,
        algosdk.decodeAddress(record.acceptance.payload.xinAlgoAddress).publicKey,
      );
      const ali = owner.algoAddress === record.offer.payload.aliAlgoAddress;
      const publicSpendKey = ali
        ? record.offer.payload.aliPublicSpendKey
        : record.acceptance.payload.xinPublicSpendKey;
      const privateViewKey = ali
        ? record.offer.payload.aliPrivateViewKey
        : record.acceptance.payload.xinPrivateViewKey;
      if (
        (!ali && owner.algoAddress !== record.acceptance.payload.xinAlgoAddress) ||
        record.offer.payload.algoGenesisHash !== owner.genesisHash ||
        record.offer.payload.moneroNetwork !== owner.settings.monero.network ||
        publicSpendKey !== material.publicSpendKey ||
        privateViewKey !== material.privateViewKey ||
        key !== `${prefix}${record.offer.payload.offerId}:${ali ? 'accepted' : 'accept'}`
      )
        throw new Error('Agreement does not match the active wallets and networks.');
      await reserveKeys(material.publicSpendKey, digest, secret);
      return { offer: record.offer, acceptance: record.acceptance };
    } finally {
      plaintext.fill(0);
    }
  }
  throw new Error('No accepted agreement saved for the active wallets.');
}

async function reserveKeys(publicSpendKey: string, digest: string, secret: string): Promise<void> {
  await navigator.locks.request('leakswap-single-use-keys', async () => {
    const entries = await browser.storage.local.get(null);
    for (const key of Object.keys(entries).filter((key) => key.startsWith('leakswapHandshake:'))) {
      const encrypted = entries[key] as { ciphertext: number[]; salt: number[]; iv: number[] };
      const plaintext = await decryptSeed(
        new Uint8Array(encrypted.ciphertext).buffer,
        secret,
        new Uint8Array(encrypted.salt),
        new Uint8Array(encrypted.iv),
      );
      try {
        const record = JSON.parse(new TextDecoder().decode(plaintext)) as {
          offer: SignedOffer;
          acceptance?: SignedAcceptance;
        };
        if (
          (record.offer.payload.aliPublicSpendKey === publicSpendKey ||
            record.acceptance?.payload.xinPublicSpendKey === publicSpendKey) &&
          (await offerDigest(record.offer.payload)) !== digest
        )
          throw new Error(
            'These Monero keys have already been used for another offer. Select a fresh dedicated Monero wallet in Zebgen.',
          );
      } finally {
        plaintext.fill(0);
      }
    }
    await reserveSwapKey(browser.storage.local, publicSpendKey, digest);
  });
}
