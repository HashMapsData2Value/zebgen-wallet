import algosdk from 'algosdk';
import {
  canonicalBitcoinOffer,
  bitcoinOfferDigest,
  verifyBitcoinHandshake,
  verifyBitcoinSwapAgreement,
  type BitcoinHandshake,
} from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import {
  getSecp256k1PublicKey,
  combineSecp256k1PublicKeys,
} from 'leakswap-utils/dist/secp256k1.js';
import { swapOrigin } from '../../provider/swapOrigin.ts';
import type { SwapBackupAdapter } from '../../chains/contracts.ts';
import {
  assertBitcoinDeploymentJournal,
  MAX_BITCOIN_DEPLOYMENT_FEE,
  type BitcoinDeploymentJournal,
} from '../deployment.ts';
import { assertBitcoinFundingJournal, type BitcoinFundingJournal } from '../funding.ts';
import { assertBitcoinLifecycleJournal, type BitcoinLifecycleJournal } from '../swapLifecycle.ts';

function validateShare(key: string, record: Record<string, unknown>): void {
  if (
    Object.keys(record).sort().join(',') !==
      'algoAddress,offer,origin,privateKey,publicKey,role,version' ||
    record.version !== 1 ||
    !['ali', 'xin'].includes(record.role as string) ||
    typeof record.algoAddress !== 'string' ||
    !algosdk.isValidAddress(record.algoAddress) ||
    typeof record.origin !== 'string' ||
    swapOrigin(record.origin) !== record.origin ||
    typeof record.privateKey !== 'string' ||
    !/^[0-9a-f]{64}$/.test(record.privateKey) ||
    typeof record.publicKey !== 'string' ||
    !/^[0-9a-f]{128}$/.test(record.publicKey)
  )
    throw new Error('Invalid backed-up Bitcoin share.');
  const offer = canonicalBitcoinOffer(record.offer);
  if (
    key !== `leakswapBitcoinShare:${bitcoinOfferDigest(offer)}:${record.role}:${record.algoAddress}`
  )
    throw new Error('Bitcoin share storage key does not match its context.');
  const privateKey = Uint8Array.from(record.privateKey.match(/../g)!, (byte) => parseInt(byte, 16));
  try {
    const publicKey = getSecp256k1PublicKey(privateKey);
    const encoded = Array.from(publicKey, (byte) => byte.toString(16).padStart(2, '0')).join('');
    if (
      encoded !== record.publicKey ||
      (record.role === 'ali'
        ? record.algoAddress !== offer.aliAlgoAddress || record.publicKey !== offer.aliPublicKey
        : record.algoAddress === offer.aliAlgoAddress)
    )
      throw new Error('Bitcoin share keys do not match the backed-up party.');
    if (record.role === 'xin')
      combineSecp256k1PublicKeys(
        Uint8Array.from(offer.aliPublicKey.match(/../g)!, (byte) => parseInt(byte, 16)),
        publicKey,
      );
  } finally {
    privateKey.fill(0);
  }
}

function validateHandshake(key: string, record: Record<string, unknown>) {
  const parts =
    /^leakswapBitcoinHandshake:([A-Za-z0-9+/]{43}=):([A-Z2-7]{58}):([0-9a-f]{64}):(invite|accept|accepted)$/.exec(
      key,
    );
  if (
    !parts ||
    record.version !== 1 ||
    Object.keys(record).sort().join(',') !==
      (parts[4] === 'invite' ? 'offer,origin,version' : 'acceptance,offer,origin,version') ||
    typeof record.origin !== 'string' ||
    swapOrigin(record.origin) !== record.origin
  )
    throw new Error('Invalid backed-up Bitcoin handshake.');
  const offer = record.offer as Extract<BitcoinHandshake, { kind: 'bitcoin-invite' }>;
  verifyBitcoinHandshake(offer);
  if (offer.kind !== 'bitcoin-invite') throw new Error('Invalid backed-up Bitcoin offer.');
  const acceptance = record.acceptance as Extract<BitcoinHandshake, { kind: 'bitcoin-accept' }>;
  if (parts[4] !== 'invite') verifyBitcoinSwapAgreement({ offer, acceptance });
  const role = parts[4] === 'accept' ? 'xin' : 'ali';
  const address = role === 'ali' ? offer.payload.aliAlgoAddress : acceptance.payload.xinAlgoAddress;
  if (
    parts[1] !== offer.payload.algoGenesisHash ||
    parts[2] !== address ||
    parts[3] !== bitcoinOfferDigest(offer.payload)
  )
    throw new Error('Bitcoin handshake storage key does not match its signed context.');
  return {
    role,
    address,
    digest: parts[3],
    publicKey: role === 'ali' ? offer.payload.aliPublicKey : acceptance.payload.xinPublicKey,
  };
}

