import {
  decodeBitcoinHandshake,
  BITCOIN_GENESIS_HASHES,
  BITCOIN_DEFAULT_SIGNET_CHALLENGE,
} from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import type { BitcoinSwapOffer } from 'leakswap-utils/dist/bitcoinSwapHandshake.js';

export type BitcoinInviteTerms = Pick<
  BitcoinSwapOffer,
  'bitcoin' | 'escrow' | 'satoshis' | 't0' | 't1' | 'policy' | 'deadlineUnit'
>;

export type BitcoinRequestType =
  | 'listBitcoinSwaps'
  | 'createBitcoinSwapInvite'
  | 'acceptBitcoinSwapInvite'
  | 'confirmBitcoinSwapAcceptance'
  | 'deployBitcoinSwap'
  | 'fundBitcoinSwap'
  | 'manageBitcoinSwap';

export function isBitcoinRequestType(type: unknown): type is BitcoinRequestType {
  return (
    type === 'listBitcoinSwaps' ||
    type === 'createBitcoinSwapInvite' ||
    type === 'acceptBitcoinSwapInvite' ||
    type === 'confirmBitcoinSwapAcceptance' ||
    type === 'deployBitcoinSwap' ||
    type === 'fundBitcoinSwap' ||
    type === 'manageBitcoinSwap'
  );
}

