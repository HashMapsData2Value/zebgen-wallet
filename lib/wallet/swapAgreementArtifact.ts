import algosdk from 'algosdk';
import type { SwapAgreement } from 'leakswap-utils/dist/swapAgreement.js';
import { bytesToBase64 } from '../provider/base64';
import { sponsorFromParts } from '../swap/sponsorLogicSig';
import { swapContract } from '../swap/contracts';

const agreementContract = (agreement?: SwapAgreement) => {
  const offer = agreement?.offer.payload;
  return swapContract(
    offer && 'contract' in offer && offer.contract === 'asa' ? 'asa-ed25519' : 'algo-ed25519',
  );
};

export function assertAgreementPrograms(
  approval: Uint8Array,
  clear: Uint8Array,
  agreement?: SwapAgreement,
): void {
  const expected = agreementContract(agreement);
  if (
    bytesToBase64(approval) !== expected.approvalProgram ||
    bytesToBase64(clear) !== expected.clearProgram
  )
    throw new Error('Application bytecode does not match the supported LeakSwap protocol.');
}

// Built from the bundled precompiled template: no node compiler is trusted for the sponsor address.
export function agreementSponsorLogicSig(
  appId: bigint,
  agreement: SwapAgreement,
): algosdk.LogicSigAccount {
  const asa = 'contract' in agreement.offer.payload && agreement.offer.payload.contract === 'asa';
  return sponsorFromParts(
    agreementContract(agreement).sponsor.parts,
    appId,
    agreement.offer.payload.aliAlgoAddress,
    agreement.acceptance.payload.xinAlgoAddress,
    asa ? 'Invalid ASA application ID.' : undefined,
  );
}

export function agreementSponsorAddress(appId: bigint, agreement: SwapAgreement): string {
  return agreementSponsorLogicSig(appId, agreement).address().toString();
}
