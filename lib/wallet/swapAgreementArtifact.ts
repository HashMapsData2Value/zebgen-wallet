import algosdk from 'algosdk';
import { bytesToHex } from '@noble/hashes/utils.js';
import artifact from '../contracts/LeakSwap.arc56.json';
import asaArtifact from '../contracts/AsaLeakSwap.json';
import sponsorTemplate from '../contracts/FeeSponsorLSig.teal?raw';
import type { SwapAgreement } from 'leakswap-utils/dist/swapAgreement.js';
import { bytesToBase64 } from '../provider/base64';
import { assembleTeal } from './tealAssembler';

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
  if ('contract' in agreement.offer.payload && agreement.offer.payload.contract === 'asa') {
    if (appId <= 0n || appId > 0xffffffffffffffffn) throw new Error('Invalid ASA application ID.');
    const encoded: number[] = [];
    let remaining = appId;
    do {
      const byte = Number(remaining & 127n);
      remaining >>= 7n;
      encoded.push(byte | (remaining > 0n ? 128 : 0));
    } while (remaining > 0n);
    const parts = asaArtifact.sponsor.parts.map((part) =>
      (part.match(/../g) ?? []).map((byte) => parseInt(byte, 16)),
    );
    const program = Uint8Array.from([
      ...parts[0],
      ...encoded,
      ...parts[1],
      ...algosdk.decodeAddress(agreement.offer.payload.aliAlgoAddress).publicKey,
      ...parts[2],
      ...algosdk.decodeAddress(agreement.acceptance.payload.xinAlgoAddress).publicKey,
      ...parts[3],
    ]);
    return new algosdk.LogicSigAccount(program);
  }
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
