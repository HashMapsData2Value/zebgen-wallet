import algosdk from 'algosdk';
import type { ApplicationModel, FakeApplication, Ledger } from './algorandNode';

// LeakSwap's application state as its ABI methods change it. Rules the contract enforces are
// exercised by the LocalNet e2e suite; here only effects Zebgen later reads back are modelled.
// The ASA treasury fee is not modelled.
const methods = Object.fromEntries(
  [
    'createApplication(byte[],account,byte[],uint64,uint64)void',
    'createApplication(byte[],account,byte[],uint64,uint64,asset,uint64)void',
    'initializeEscrow(pay)void',
    'setReady(pay)void',
    'leakyClaim(byte[],pay)void',
    'leakyClaim(byte[])void',
    'leakyRefund(byte[],pay)void',
    'leakyRefund(byte[])void',
    'punishRefund(pay)void',
    'punishRefund()void',
  ].map((signature) => {
    const method = algosdk.ABIMethod.fromSignature(signature);
    return [algosdk.bytesToHex(method.getSelector()), method];
  }),
);

const address = (bytes: Uint8Array) => algosdk.encodeAddress(bytes);

function settle(ledger: Ledger, app: FakeApplication, appId: bigint, recipient: string) {
  const escrow = algosdk.getApplicationAddress(appId).toString();
  const ali = address(app.globals.aliAlgoAddr as Uint8Array);
  if ('swapAsset' in app.globals) {
    const asset = BigInt(app.globals.swapAsset as bigint);
    const held = ledger.holding(escrow, asset)?.amount ?? 0n;
    if (held) ledger.transferAsset(escrow, recipient, asset, held);
    ledger.close(escrow, ali);
  } else ledger.close(escrow, recipient);
}

export const leakSwapContract: ApplicationModel = (ledger, group, index, appId) => {
  const txn = group[index];
  const call = txn.applicationCall!;
  const method = methods[algosdk.bytesToHex(call.appArgs[0] ?? new Uint8Array())];
  if (!method) throw new Error('logic eval error: unknown LeakSwap method');
  const app = ledger.applications.get(appId)!;
  const args = method.args
    .filter((arg) => !algosdk.abiTypeIsTransaction(arg.type))
    .map((arg, position) => {
      const encoded = call.appArgs[position + 1];
      if (arg.type === 'account') {
        const slot = Number(encoded[0]);
        return slot === 0 ? txn.sender.publicKey : call.accounts[slot - 1].publicKey;
      }
      if (arg.type === 'asset') return call.foreignAssets[Number(encoded[0])];
      // algosdk's ABI decoder misreads views into a larger buffer, which msgpack yields.
      return (arg.type as algosdk.ABIType).decode(encoded.slice());
    });
  switch (method.name) {
    case 'createApplication': {
      const [aliKey, xin, xinKey, t0, t1, asset, quantity] = args;
      app.globals = {
        aliAlgoAddr: txn.sender.publicKey,
        xinAlgoAddr: xin as Uint8Array,
        aliXternalPK: Uint8Array.from(aliKey as number[]),
        xinXternalPK: Uint8Array.from(xinKey as number[]),
        t0: t0 as bigint,
        t1: t1 as bigint,
        aliReady: 0n,
        ...(asset === undefined
          ? {}
          : { swapAsset: asset as bigint, quantity: quantity as bigint, initialized: 0n }),
      };
      return;
    }
    case 'initializeEscrow': {
      const escrow = algosdk.getApplicationAddress(appId).toString();
      (ledger.account(escrow).assets ??= []).push({
        id: BigInt(app.globals.swapAsset as bigint),
        amount: 0n,
      });
      app.globals.initialized = 1n;
      return;
    }
    case 'setReady':
      if (app.globals.aliReady === 1n) throw new Error('logic eval error: already ready');
      app.globals.aliReady = 1n;
      return;
    case 'leakyClaim':
      return settle(ledger, app, appId, address(app.globals.xinAlgoAddr as Uint8Array));
    default:
      return settle(ledger, app, appId, address(app.globals.aliAlgoAddr as Uint8Array));
  }
};
