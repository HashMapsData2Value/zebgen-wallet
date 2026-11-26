import algosdk from 'algosdk';
import { bytesToHex } from '@noble/hashes/utils.js';
import artifact from '../contracts/LeakSwap.arc56.json';
import asaArtifact from '../contracts/AsaLeakSwap.json';
import sponsorTemplate from '../contracts/FeeSponsorLSig.teal?raw';
import type { SwapAgreement } from 'leakswap-utils/dist/swapAgreement.js';
import { bytesToBase64 } from '../provider/base64';
import { assembleTeal } from './tealAssembler';
import { sponsorFromParts } from '../swap/sponsorLogicSig';

export function assertAgreementPrograms(
  approval: Uint8Array,
  clear: Uint8Array,
  agreement?: SwapAgreement,
): void {
  const offer = agreement?.offer.payload;
  const expected =
    offer && 'contract' in offer && offer.contract === 'asa' ? asaArtifact : artifact;
  if (
    bytesToBase64(approval) !== expected.byteCode.approval ||
    bytesToBase64(clear) !== expected.byteCode.clear
  )
    throw new Error('Application bytecode does not match the supported LeakSwap protocol.');
}

// Assembled locally from the bundled template: no node compiler is trusted for the sponsor address.
export function agreementSponsorLogicSig(
  appId: bigint,
  agreement: SwapAgreement,
): algosdk.LogicSigAccount {
  if ('contract' in agreement.offer.payload && agreement.offer.payload.contract === 'asa')
    return sponsorFromParts(
      asaArtifact.sponsor.parts,
      appId,
      agreement.offer.payload.aliAlgoAddress,
      agreement.acceptance.payload.xinAlgoAddress,
      'Invalid ASA application ID.',
    );
  const values: Record<string, string> = {
    TMPL_APP_ID: appId.toString(),
    TMPL_ALI_ADDR: `0x${bytesToHex(algosdk.decodeAddress(agreement.offer.payload.aliAlgoAddress).publicKey)}`,
    TMPL_XIN_ADDR: `0x${bytesToHex(algosdk.decodeAddress(agreement.acceptance.payload.xinAlgoAddress).publicKey)}`,
  };
  const source = sponsorTemplate.replace(
    /\bTMPL_(?:APP_ID|ALI_ADDR|XIN_ADDR)\b/g,
    (token) => values[token],
  );
  if (/TMPL_/.test(source)) throw new Error('Sponsor template has an unfilled variable.');
  return new algosdk.LogicSigAccount(assembleTeal(source));
}

export function agreementSponsorAddress(appId: bigint, agreement: SwapAgreement): string {
  return agreementSponsorLogicSig(appId, agreement).address().toString();
}
