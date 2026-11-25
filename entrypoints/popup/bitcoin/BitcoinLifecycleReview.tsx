import type {
  BitcoinLifecycleParams,
  PreparedBitcoinLifecycle,
  ReviewedBitcoinLifecycle,
} from '../../../lib/bitcoin/wallet/swapLifecycle';
import { formatAtomic } from '../../../lib/wallet/formatAtomic';

export const BITCOIN_ACTION_LABELS = {
  deposit: 'Fund BTC deposit',
  confirmations: 'Check BTC confirmations',
  ready: 'Mark ALGO escrow Ready',
  claim: 'Claim ALGO',
  refund: 'Leaky refund ALGO',
  punish: 'Punish refund ALGO',
  inspect: 'Verify Algorand settlement',
  recover: 'Recover BTC',
};

export function bitcoinActionLabel(
  action: BitcoinLifecycleParams['action'],
  prepared: PreparedBitcoinLifecycle | null,
) {
  const label = BITCOIN_ACTION_LABELS[action];
  return prepared?.agreement.offer.payload.escrow.contract === 'asa-secp256k1'
    ? label.replaceAll('ALGO', 'ASA')
    : label;
}

export default function BitcoinLifecycleReview({
  params,
  prepared,
  reviewed,
  revealingApproved,
  onRevealingApproval,
  disabled,
}: {
  params: BitcoinLifecycleParams;
  prepared: PreparedBitcoinLifecycle | null;
  reviewed: ReviewedBitcoinLifecycle | null;
  revealingApproved: boolean;
  onRevealingApproval: (value: boolean) => void;
  disabled: boolean;
}) {
  const offer = prepared?.agreement.offer.payload;
  const payment = reviewed?.payment;
  const evidence = reviewed?.evidence;
  const feeRate = reviewed?.prepared.params.feeRate ?? params.feeRate;
  const revealing = params.action === 'claim' || params.action === 'refund';
  const queries = !['refund', 'punish', 'inspect'].includes(params.action);
  return (
    <section className="bitcoin-handshake-review" aria-label="Bitcoin swap lifecycle review">
      <dl className="swap-facts">
        <dt>Operation</dt>
        <dd>{bitcoinActionLabel(params.action, prepared)}</dd>
        <dt>Agreement digest</dt>
        <dd className="address">{params.agreementDigest}</dd>
        <dt>Application ID</dt>
        <dd>{params.appId}</dd>
        {prepared && offer ? (
          <>
            <dt>{offer.escrow.contract === 'asa-secp256k1' ? 'ASA holder' : 'ALGO holder'}</dt>
            <dd className="address">{offer.aliAlgoAddress}</dd>
            <dt>BTC holder</dt>
            <dd className="address">{prepared.agreement.acceptance.payload.xinAlgoAddress}</dd>
            <dt>Algorand genesis</dt>
            <dd className="address">{offer.algoGenesisHash}</dd>
            <dt>Bitcoin network</dt>
            <dd>{offer.bitcoin.network}</dd>
            <dt>Bitcoin backend</dt>
            <dd className="address">
              {prepared.backend === 'core' ? 'Bitcoin Core RPC' : prepared.endpoint}
            </dd>
            <dt>Shared BTC deposit address</dt>
            <dd className="address">{prepared.depositAddress}</dd>
            <dt>Agreed BTC</dt>
            <dd>{formatAtomic(offer.satoshis, 8)} BTC</dd>
            <dt>{offer.escrow.contract === 'asa-secp256k1' ? 'Agreed ASA' : 'Agreed ALGO'}</dt>
            <dd>
              {offer.escrow.contract === 'algo-secp256k1'
                ? `${formatAtomic(offer.escrow.amount, 6)} ALGO`
                : `${formatAtomic(offer.escrow.asset.amount, offer.escrow.asset.decimals)} ASA`}
            </dd>
            {offer.escrow.contract === 'asa-secp256k1' ? (
              <>
                <dt>ASA ID</dt>
                <dd>{offer.escrow.asset.id}</dd>
                {reviewed?.asa ? (
                  <>
                    <dt>Current escrow holding</dt>
                    <dd>{formatAtomic(reviewed.asa.amount, offer.escrow.asset.decimals)} ASA</dd>
                  </>
                ) : null}
                <dt>ALGO reserve recipient</dt>
                <dd className="address">{offer.aliAlgoAddress}</dd>
                <dt>Claim fee</dt>
                <dd>
                  {formatAtomic(
                    String(BigInt(offer.escrow.asset.amount) / 200n),
                    offer.escrow.asset.decimals,
                  )}{' '}
                  ASA only if the treasury holding is eligible; no ASA fee on refund or punish
                </dd>
                {reviewed && ['claim', 'refund', 'punish'].includes(params.action) ? (
                  <>
                    <dt>Recipient asset opt-in</dt>
                    <dd>
                      {reviewed.recipientOptIn
                        ? 'Included: zero-amount self-transfer; additional minimum balance 0.1 ALGO'
                        : 'Existing unfrozen holding'}
                    </dd>
                  </>
                ) : null}
              </>
            ) : null}
            <dt>Required confirmations</dt>
            <dd>{offer.policy.confirmations}</dd>
            <dt>Claim deadline</dt>
            <dd>Round {offer.t0}</dd>
            <dt>Punish deadline</dt>
            <dd>Round {offer.t1}</dd>
            {prepared.wallet ? (
              <>
                <dt>Ordinary BTC wallet</dt>
                <dd className="address">{prepared.wallet.address}</dd>
              </>
            ) : null}
          </>
        ) : null}
        {!params.retain && params.action !== 'inspect' ? (
          <>
            <dt>Maximum BTC fee</dt>
            <dd>
              {params.maxFeeSatoshis === 'auto'
                ? payment
                  ? `${formatAtomic(String(payment.maxFee), 8)} BTC`
                  : 'Wallet limit: 1% of the agreed BTC, minimum 1,000 and maximum 100,000 satoshis'
                : `${formatAtomic(params.maxFeeSatoshis, 8)} BTC`}
            </dd>
            <dt>BTC fee rate</dt>
            <dd>
              {feeRate === 'auto'
                ? payment
                  ? `${payment.feeRate} sat/vB · selected backend estimate`
                  : 'Selected backend estimate · target 2 blocks'
                : `${feeRate} sat/vB`}
            </dd>
          </>
        ) : (
          <>
            <dt>BTC transaction fee</dt>
            <dd>
              {params.action === 'inspect'
                ? 'None. Settlement inspection does not move funds.'
                : 'None. The confirmed BTC stays at the recovered address.'}
            </dd>
          </>
        )}
        <dt>Maximum Algorand fee</dt>
        <dd>
          {params.action === 'inspect'
            ? 'None'
            : `${formatAtomic(params.maxFeeMicroAlgos, 6)} ALGO`}
        </dd>
        {reviewed?.settlement ? (
          <>
            <dt>Confirmed settlement</dt>
            <dd>{reviewed.settlement.kind}</dd>
            <dt>Confirmed round</dt>
            <dd>{reviewed.settlement.confirmedRound}</dd>
            <dt>Settlement transaction</dt>
            <dd className="address">{reviewed.settlement.txId}</dd>
          </>
        ) : null}
        {payment ? (
          <>
            <dt>BTC sender</dt>
            <dd className="address">{payment.sender}</dd>
            <dt>BTC recipient</dt>
            <dd className="address">{payment.recipient}</dd>
            <dt>BTC transfer</dt>
            <dd>{formatAtomic(String(payment.amount), 8)} BTC</dd>
            <dt>BTC transaction fee</dt>
            <dd>{formatAtomic(String(payment.fee), 8)} BTC</dd>
            <dt>BTC change</dt>
            <dd>{formatAtomic(String(payment.change), 8)} BTC</dd>
          </>
        ) : null}
        {evidence ? (
          <>
            <dt>Deposit status</dt>
            <dd>{evidence.status}</dd>
            <dt>Current confirmations</dt>
            <dd>
              {evidence.confirmations} / {evidence.requiredConfirmations}
            </dd>
            <dt>Bitcoin checkpoint</dt>
            <dd className="address">
              {evidence.height}: {evidence.blockHash}
            </dd>
            {evidence.txid ? (
              <>
                <dt>Deposit outpoint</dt>
                <dd className="address">
                  {evidence.txid}:{evidence.outputIndex}
                </dd>
              </>
            ) : null}
          </>
        ) : null}
        {params.settlementTxId ? (
          <>
            <dt>Counterparty settlement</dt>
            <dd className="address">{params.settlementTxId}</dd>
          </>
        ) : null}
      </dl>
      {prepared && !reviewed && queries ? (
        <p className="privacy-notice">
          Approval queries the shared deposit
          {prepared.wallet ? ' and ordinary wallet addresses' : ' address'} only through the backend
          shown above.
          {prepared.backend === 'core'
            ? ' The first swap lookup imports its public key into the local watch-only wallet and scans full history.'
            : ' This discloses the queried addresses to that server.'}
        </p>
      ) : null}
      {reviewed && revealing ? (
        <>
          <p className="error">
            Claim/refund uses a fixed-nonce signature that reveals your dedicated Bitcoin swap share
            to the Algorand node during simulation, even if settlement fails. Disclosure cannot be
            undone. Your ordinary wallet keys stay private.
          </p>
          <label htmlFor="bitcoin-revealing-approval">
            <input
              id="bitcoin-revealing-approval"
              type="checkbox"
              checked={revealingApproved}
              disabled={disabled}
              onChange={(event) => onRevealingApproval(event.target.checked)}
            />
            I approve disclosing this dedicated swap share now.
          </label>
        </>
      ) : null}
      {params.action === 'punish' ? (
        <p className="privacy-notice">
          Punish returns{' '}
          {offer?.escrow.contract === 'asa-secp256k1' ? 'ASA and the ALGO reserve' : 'ALGO'} without
          revealing a share. It does not recover or automatically refund BTC.
        </p>
      ) : null}
      {reviewed?.reserved || prepared?.reservedAction ? (
        <p className="privacy-notice">
          Resume the saved transaction only. A replacement payment or settlement is forbidden.
        </p>
      ) : null}
      {params.action === 'recover' ? (
        <p className="privacy-notice">
          {params.retain
            ? 'Recover spending control without moving BTC or revealing your own share. Keep a current swap backup. An optional transfer can be approved separately later.'
            : 'Recovered shares and the combined private key remain in Zebgen. This optional transfer sends BTC to the ordinary wallet shown above.'}
        </p>
      ) : null}
    </section>
  );
}
