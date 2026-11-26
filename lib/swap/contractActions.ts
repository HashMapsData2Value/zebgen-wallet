import algosdk from 'algosdk';

export type ContractAction = 'ready' | 'claim' | 'refund' | 'punish';
export const SWAP_TREASURY = 'KMRBWAK47LNYSDWH2FW3Q7BLZFXKHXURZG3SVUONHBHG5MPBNB2PIZKZBA';

export function contractActionMethod(action: ContractAction, asa: boolean) {
  return algosdk.ABIMethod.fromSignature(
    action === 'ready'
      ? 'setReady(pay)void'
      : `${{ claim: 'leakyClaim(byte[]', refund: 'leakyRefund(byte[]', punish: 'punishRefund(' }[action]}${
          asa ? '' : action === 'punish' ? 'pay' : ',pay'
        })void`,
  );
}

// One unsigned group per contract action, identical for every curve family:
// ASA terminal actions put the sponsor close-out (and optional recipient opt-in)
// before the app call; everything else passes the sponsor payment as the `pay` argument.
export function buildContractActionGroup(input: {
  appId: bigint;
  action: ContractAction;
  sender: string;
  sponsor: algosdk.LogicSigAccount;
  suggested: algosdk.SuggestedParams;
  fee: bigint;
  asset?: bigint;
  recipientOptIn?: boolean;
  signature?: Uint8Array;
  appAccounts?: string[];
  readyAmount?: bigint;
}): algosdk.Transaction[] {
  const { appId, action, sender, sponsor, suggested, asset, signature } = input;
  const unfunded = { ...suggested, flatFee: true, fee: 0n };
  const ready = action === 'ready';
  const payment = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: sponsor.address(),
    receiver: sender,
    amount: ready ? (input.readyAmount ?? 0n) : 0n,
    ...(ready ? {} : { closeRemainderTo: sender }),
    suggestedParams: unfunded,
  });
  const sponsorSigner = algosdk.makeLogicSigAccountTransactionSigner(sponsor);
  const asaTerminal = asset !== undefined && !ready;
  const composer = new algosdk.AtomicTransactionComposer();
  if (asaTerminal) {
    composer.addTransaction({ txn: payment, signer: sponsorSigner });
    if (input.recipientOptIn)
      composer.addTransaction({
        txn: algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
          sender,
          receiver: sender,
          amount: 0n,
          assetIndex: asset,
          suggestedParams: unfunded,
        }),
        signer: algosdk.makeEmptyTransactionSigner(),
      });
  }
  composer.addMethodCall({
    appID: appId,
    sender,
    signer: algosdk.makeEmptyTransactionSigner(),
    method: contractActionMethod(action, asaTerminal),
    methodArgs: [
      ...(signature ? [signature] : []),
      ...(asaTerminal ? [] : [{ txn: payment, signer: sponsorSigner }]),
    ],
    onComplete: ready
      ? algosdk.OnApplicationComplete.NoOpOC
      : algosdk.OnApplicationComplete.DeleteApplicationOC,
    appAccounts: input.appAccounts,
    appForeignAssets: asset !== undefined ? [asset] : undefined,
    suggestedParams: { ...suggested, flatFee: true, fee: input.fee },
  });
  return composer.buildGroup().map((entry) => entry.txn);
}
