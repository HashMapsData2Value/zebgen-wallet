import { decodeBitcoinHandshake } from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import type {
  BitcoinInviteTerms,
  BitcoinRequestType,
} from '../../../lib/bitcoin/provider/requests';
import { formatAtomic } from '../../../lib/wallet/formatAtomic';

export default function BitcoinHandshakeReview({
  type,
  params,
}: {
  type: Exclude<BitcoinRequestType, 'deployBitcoinSwap'>;
  params: unknown;
}) {
  const handshake =
    type === 'createBitcoinSwapInvite'
      ? null
      : decodeBitcoinHandshake((params as { capsule: string }).capsule);
  const terms =
    type === 'createBitcoinSwapInvite'
      ? (params as BitcoinInviteTerms)
      : handshake?.kind === 'bitcoin-invite'
        ? handshake.payload
        : null;
  return (
    <section className="bitcoin-handshake-review" aria-label="Bitcoin swap agreement">
      <p>Authenticate this ALGO/ASA and BTC agreement. No funds are transferred.</p>
      {type === 'acceptBitcoinSwapInvite' && terms ? (
        <p>BTC holders need a Bitcoin {terms.bitcoin.network} wallet in Zebgen before accepting.</p>
      ) : null}
      <p className="privacy-notice">
        Only public keys and signed terms are shared. Your Bitcoin private share stays encrypted
        inside Zebgen.
      </p>
      {terms ? (
        <dl className="swap-facts">
          <dt>Bitcoin network</dt>
          <dd>{terms.bitcoin.network}</dd>
          <dt>Bitcoin genesis</dt>
          <dd className="address">{terms.bitcoin.genesisHash}</dd>
          <dt>Bitcoin amount</dt>
          <dd>{formatAtomic(terms.satoshis, 8)} BTC</dd>
          <dt>Algorand amount</dt>
          <dd>
            {terms.escrow.contract === 'algo-secp256k1'
              ? `${formatAtomic(terms.escrow.amount, 6)} ALGO`
              : `${formatAtomic(terms.escrow.asset.amount, terms.escrow.asset.decimals)} · ASA ${terms.escrow.asset.id}`}
          </dd>
          <dt>Claim deadline</dt>
          <dd>Round {terms.t0}</dd>
          <dt>Punish deadline</dt>
          <dd>Round {terms.t1}</dd>
          <dt>Required Bitcoin confirmations</dt>
          <dd>{terms.policy.confirmations}</dd>
          <dt>Funding safety margin</dt>
          <dd>{terms.policy.fundingSafetyRounds} rounds</dd>
          <dt>Claim safety margin</dt>
          <dd>{terms.policy.claimSafetyRounds} rounds</dd>
        </dl>
      ) : null}
      {handshake?.kind === 'bitcoin-invite' ? (
        <p className="address">ALGO holder: {handshake.payload.aliAlgoAddress}</p>
      ) : null}
      {handshake?.kind === 'bitcoin-accept' ? (
        <dl className="swap-facts">
          <dt>Saved offer digest</dt>
          <dd className="address">{handshake.payload.offerDigest}</dd>
          <dt>BTC holder</dt>
          <dd className="address">{handshake.payload.xinAlgoAddress}</dd>
          <dt>Combined funding script</dt>
          <dd className="address">{handshake.payload.fundingScript}</dd>
        </dl>
      ) : null}
    </section>
  );
}
