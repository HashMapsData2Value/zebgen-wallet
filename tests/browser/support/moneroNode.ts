import { vi } from 'vitest';

// The Monero node as seen through zebgen-monero-wasm: key derivation, addresses and transaction
// building stay the real WASM; only calls that would query a daemon are answered here.
export const moneroNode = {
  network: 'regtest',
  height: 1200,
  receivedAtomic: '0',
  walletBalanceAtomic: '0',
  scans: [] as unknown[][],
  onScan: undefined as (() => void) | undefined,
};

export function resetMoneroNode(): void {
  Object.assign(moneroNode, {
    network: 'regtest',
    height: 1200,
    receivedAtomic: '0',
    walletBalanceAtomic: '0',
    scans: [],
  });
}

export async function mockedMoneroWasm() {
  const actual = await vi.importActual<Record<string, unknown>>('zebgen-monero-wasm');
  return {
    ...actual,
    daemonNetwork: async () => moneroNode.network,
    daemonHeight: async () => moneroNode.height,
    scanBalanceBatch: async (
      _url: string,
      _user: unknown,
      _password: unknown,
      _spend: string,
      _view: string,
      restoreHeight: number,
    ) =>
      JSON.stringify({
        checkpoint: { version: 2, spans: [{ start: restoreHeight, end: moneroNode.height + 1 }] },
        scannedHeight: moneroNode.height,
        targetHeight: moneroNode.height,
        done: true,
        balanceAtomic: moneroNode.walletBalanceAtomic,
        lockedAtomic: '0',
      }),
    scanFunding: async (...args: unknown[]) => {
      moneroNode.scans.push(args.slice(3, 6));
      moneroNode.onScan?.();
      return {
        receivedAtomic: moneroNode.receivedAtomic,
        matureAtomic: moneroNode.receivedAtomic,
        lockedAtomic: '0',
        scannedHeight: moneroNode.height,
        spentStatusKnown: false,
      };
    },
  };
}
