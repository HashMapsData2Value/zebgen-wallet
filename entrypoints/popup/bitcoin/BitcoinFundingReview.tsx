import algosdk from 'algosdk';
import { Fragment } from 'react';
import type {
  BitcoinFundingParams,
  PreparedBitcoinFunding,
} from '../../../lib/bitcoin/wallet/fundSwap';
import { formatAtomic } from '../../../lib/wallet/formatAtomic';

export default function BitcoinFundingReview({
  params,
  prepared,
}: {
  params: BitcoinFundingParams;
  prepared: PreparedBitcoinFunding | null;
}) {
  const transactions = prepared?.unsigned.map((value) => algosdk.decodeUnsignedTransaction(value));
  const offer = prepared?.agreement.offer.payload;
  return (
    <section className="bitcoin-handshake-review" aria-label="Bitcoin swap escrow funding">
      <dl className="swap-facts">
        <dt>Agreement digest</dt>
        <dd className="address">{params.agreementDigest}</dd>
        <dt>Approved fee limit</dt>
        <dd>{formatAtomic(params.maxFeeMicroAlgos, 6)} ALGO</dd>
        {prepared && transactions && offer ? (
          <>
            <dt>Application ID</dt>
            <dd>{prepared.appId}</dd>
            <dt>Funding phase</dt>
            <dd>
              {prepared.phase === 'initialize'
                ? 'ASA escrow initialization'
                : 'Escrow and sponsor deposit'}
            </dd>
            <dt>{offer.escrow.contract === 'asa-secp256k1' ? 'ASA holder' : 'ALGO holder'}</dt>
            <dd className="address">{offer.aliAlgoAddress}</dd>
            <dt>BTC holder</dt>
            <dd className="address">{prepared.agreement.acceptance.payload.xinAlgoAddress}</dd>
            <dt>Algorand genesis</dt>
            <dd className="address">{offer.algoGenesisHash}</dd>
            <dt>Bitcoin network</dt>
            <dd>{offer.bitcoin.network}</dd>
            <dt>Agreed BTC amount</dt>
            <dd>{formatAtomic(offer.satoshis, 8)} BTC</dd>
            <dt>Escrow address</dt>
            <dd className="address">
              {(
                transactions[0].payment?.receiver ?? transactions[0].assetTransfer!.receiver
              ).toString()}
            </dd>
            {offer.escrow.contract === 'asa-secp256k1' ? (
              <>
                <dt>ASA ID</dt>
                <dd>{offer.escrow.asset.id}</dd>
                <dt>Agreed ASA quantity</dt>
                <dd>{formatAtomic(offer.escrow.asset.amount, offer.escrow.asset.decimals)} ASA</dd>
              </>
            ) : null}
            {transactions[0].payment ? (
              <>
                <dt>
                  {prepared.phase === 'initialize'
                    ? 'Escrow opt-in reserve'
                    : 'Agreed ALGO funding'}
                </dt>
                <dd>{formatAtomic(transactions[0].payment.amount.toString(), 6)} ALGO</dd>
              </>
            ) : null}
            {transactions[1].payment ? (
              <>
                <dt>Fee sponsor address</dt>
                <dd className="address">{transactions[1].payment.receiver.toString()}</dd>
                <dt>Sponsor reserve</dt>
                <dd>{formatAtomic(transactions[1].payment.amount.toString(), 6)} ALGO</dd>
              </>
            ) : null}
            <dt>Funding fees</dt>
            <dd>
              {formatAtomic(
                transactions.reduce((total, transaction) => total + transaction.fee, 0n).toString(),
                6,
              )}{' '}
              ALGO
            </dd>
            <dt>Total ALGO debit</dt>
            <dd>
              {formatAtomic(
                transactions
                  .reduce(
                    (total, transaction) =>
                      total + (transaction.payment?.amount ?? 0n) + transaction.fee,
                    0n,
                  )
                  .toString(),
                6,
              )}{' '}
              ALGO
            </dd>
            <dt>Claim deadline</dt>
            <dd>Round {offer.t0}</dd>
            <dt>Punish deadline</dt>
            <dd>Round {offer.t1}</dd>
            <dt>Last valid round</dt>
            <dd>{transactions[0].lastValid.toString()}</dd>
            {transactions.map((transaction, index) => (
              <Fragment key={transaction.txID()}>
                <dt>Funding transaction {index + 1}</dt>
                <dd className="address">{transaction.txID()}</dd>
              </Fragment>
            ))}
          </>
        ) : null}
      </dl>
      <p>
        {prepared?.reserved
          ? 'Resume the previously reserved funding group. A second deposit is forbidden.'
          : prepared?.phase === 'initialize'
            ? 'Fund the ASA escrow reserve and opt it into the agreed asset. No ASA or Bitcoin is sent. The asset and sponsor deposit requires a separate approval after confirmation.'
            : offer?.escrow.contract === 'asa-secp256k1'
              ? 'Deposit the agreed ASA quantity and fund its fee sponsor atomically. No Bitcoin is sent and the escrow is not marked Ready. The ALGO escrow reserve returns to the agreed ASA holder at settlement.'
              : 'Fund the agreed ALGO escrow and its fee sponsor atomically. No Bitcoin is sent and the escrow is not marked Ready.'}
      </p>
    </section>
  );
}