export function validateBitcoinProviderRequest(type: BitcoinRequestType, value: unknown): void {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid Bitcoin request.');
  const input = value as Record<string, unknown>;
  if (type === 'listBitcoinSwaps') {
    if (Object.keys(input).length) throw new Error('Invalid saved Bitcoin swap request.');
    return;
  }
  if (type === 'manageBitcoinSwap') {
    const keys = [
      'action',
      'agreementDigest',
      'appId',
      'feeRate',
      'maxFeeMicroAlgos',
      'maxFeeSatoshis',
    ];
    if (input.settlementTxId !== undefined) keys.push('settlementTxId');
    if (input.retain !== undefined) keys.push('retain');
    if (
      Object.keys(input).sort().join(',') !== keys.sort().join(',') ||
      typeof input.agreementDigest !== 'string' ||
      !/^[0-9a-f]{64}$/.test(input.agreementDigest) ||
      typeof input.appId !== 'string' ||
      !/^[1-9][0-9]{0,19}$/.test(input.appId) ||
      BigInt(input.appId) > 0xffffffffffffffffn ||
      ![
        'deposit',
        'confirmations',
        'ready',
        'claim',
        'refund',
        'punish',
        'inspect',
        'recover',
      ].includes(input.action as string) ||
      typeof input.feeRate !== 'string' ||
      (input.feeRate !== 'auto' &&
        (!/^[1-9][0-9]{0,4}$/.test(input.feeRate) || BigInt(input.feeRate) > 10000n)) ||
      typeof input.maxFeeSatoshis !== 'string' ||
      (input.maxFeeSatoshis !== 'auto' && !/^[1-9][0-9]{0,7}$/.test(input.maxFeeSatoshis)) ||
      typeof input.maxFeeMicroAlgos !== 'string' ||
      !/^[1-9][0-9]{0,6}$/.test(input.maxFeeMicroAlgos) ||
      BigInt(input.maxFeeMicroAlgos) > 1000000n ||
      (input.retain !== undefined && (input.action !== 'recover' || input.retain !== true)) ||
      (input.settlementTxId !== undefined &&
        (!['recover', 'inspect'].includes(input.action as string) ||
          typeof input.settlementTxId !== 'string' ||
          !/^[A-Z2-7]{52}$/.test(input.settlementTxId)))
    )
      throw new Error('Invalid Bitcoin lifecycle request.');
    return;
  }
  if (type === 'deployBitcoinSwap' || type === 'fundBitcoinSwap') {
    if (
      Object.keys(input).sort().join(',') !== 'agreementDigest,maxFeeMicroAlgos' ||
      typeof input.agreementDigest !== 'string' ||
      !/^[0-9a-f]{64}$/.test(input.agreementDigest) ||
      typeof input.maxFeeMicroAlgos !== 'string' ||
      !/^[1-9][0-9]{0,6}$/.test(input.maxFeeMicroAlgos) ||
      BigInt(input.maxFeeMicroAlgos) > 1_000_000n
    )
      throw new Error('Invalid Bitcoin deployment request.');
    return;
  }
  if (type !== 'createBitcoinSwapInvite') {
    if (
      Object.keys(input).join(',') !== 'capsule' ||
      typeof input.capsule !== 'string' ||
      input.capsule.length > 24000
    )
      throw new Error('Invalid Bitcoin handshake capsule.');
    const handshake = decodeBitcoinHandshake(input.capsule);
    if (
      handshake.kind !== (type === 'acceptBitcoinSwapInvite' ? 'bitcoin-invite' : 'bitcoin-accept')
    )
      throw new Error('Incorrect Bitcoin handshake kind.');
    return;
  }
  if (
    Object.keys(input).sort().join(',') !== 'bitcoin,deadlineUnit,escrow,policy,satoshis,t0,t1' ||
    input.deadlineUnit !== 'round' ||
    typeof input.satoshis !== 'string' ||
    !/^[1-9][0-9]{0,15}$/.test(input.satoshis) ||
    BigInt(input.satoshis) > 2_100_000_000_000_000n ||
    !Number.isSafeInteger(input.t0) ||
    (input.t0 as number) <= 0 ||
    !Number.isSafeInteger(input.t1) ||
    (input.t1 as number) <= (input.t0 as number) ||
    (input.t1 as number) > 8640000000000
  )
    throw new Error('Invalid Bitcoin invite terms.');
  for (const field of ['bitcoin', 'escrow', 'policy'])
    if (!input[field] || typeof input[field] !== 'object' || Array.isArray(input[field]))
      throw new Error('Invalid Bitcoin invite terms.');
  const bitcoin = input.bitcoin as Record<string, unknown>;
  const policy = input.policy as Record<string, unknown>;
  const escrow = input.escrow as Record<string, unknown>;
  if (
    Object.keys(bitcoin).sort().join(',') !== 'genesisHash,network,signetChallenge' ||
    !['mainnet', 'signet', 'testnet4', 'regtest'].includes(bitcoin.network as string) ||
    bitcoin.genesisHash !==
      BITCOIN_GENESIS_HASHES[bitcoin.network as keyof typeof BITCOIN_GENESIS_HASHES] ||
    bitcoin.signetChallenge !==
      (bitcoin.network === 'signet' ? BITCOIN_DEFAULT_SIGNET_CHALLENGE : '') ||
    Object.keys(policy).sort().join(',') !==
      'claimSafetyRounds,confirmations,fundingSafetyRounds' ||
    !['confirmations', 'fundingSafetyRounds', 'claimSafetyRounds'].every(
      (key) => Number.isSafeInteger(policy[key]) && (policy[key] as number) > 0,
    ) ||
    !['algo-secp256k1', 'asa-secp256k1'].includes(escrow.contract as string)
  )
    throw new Error('Invalid Bitcoin network, escrow or policy.');
  if (
    (policy.confirmations as number) > 1000 ||
    (input.t1 as number) - (input.t0 as number) < (policy.claimSafetyRounds as number)
  )
    throw new Error('Invalid Bitcoin confirmation or timing policy.');
  const quantity = (amount: unknown) =>
    typeof amount === 'string' &&
    /^[1-9][0-9]{0,19}$/.test(amount) &&
    BigInt(amount) <= 0xffffffffffffffffn;
  if (escrow.contract === 'algo-secp256k1') {
    if (
      Object.keys(escrow).sort().join(',') !== 'amount,contract,feePolicy,reservePolicy' ||
      !quantity(escrow.amount) ||
      escrow.feePolicy !== 'algo-0.5%-if-eligible' ||
      escrow.reservePolicy !== 'settlement-recipient'
    )
      throw new Error('Invalid Bitcoin ALGO escrow terms.');
  } else {
    const asset = escrow.asset as Record<string, unknown> | null;
    if (
      Object.keys(escrow).sort().join(',') !== 'asset,contract,feePolicy,reservePolicy' ||
      !asset ||
      typeof asset !== 'object' ||
      Array.isArray(asset) ||
      Object.keys(asset).sort().join(',') !== 'amount,decimals,id' ||
      !quantity(asset.id) ||
      !quantity(asset.amount) ||
      asset.decimals !== 6 ||
      escrow.feePolicy !== 'asa-0.5%-if-eligible' ||
      escrow.reservePolicy !== 'return-to-ali'
    )
      throw new Error('Invalid Bitcoin ASA escrow terms.');
  }
}