export const bitcoinSwapBackupAdapter: SwapBackupAdapter = {
  prefixes: [
    'leakswapBitcoinShare:',
    'leakswapBitcoinHandshake:',
    'leakswapBitcoinDeployment:',
    'leakswapBitcoinFunding:',
    'leakswapBitcoinInitialization:',
    'leakswapBitcoinLifecycle:',
  ],
  sharePrefixes: ['leakswapBitcoinShare:'],
  validateRecord(key, value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('Invalid swap backup record.');
    const record = value as Record<string, unknown>;
    if (key.startsWith('leakswapBitcoinLifecycle:')) {
      if (
        record.version !== 1 ||
        typeof record.agreementDigest !== 'string' ||
        !/^[0-9a-f]{64}$/.test(record.agreementDigest) ||
        typeof record.algoGenesisHash !== 'string' ||
        !/^[A-Za-z0-9+/]{43}=$/.test(record.algoGenesisHash) ||
        typeof record.algoAddress !== 'string' ||
        !algosdk.isValidAddress(record.algoAddress) ||
        typeof record.origin !== 'string' ||
        swapOrigin(record.origin) !== record.origin ||
        typeof record.appId !== 'string' ||
        !/^[1-9][0-9]{0,19}$/.test(record.appId) ||
        key !==
          `leakswapBitcoinLifecycle:${record.algoGenesisHash}:${record.agreementDigest}:${record.algoAddress}`
      )
        throw new Error('Invalid backed-up Bitcoin lifecycle journal.');
    } else if (key.startsWith('leakswapBitcoinShare:')) validateShare(key, record);
    else if (
      key.startsWith('leakswapBitcoinDeployment:') ||
      key.startsWith('leakswapBitcoinFunding:') ||
      key.startsWith('leakswapBitcoinInitialization:')
    ) {
      const initialization = key.startsWith('leakswapBitcoinInitialization:');
      const funding = key.startsWith('leakswapBitcoinFunding:') || initialization;
      if (
        record.version !== 1 ||
        typeof record.agreementDigest !== 'string' ||
        !/^[0-9a-f]{64}$/.test(record.agreementDigest) ||
        typeof record.algoGenesisHash !== 'string' ||
        !/^[A-Za-z0-9+/]{43}=$/.test(record.algoGenesisHash) ||
        typeof record.algoAddress !== 'string' ||
        !algosdk.isValidAddress(record.algoAddress) ||
        typeof record.origin !== 'string' ||
        swapOrigin(record.origin) !== record.origin ||
        (funding ? !Array.isArray(record.unsigned) : typeof record.unsigned !== 'string') ||
        key !==
          `${initialization ? 'leakswapBitcoinInitialization' : funding ? 'leakswapBitcoinFunding' : 'leakswapBitcoinDeployment'}:${record.algoGenesisHash}:${record.agreementDigest}` ||
        (funding && (typeof record.appId !== 'string' || !/^[1-9][0-9]{0,19}$/.test(record.appId)))
      )
        throw new Error('Invalid backed-up Bitcoin deployment journal.');
    } else validateHandshake(key, record);
  },
  validateDependencies(records) {
    const publicKeys = new Set<string>();
    for (const [key, value] of records) {
      const record = value as Record<string, unknown>;
      if (key.startsWith('leakswapBitcoinLifecycle:')) {
        this.validateRecord(key, record);
        const prefix = `leakswapBitcoinHandshake:${record.algoGenesisHash}:${record.algoAddress}:${record.agreementDigest}:`;
        const accepted = (records.get(`${prefix}accepted`) ?? records.get(`${prefix}accept`)) as
          | {
              offer: Extract<BitcoinHandshake, { kind: 'bitcoin-invite' }>;
              acceptance: Extract<BitcoinHandshake, { kind: 'bitcoin-accept' }>;
              origin: string;
            }
          | undefined;
        if (!accepted)
          throw new Error('Bitcoin lifecycle backup is missing its accepted agreement.');
        assertBitcoinLifecycleJournal(
          record as unknown as BitcoinLifecycleJournal,
          { offer: accepted.offer, acceptance: accepted.acceptance },
          accepted.origin,
          record.algoAddress as string,
          BigInt(record.appId as string),
        );
      } else if (key.startsWith('leakswapBitcoinShare:')) {
        const publicKey = (record.publicKey as string).slice(0, 64);
        if (publicKeys.has(publicKey)) throw new Error('Bitcoin backup reuses a dedicated share.');
        publicKeys.add(publicKey);
      } else if (key.startsWith('leakswapBitcoinHandshake:')) {
        const context = validateHandshake(key, record);
        const share = records.get(
          `leakswapBitcoinShare:${context.digest}:${context.role}:${context.address}`,
        ) as Record<string, unknown> | undefined;
        if (!share || share.publicKey !== context.publicKey || share.origin !== record.origin)
          throw new Error('Bitcoin handshake backup is missing its matching private share.');
      } else if (
        key.startsWith('leakswapBitcoinDeployment:') ||
        key.startsWith('leakswapBitcoinFunding:') ||
        key.startsWith('leakswapBitcoinInitialization:')
      ) {
        this.validateRecord(key, record);
        const accepted = records.get(
          `leakswapBitcoinHandshake:${record.algoGenesisHash}:${record.algoAddress}:${record.agreementDigest}:accepted`,
        ) as
          | {
              offer: Extract<BitcoinHandshake, { kind: 'bitcoin-invite' }>;
              acceptance: Extract<BitcoinHandshake, { kind: 'bitcoin-accept' }>;
              origin: string;
            }
          | undefined;
        if (!accepted)
          throw new Error('Bitcoin deployment backup is missing its accepted agreement.');
        const agreement = { offer: accepted.offer, acceptance: accepted.acceptance };
        if (
          key.startsWith('leakswapBitcoinFunding:') ||
          key.startsWith('leakswapBitcoinInitialization:')
        ) {
          const deployment = records.get(
            `leakswapBitcoinDeployment:${record.algoGenesisHash}:${record.agreementDigest}`,
          ) as BitcoinDeploymentJournal | undefined;
          if (!deployment?.signed)
            throw new Error('Bitcoin funding backup is missing its signed deployment journal.');
          const transaction = assertBitcoinDeploymentJournal(
            deployment,
            agreement,
            accepted.origin,
            MAX_BITCOIN_DEPLOYMENT_FEE,
          );
          const phase = key.startsWith('leakswapBitcoinInitialization:') ? 'initialize' : 'fund';
          if (phase === 'fund' && agreement.offer.payload.escrow.contract === 'asa-secp256k1') {
            const initialization = records.get(
              `leakswapBitcoinInitialization:${record.algoGenesisHash}:${record.agreementDigest}`,
            ) as BitcoinFundingJournal | undefined;
            if (!initialization?.signed)
              throw new Error('ASA funding backup is missing its signed initialization journal.');
            assertBitcoinFundingJournal(
              initialization,
              agreement,
              accepted.origin,
              BigInt(record.appId as string),
              transaction.txID(),
              MAX_BITCOIN_DEPLOYMENT_FEE,
              'initialize',
            );
          }
          assertBitcoinFundingJournal(
            record as unknown as BitcoinFundingJournal,
            agreement,
            accepted.origin,
            BigInt(record.appId as string),
            transaction.txID(),
            MAX_BITCOIN_DEPLOYMENT_FEE,
            phase,
          );
        } else {
          assertBitcoinDeploymentJournal(
            record as unknown as BitcoinDeploymentJournal,
            agreement,
            accepted.origin,
            MAX_BITCOIN_DEPLOYMENT_FEE,
          );
        }
      }
    }
  },
};
