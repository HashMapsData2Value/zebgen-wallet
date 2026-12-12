import { json, serveOrigin } from './http';

interface DaemonTransaction {
  txHex: string;
  inPool: boolean;
  height?: number;
}

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
const randomHash = () => hex(crypto.getRandomValues(new Uint8Array(32)));

// The Monero node as seen through zebgen-monero-wasm: key derivation and addresses stay the real
// WASM; calls that would query or send to a daemon are answered here. Built transactions are
// opaque blobs the fake tracks by hash.
export const moneroNode = {
  network: 'regtest',
  height: 1200,
  receivedAtomic: '0',
  walletBalanceAtomic: '0',
  feeAtomic: '1',
  // A faulty transaction builder that pays a different amount than requested.
  builtAmountAtomic: undefined as string | undefined,
  scans: [] as unknown[][],
  onScan: undefined as (() => void) | undefined,
  // Transactions the daemon has seen, by hash; built ones become visible once relayed.
  transactions: new Map<string, DaemonTransaction>(),
  built: new Map<string, string>(),
  relays: [] as string[],
  // `lost`: the daemon accepts the relay but the reply never arrives. `mismatch`: it answers
  // with another hash.
  relayFault: undefined as 'lost' | 'mismatch' | undefined,
  onRelay: undefined as (() => void) | undefined,
  statusHttpStatus: 200,
  statusLookups: [] as unknown[][],
};

const initial = () => ({
  network: 'regtest',
  height: 1200,
  receivedAtomic: '0',
  walletBalanceAtomic: '0',
  feeAtomic: '1',
  builtAmountAtomic: undefined,
  scans: [],
  onScan: undefined,
  transactions: new Map(),
  built: new Map(),
  relays: [],
  relayFault: undefined,
  onRelay: undefined,
  statusHttpStatus: 200,
  statusLookups: [],
});

export const MONERO_DAEMON_ORIGIN = 'http://127.0.0.1:18081';

// The daemon's own JSON-RPC, which Zebgen reaches with fetch for unauthenticated status.
function statusBody(hashes: string[]) {
  return {
    status: 'OK',
    txs: hashes.flatMap((hash) => {
      const found = moneroNode.transactions.get(hash);
      if (!found) return [];
      return [
        found.inPool
          ? { tx_hash: hash, in_pool: true }
          : {
              tx_hash: hash,
              in_pool: false,
              block_height: found.height,
              confirmations: moneroNode.height - found.height! + 1,
            },
      ];
    }),
  };
}

export function resetMoneroNode(): void {
  Object.assign(moneroNode, initial());
  serveOrigin(MONERO_DAEMON_ORIGIN, async (request) => {
    const path = new URL(request.url).pathname;
    if (path !== '/get_transactions') return json({ error: `no route ${path}` }, 404);
    if (moneroNode.statusHttpStatus !== 200)
      return json({ error: 'unavailable' }, moneroNode.statusHttpStatus);
    const { txs_hashes } = (await request.json()) as { txs_hashes: string[] };
    return json(statusBody(txs_hashes));
  });
}

// Mines the pool into the next block.
export function mineMonero(): void {
  moneroNode.height++;
  for (const transaction of moneroNode.transactions.values())
    if (transaction.inPool)
      Object.assign(transaction, { inPool: false, height: moneroNode.height });
}

export async function mockedMoneroWasm(original: () => Promise<Record<string, unknown>>) {
  const actual = await original();
  const build = (amountAtomic: string, checkpoint?: string | null) => {
    const amount = BigInt(amountAtomic);
    const fee = BigInt(moneroNode.feeAtomic);
    if (amount + fee > BigInt(moneroNode.walletBalanceAtomic)) throw new Error('not enough money');
    const hash = randomHash();
    const txHex = `${hash}${randomHash()}`;
    moneroNode.built.set(txHex, hash);
    return {
      hash,
      feeAtomic: fee.toString(),
      amountAtomic: moneroNode.builtAmountAtomic ?? amount.toString(),
      balanceAtomic: moneroNode.walletBalanceAtomic,
      relayed: false,
      txHex,
      checkpoint: checkpoint ?? undefined,
    };
  };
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
    createTransaction: async (...args: unknown[]) => build(args[8] as string, args[10] as string),
    sweepTransaction: async (...args: unknown[]) =>
      build(
        String(BigInt(moneroNode.walletBalanceAtomic) - BigInt(moneroNode.feeAtomic)),
        args[9] as string,
      ),
    relayTransaction: async (_url: string, _user: unknown, _password: unknown, txHex: string) => {
      moneroNode.relays.push(txHex);
      moneroNode.onRelay?.();
      const hash = moneroNode.built.get(txHex);
      if (!hash) throw new Error('daemon rejected an unknown transaction');
      if (!moneroNode.transactions.has(hash))
        moneroNode.transactions.set(hash, { txHex, inPool: true });
      if (moneroNode.relayFault === 'lost')
        throw new Error('connection lost after daemon accepted');
      return moneroNode.relayFault === 'mismatch' ? randomHash() : hash;
    },
    transactionStatus: async (...args: unknown[]) => {
      moneroNode.statusLookups.push(args);
      return JSON.stringify(statusBody([args[3] as string]));
    },
  };
}
