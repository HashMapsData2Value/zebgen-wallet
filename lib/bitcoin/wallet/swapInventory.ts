import { browser } from 'wxt/browser';
import { Transaction as BitcoinTransaction } from '@scure/btc-signer';
import { hexToBytes } from '@noble/hashes/utils.js';
import { decryptSeed } from '../../wallet/seedVault';
import { swapOrigin } from '../../provider/swapOrigin';
import {
  bitcoinOfferDigest,
  verifyBitcoinSwapAgreement,
  type BitcoinSwapAgreement,
} from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import {
  assertBitcoinLifecycleJournal,
  bitcoinSwapDeposit,
  type BitcoinLifecycleJournal,
} from '../swapLifecycle';

export interface SavedBitcoinSwap {
  agreement: BitcoinSwapAgreement;
  agreementDigest: string;
  algoAddress: string;
  genesisHash: string;
  origin: string;
  role: 'ali' | 'xin';
  network: string;
  address: string;
  satoshis: string;
  asset: string;
  escrow: BitcoinSwapAgreement['offer']['payload']['escrow'];
  appId: string | null;
  state: 'accepted' | 'active' | 'retained' | 'transfer-saved';
  settlementTxId: string | null;
  settlement?: { kind: 'claim' | 'refund'; txId: string; confirmedRound?: string };
  transferTxId?: string;
}

async function readRecord(value: unknown, secret: string): Promise<Record<string, unknown>> {
  const envelope = value as { version: number; ciphertext: number[]; salt: number[]; iv: number[] };
  const bytes = (entry: unknown, min: number, max = min): entry is number[] =>
    Array.isArray(entry) &&
    entry.length >= min &&
    entry.length <= max &&
    entry.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255);
  if (
    !envelope ||
    Object.keys(envelope).sort().join(',') !== 'ciphertext,iv,salt,version' ||
    envelope.version !== 1 ||
    !bytes(envelope.ciphertext, 16, 8_000_000) ||
    !bytes(envelope.salt, 16) ||
    !bytes(envelope.iv, 12)
  )
    throw new Error('Invalid encrypted Bitcoin swap inventory record.');
  const plaintext = await decryptSeed(
    new Uint8Array(envelope.ciphertext).buffer,
    secret,
    new Uint8Array(envelope.salt),
    new Uint8Array(envelope.iv),
  );
  try {
    const record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext));
    if (!record || typeof record !== 'object' || Array.isArray(record))
      throw new Error('Invalid Bitcoin swap inventory record.');
    return record;
  } finally {
    plaintext.fill(0);
  }
}

export async function listSavedBitcoinSwaps(secret: string): Promise<SavedBitcoinSwap[]> {
  const stored = await browser.storage.local.get(null);
  const rows: SavedBitcoinSwap[] = [];
  for (const [key, envelope] of Object.entries(stored)) {
    const match =
      /^leakswapBitcoinHandshake:([A-Za-z0-9+/]{43}=):([A-Z2-7]{58}):([0-9a-f]{64}):(accepted|accept)$/.exec(
        key,
      );
    if (!match) continue;
    const record = await readRecord(envelope, secret);
    if (
      record.version !== 1 ||
      Object.keys(record).sort().join(',') !== 'acceptance,offer,origin,version' ||
      typeof record.origin !== 'string' ||
      swapOrigin(record.origin) !== record.origin
    )
      throw new Error('Invalid saved Bitcoin agreement.');
    const agreement = {
      offer: record.offer,
      acceptance: record.acceptance,
    } as BitcoinSwapAgreement;
    verifyBitcoinSwapAgreement(agreement);
    const terms = agreement.offer.payload;
    const role = match[4] === 'accepted' ? 'ali' : 'xin';
    if (
      terms.algoGenesisHash !== match[1] ||
      bitcoinOfferDigest(terms) !== match[3] ||
      (role === 'ali' ? terms.aliAlgoAddress : agreement.acceptance.payload.xinAlgoAddress) !==
        match[2]
    )
      throw new Error('Saved Bitcoin agreement identity does not match its storage key.');
    const lifecycleKey = `leakswapBitcoinLifecycle:${match[1]}:${match[3]}:${match[2]}`;
    const journal =
      stored[lifecycleKey] === undefined
        ? null
        : ((await readRecord(stored[lifecycleKey], secret)) as unknown as BitcoinLifecycleJournal);
    if (journal) {
      if (typeof journal.appId !== 'string' || !/^[1-9][0-9]{0,19}$/.test(journal.appId))
        throw new Error('Invalid saved Bitcoin application ID.');
      assertBitcoinLifecycleJournal(
        journal,
        agreement,
        record.origin,
        match[2],
        BigInt(journal.appId),
      );
    }
    rows.push({
      agreement,
      agreementDigest: match[3],
      algoAddress: match[2],
      genesisHash: match[1],
      origin: record.origin,
      role,
      network: bitcoinSwapDeposit(agreement).network.network,
      address: bitcoinSwapDeposit(agreement).address,
      satoshis: terms.satoshis,
      asset: terms.escrow.contract === 'asa-secp256k1' ? `ASA ${terms.escrow.asset.id}` : 'ALGO',
      escrow: terms.escrow,
      appId: journal?.appId ?? null,
      state: journal?.recovery
        ? 'transfer-saved'
        : journal?.control
          ? 'retained'
          : journal
            ? 'active'
            : 'accepted',
      settlementTxId: journal?.control?.txId ?? journal?.recovery?.settlementTxId ?? null,
      ...(journal?.control || journal?.recovery
        ? {
            settlement: {
              kind: role === 'ali' ? ('claim' as const) : ('refund' as const),
              txId: journal.control?.txId ?? journal.recovery!.settlementTxId,
              ...(journal.control ? { confirmedRound: journal.control.round } : {}),
            },
          }
        : {}),
      ...(journal?.recovery
        ? { transferTxId: BitcoinTransaction.fromRaw(hexToBytes(journal.recovery.signed)).id }
        : {}),
    });
  }
  return rows;
}
