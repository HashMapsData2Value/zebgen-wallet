import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import algosdk from 'algosdk';
import * as sponsorLogicSig from '../../lib/swap/sponsorLogicSig.ts';
import * as contracts from '../../lib/swap/contracts.ts';

const moduleUrl = new URL('../../lib/wallet/swapAgreementArtifact.ts', import.meta.url);
export const canonical = contracts.swapContract('algo-ed25519');
export const asaCanonical = contracts.swapContract('asa-ed25519');
const modules = {
  algosdk,
  '../swap/sponsorLogicSig': sponsorLogicSig,
  '../swap/contracts': contracts,
  '../provider/base64': { bytesToBase64: (bytes) => Buffer.from(bytes).toString('base64') },
};
export const artifactApi = {};
runInNewContext(
  ts.transpileModule(readFileSync(moduleUrl, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText,
  {
    exports: artifactApi,
    Uint8Array,
    TextEncoder,
    require: (name) => {
      if (!(name in modules)) throw new Error(`Unexpected import: ${name}`);
      return modules[name];
    },
  },
);

export function programs(artifact) {
  return {
    approvalProgram: new Uint8Array(Buffer.from(artifact.approvalProgram, 'base64')),
    clearStateProgram: new Uint8Array(Buffer.from(artifact.clearProgram, 'base64')),
  };
}
