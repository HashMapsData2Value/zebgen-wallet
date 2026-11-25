import type { Plugin } from 'vite';

export interface LocalnetAsaFixture {
  kind: 'leakswap-disposable-asa-browser-test' | 'leakswap-disposable-asa-bitcoin-browser-test';
  algodUrl: string;
  genesisId: string;
  genesisHash: string;
  treasury: string;
  outputRoot: string;
  feeMode: 'eligible' | 'missing' | 'frozen';
  asset: {
    network: 'localnet';
    id: string;
    symbol: 'TASA';
    name: string;
    decimals: 6;
  };
  artifact: { byteCode: { approval: string; clear: string } };
}

export function readLocalnetAsaFixture(path: string): LocalnetAsaFixture;
export function createLocalnetAsaPlugin(fixture: LocalnetAsaFixture): Plugin;
