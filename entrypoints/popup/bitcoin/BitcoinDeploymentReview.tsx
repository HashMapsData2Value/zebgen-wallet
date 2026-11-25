import algosdk from 'algosdk';
import type {
  BitcoinDeploymentParams,
  PreparedBitcoinDeployment,
} from '../../../lib/bitcoin/wallet/deploySwap';
import { formatAtomic } from '../../../lib/wallet/formatAtomic';
import { bitcoinDeploymentCreatorReserve } from '../../../lib/bitcoin/deployment';

export default function BitcoinDeploymentReview({
  params,
  prepared,
}: {
  params: BitcoinDeploymentParams;
  prepared: PreparedBitcoinDeployment | null;
}) {
  const transaction = prepared ? algosdk.decodeUnsignedTransaction(prepared.unsigned) : null;
  const offer = prepared?.agreement.offer.payload;
  return (
    <section className="bitcoin-handshake-review" aria-label="Bitcoin swap deployment">
      <dl className="swap-facts">
        <dt>Agreement digest</dt>
        <dd className="address">{params.agreementDigest}</dd>
        <dt>Approved fee limit</dt>
        <dd>{formatAtomic(params.maxFeeMicroAlgos, 6)} ALGO</dd>
        {offer && transaction ? (
          <>
            <dt>{offer.escrow.contract === 'asa-secp256k1' ? 'ASA' : 'ALGO'} holder</dt>
            <dd className="address">{offer.aliAlgoAddress}</dd>
            <dt>BTC holder</dt>
            <dd className="address">{prepared.agreement.acceptance.payload.xinAlgoAddress}</dd>
            <dt>Algorand genesis</dt>
            <dd className="address">{offer.algoGenesisHash}</dd>
            <dt>Bitcoin network</dt>
            <dd>{offer.bitcoin.network}</dd>
            <dt>Agreed BTC amount</dt>
            <dd>{formatAtomic(offer.satoshis, 8)} BTC</dd>
            {offer.escrow.contract === 'asa-secp256k1' ? (
              <>
                <dt>ASA ID</dt>
                <dd>{offer.escrow.asset.id}</dd>
                <dt>Agreed ASA quantity</dt>
                <dd>{formatAtomic(offer.escrow.asset.amount, offer.escrow.asset.decimals)} ASA</dd>
                <dt>Escrow reserve recipient</dt>
                <dd className="address">{offer.aliAlgoAddress}</dd>
              </>
            ) : (
              <>
                <dt>Agreed ALGO amount</dt>
                <dd>{formatAtomic(offer.escrow.amount, 6)} ALGO</dd>
              </>
            )}
            <dt>Bitcoin confirmations</dt>
            <dd>{offer.policy.confirmations}</dd>
            <dt>Claim deadline</dt>
            <dd>Round {offer.t0}</dd>
            <dt>Punish deadline</dt>
            <dd>Round {offer.t1}</dd>
            <dt>Deployment fee</dt>
            <dd>{formatAtomic(transaction.fee.toString(), 6)} ALGO</dd>
            <dt>Creator minimum balance</dt>
            <dd>
              {formatAtomic(bitcoinDeploymentCreatorReserve(offer.escrow.contract).toString(), 6)}{' '}
              ALGO
            </dd>
            <dt>Transaction ID</dt>
            <dd className="address">{transaction.txID()}</dd>
            <dt>Last valid round</dt>
            <dd>{transaction.lastValid.toString()}</dd>
          </>
        ) : null}
      </dl>
      <p>
        {prepared?.reserved
          ? 'Resume the previously reserved deployment. A second application will not be created.'
          : offer?.escrow.contract === 'asa-secp256k1'
            ? 'Create the agreed ASA/BTC contract. The escrow and Bitcoin deposit remain unfunded.'
            : 'Create the agreed native ALGO/BTC contract. The escrow and Bitcoin deposit remain unfunded.'}
      </p>
    </section>
  );
}
