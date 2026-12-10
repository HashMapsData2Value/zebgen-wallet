import algosdk from 'algosdk';
import { json, serveOrigin } from './http';

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const text = (value: string) => b64(new TextEncoder().encode(value));

export interface FakeApplication {
  creator: string;
  approval: string;
  clear: string;
  globals: Record<string, Uint8Array | bigint | number>;
}

export interface FakeAccount {
  amount: bigint;
  minBalance?: bigint;
  assets?: { id: bigint; amount: bigint; frozen?: boolean }[];
}

// An Algorand node at the HTTP boundary: the real algosdk client and Zebgen code talk to it.
export class AlgorandNode {
  static readonly origin = 'http://127.0.0.1:4999';
  genesisId: string;
  genesisHash: string;
  round = 1000;
  applications = new Map<bigint, FakeApplication>();
  accounts = new Map<string, FakeAccount>();

  // LocalNet has a random genesis per install; testnet presents the public testnet identity.
  constructor(readonly network: 'localnet' | 'testnet' = 'localnet') {
    this.genesisId = network === 'testnet' ? 'testnet-v1.0' : 'dockernet-v1';
    this.genesisHash =
      network === 'testnet'
        ? 'SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI='
        : b64(crypto.getRandomValues(new Uint8Array(32)));
    serveOrigin(AlgorandNode.origin, (request) => this.handle(request));
  }

  // The same chain served afresh, so a test's changes never leak into another test.
  clone(): AlgorandNode {
    const copy = new AlgorandNode(this.network);
    copy.genesisHash = this.genesisHash;
    copy.round = this.round;
    copy.applications = structuredClone(this.applications);
    copy.accounts = structuredClone(this.accounts);
    return copy;
  }

  get endpoint() {
    return { server: 'http://127.0.0.1', port: 4999, token: 'a'.repeat(64) };
  }

  private handle(request: Request): Response {
    const path = new URL(request.url).pathname;
    if (path === '/v2/transactions/params')
      return json({
        'consensus-version': 'future',
        fee: 0,
        'genesis-hash': this.genesisHash,
        'genesis-id': this.genesisId,
        'last-round': this.round,
        'min-fee': 1000,
      });
    if (path === '/v2/status')
      return json({
        'catchup-time': 0,
        'last-round': this.round,
        'last-version': 'future',
        'next-version': 'future',
        'next-version-round': this.round + 1,
        'next-version-supported': true,
        'stopped-at-unsupported-round': false,
        'time-since-last-round': 0,
      });
    const app = /^\/v2\/applications\/(\d+)$/.exec(path);
    if (app) {
      const found = this.applications.get(BigInt(app[1]));
      if (!found) return json({ message: 'application does not exist' }, 404);
      return json({
        id: Number(app[1]),
        params: {
          creator: found.creator,
          'approval-program': found.approval,
          'clear-state-program': found.clear,
          'global-state': Object.entries(found.globals).map(([key, value]) => ({
            key: text(key),
            value:
              value instanceof Uint8Array
                ? { type: 1, bytes: b64(value), uint: 0 }
                : { type: 2, bytes: '', uint: Number(value) },
          })),
          'global-state-schema': { 'num-uint': 3, 'num-byte-slice': 4 },
          'local-state-schema': { 'num-uint': 0, 'num-byte-slice': 0 },
        },
      });
    }
    const account = /^\/v2\/accounts\/([A-Z2-7]{58})$/.exec(path);
    if (account) {
      const found = this.accounts.get(account[1]) ?? { amount: 0n };
      return json({
        address: account[1],
        amount: Number(found.amount),
        'amount-without-pending-rewards': Number(found.amount),
        'min-balance': Number(found.minBalance ?? 100_000n),
        'pending-rewards': 0,
        rewards: 0,
        round: this.round,
        status: 'Offline',
        'total-apps-opted-in': 0,
        'total-assets-opted-in': found.assets?.length ?? 0,
        'total-created-apps': 0,
        'total-created-assets': 0,
        assets: (found.assets ?? []).map((asset) => ({
          'asset-id': Number(asset.id),
          amount: Number(asset.amount),
          'is-frozen': Boolean(asset.frozen),
        })),
      });
    }
    return json({ message: `AlgorandNode has no route for ${path}` }, 404);
  }

  appAddress(appId: bigint): string {
    return algosdk.getApplicationAddress(appId).toString();
  }
}
