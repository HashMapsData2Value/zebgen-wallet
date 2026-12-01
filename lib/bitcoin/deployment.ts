import algosdk from 'algosdk';
import {
  verifyBitcoinSwapAgreement,
  type BitcoinSwapAgreement,
} from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import artifact from './contracts/NativeLeakSwap.json' with { type: 'json' };
import asaArtifact from './contracts/AsaLeakSwap.json' with { type: 'json' };

export function bitcoinContractArtifact(
  contract: BitcoinSwapAgreement['offer']['payload']['escrow']['contract'],
) {
  if (contract === 'algo-secp256k1') return artifact;
  if (contract === 'asa-secp256k1') return asaArtifact;
  throw new Error('Unsupported Bitcoin escrow contract.');
}

const decode = (value: string) =>
  Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
const publicKey = (value: string) =>
  Uint8Array.from(value.match(/../g)!, (byte) => parseInt(byte, 16));
const equal = (left: Uint8Array, right: Uint8Array) =>
  left.length === right.length && left.every((byte, index) => byte === right[index]);

function assertBitcoinDeploymentPrograms(
  approval: Uint8Array,
  clear: Uint8Array,
  kind: BitcoinSwapAgreement['offer']['payload']['escrow']['contract'] = 'algo-secp256k1',
): void {
  const contract = bitcoinContractArtifact(kind);
  if (
    !equal(approval, decode(contract.approvalProgram)) ||
    !equal(clear, decode(contract.clearProgram))
  )
    throw new Error('Application does not match the agreed bundled Bitcoin contract.');
}

export function assertBitcoinSwapApplication(
  app: algosdk.modelsv2.Application,
  appId: bigint,
  agreement: BitcoinSwapAgreement,
): boolean {
  verifyBitcoinSwapAgreement(agreement);
  const offer = agreement.offer.payload;
  const contract = bitcoinContractArtifact(offer.escrow.contract);
  const params = app.params;
  if (
    appId <= 0n ||
    app.id !== appId ||
    !params ||
    params.creator.toString() !== offer.aliAlgoAddress ||
    params.globalStateSchema?.numUint !== contract.globalInts ||
    params.globalStateSchema?.numByteSlice !== contract.globalBytes ||
    params.localStateSchema?.numUint !== 0 ||
    params.localStateSchema?.numByteSlice !== 0 ||
    (params.extraProgramPages ?? 0) !== contract.extraPages
  )
    throw new Error('Bitcoin application identity or schema does not match the agreement.');
  assertBitcoinDeploymentPrograms(
    params.approvalProgram,
    params.clearStateProgram,
    offer.escrow.contract,
  );
  const state = params.globalState ?? [];
  const expectedBytes: Record<string, Uint8Array> = {
    aliAlgoAddr: algosdk.decodeAddress(offer.aliAlgoAddress).publicKey,
    xinAlgoAddr: algosdk.decodeAddress(agreement.acceptance.payload.xinAlgoAddress).publicKey,
    aliXternalPK: publicKey(offer.aliPublicKey),
    xinXternalPK: publicKey(agreement.acceptance.payload.xinPublicKey),
  };
  const expectedInts: Record<string, bigint> = { t0: BigInt(offer.t0), t1: BigInt(offer.t1) };
  if (offer.escrow.contract === 'asa-secp256k1') {
    expectedInts.swapAsset = BigInt(offer.escrow.asset.id);
    expectedInts.quantity = BigInt(offer.escrow.asset.amount);
  }
  const seen = new Set<string>();
  let ready = false;
  let initialized = false;
  for (const entry of state) {
    const key = new TextDecoder('utf-8', { fatal: true }).decode(entry.key);
    if (seen.has(key)) throw new Error('Bitcoin application has duplicate state keys.');
    seen.add(key);
    if (Object.hasOwn(expectedBytes, key)) {
      if (entry.value.type !== 1 || !equal(entry.value.bytes, expectedBytes[key]))
        throw new Error('Bitcoin application party or public key does not match the agreement.');
    } else if (Object.hasOwn(expectedInts, key)) {
      if (entry.value.type !== 2 || entry.value.uint !== expectedInts[key])
        throw new Error('Bitcoin application deadline does not match the agreement.');
    } else if (key === 'aliReady') {
      if (entry.value.type !== 2 || ![0n, 1n].includes(entry.value.uint))
        throw new Error('Invalid Bitcoin application readiness.');
      ready = entry.value.uint === 1n;
    } else if (key === 'initialized' && offer.escrow.contract === 'asa-secp256k1') {
      if (entry.value.type !== 2 || ![0n, 1n].includes(entry.value.uint))
        throw new Error('Invalid Bitcoin ASA initialization state.');
      initialized = entry.value.uint === 1n;
    } else throw new Error('Bitcoin application contains unexpected state.');
  }
  if (seen.size !== (offer.escrow.contract === 'asa-secp256k1' ? 10 : 7))
    throw new Error('Bitcoin application is missing agreed state.');
  if (offer.escrow.contract === 'asa-secp256k1' && ready && !initialized)
    throw new Error('Bitcoin ASA escrow cannot be Ready before initialization.');
  return ready;
}
