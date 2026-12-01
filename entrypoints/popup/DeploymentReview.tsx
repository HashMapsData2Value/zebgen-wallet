import algosdk from 'algosdk';
import type { DeploySwapParams, PreparedSwapDeployment } from '../../lib/swap/deploySwap';
import { deploymentCreatorReserve } from '../../lib/swap/deployment';
import { formatAtomic } from '../../lib/wallet/formatAtomic';

export default function DeploymentReview({
  params,
  prepared,
}: {
  params: DeploySwapParams;
  prepared: PreparedSwapDeployment | null;
}) {
  const transaction = prepared ? algosdk.decodeUnsignedTransaction(prepared.unsigned) : null;
  const terms = prepared?.terms;
  const holding = terms?.asset ? 'ASA' : 'ALGO';
  return (
    <section className="bitcoin-handshake-review" aria-label="Swap deployment">
      <dl className="swap-facts">
        <dt>Agreement digest</dt>
        <dd className="address">{params.agreementDigest}</dd>
        <dt>Approved fee limit</dt>
        <dd>{formatAtomic(params.maxFeeMicroAlgos, 6)} ALGO</dd>
        {terms && transaction ? (
          <>
            <dt>{holding} holder</dt>
            <dd className="address">{terms.ali}</dd>
            <dt>{terms.chain.symbol} holder</dt>
            <dd className="address">{terms.xin}</dd>
            <dt>Algorand genesis</dt>
            <dd className="address">{terms.genesisHash}</dd>
            <dt>{terms.chain.name} network</dt>
            <dd>{terms.chain.network}</dd>
            <dt>Agreed {terms.chain.symbol} amount</dt>
            <dd>
              {formatAtomic(terms.chain.amount, terms.chain.decimals)} {terms.chain.symbol}
            </dd>
            {terms.asset ? (
              <>
                <dt>ASA ID</dt>
                <dd>{terms.asset.id}</dd>
                <dt>Agreed ASA quantity</dt>
                <dd>{formatAtomic(terms.asset.amount, terms.asset.decimals)} ASA</dd>
                <dt>Escrow reserve recipient</dt>
                <dd className="address">{terms.ali}</dd>
              </>
            ) : (
              <>
                <dt>Agreed ALGO amount</dt>
                <dd>{formatAtomic(terms.algoAmount ?? '0', 6)} ALGO</dd>
              </>
            )}
            {terms.chain.confirmations !== undefined ? (
              <>
                <dt>{terms.chain.name} confirmations</dt>
                <dd>{terms.chain.confirmations}</dd>
              </>
            ) : null}
            <dt>Claim deadline</dt>
            <dd>Round {terms.t0}</dd>
            <dt>Punish deadline</dt>
            <dd>Round {terms.t1}</dd>
            <dt>Deployment fee</dt>
            <dd>{formatAtomic(transaction.fee.toString(), 6)} ALGO</dd>
            <dt>Creator minimum balance</dt>
            <dd>{formatAtomic(deploymentCreatorReserve(terms.artifact).toString(), 6)} ALGO</dd>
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
          : terms
            ? `Create the agreed ${holding}/${terms.chain.symbol} contract. The escrow and ${terms.chain.name} deposit remain unfunded.`
            : null}
      </p>
    </section>
  );
}
