import algosdk from 'algosdk';
import { decodeMulti, IntMode } from 'algorand-msgpack';
import { json, serveOrigin } from './http';

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const text = (value: string) => b64(new TextEncoder().encode(value));
const binary = (bytes: Uint8Array) =>
  new Response(bytes.slice().buffer, { headers: { 'Content-Type': 'application/msgpack' } });
const msgpack = (model: algosdk.Encodable) => binary(algosdk.encodeMsgpack(model));

export interface FakeApplication {
  creator: string;
  approval: string;
  clear: string;
  globals: Record<string, Uint8Array | bigint | number>;
  globalInts?: number;
  globalBytes?: number;
  extraPages?: number;
}

export interface FakeHolding {
  id: bigint;
  amount: bigint;
  frozen?: boolean;
}

export interface FakeAccount {
  amount: bigint;
  minBalance?: bigint;
  assets?: FakeHolding[];
}

export interface FakeAsset {
  decimals: number;
  defaultFrozen?: boolean;
}

// The ledger as seen by application logic: contract models update it while a group applies.
export interface Ledger {
  round: bigint;
  accounts: Map<string, FakeAccount>;
  applications: Map<bigint, FakeApplication>;
  account(address: string): FakeAccount;
  holding(address: string, asset: bigint): FakeHolding | undefined;
  pay(from: string, to: string, amount: bigint): void;
  close(from: string, to: string): void;
  transferAsset(from: string, to: string, asset: bigint, amount: bigint): void;
}

export type ApplicationModel = (
  ledger: Ledger,
  group: algosdk.Transaction[],
  index: number,
  appId: bigint,
) => void;

interface Confirmed {
  round: bigint;
  signed: algosdk.SignedTransaction;
  applicationIndex?: bigint;
}

// An Algorand node and indexer at the HTTP boundary: the real algosdk client and Zebgen code talk
// to it. Submitted groups are checked and applied atomically to a small ledger, then confirmed in
// the next round; `contract` supplies application behaviour.
export class AlgorandNode {
  static readonly origin = 'http://127.0.0.1:4999';
  static readonly indexerOrigin = 'http://127.0.0.1:8999';
  genesisId: string;
  genesisHash: string;
  round = 1000;
  applications = new Map<bigint, FakeApplication>();
  accounts = new Map<string, FakeAccount>();
  assets = new Map<bigint, FakeAsset>();
  contract?: ApplicationModel;
  nextAppId = 1001n;
  // Pending-pool view by txid; an entry can be deleted to model algod pruning it.
  confirmed = new Map<string, Confirmed>();
  blocks = new Map<bigint, algosdk.SignedTransaction[]>();
  // Indexed application calls, kept when the pending pool prunes them.
  history: { txId: string; round: bigint; appId: bigint }[] = [];
  submissions: algosdk.SignedTransaction[][] = [];
  // When false, submitted groups wait in the pool until confirmPool(); a pool entry may carry
  // the node's rejection.
  confirmSubmissions = true;
  pool = new Map<string, { group: algosdk.SignedTransaction[]; poolError?: string }>();
  simulations = 0;
  simulated: algosdk.SignedTransaction[] = [];
  simulationFailure?: string;
  simulationFailedAt?: number[];
  // The simulate endpoint itself fails with this node message.
  simulationError?: string;
  minFee: number | null = 1000;
  afterSimulation?: () => void;
  loseNextResponse = false;
  indexerOnline = true;
  // Answers chosen paths with a body or Response of the test's choosing (a dishonest or failing
  // node).
  intercept?: (path: string) => unknown;

  // LocalNet has a random genesis per install; public networks present their real identity.
  constructor(
    readonly network: 'localnet' | 'testnet' | 'mainnet' = 'localnet',
    serve = true,
  ) {
    this.genesisId = { localnet: 'dockernet-v1', testnet: 'testnet-v1.0', mainnet: 'mainnet-v1.0' }[
      network
    ];
    this.genesisHash = {
      localnet: b64(crypto.getRandomValues(new Uint8Array(32))),
      testnet: 'SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=',
      mainnet: 'wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=',
    }[network];
    if (serve) this.serve();
  }

  // Routes the node's and indexer's HTTP origins to this instance.
  serve(): this {
    serveOrigin(AlgorandNode.origin, (request) => this.handle(request));
    serveOrigin(AlgorandNode.indexerOrigin, (request) => this.handleIndexer(request));
    return this;
  }

  // An unserved copy of the chain with fresh observations, so tests never see each other.
  clone(): AlgorandNode {
    const copy = new AlgorandNode(this.network, false);
    Object.assign(copy, {
      genesisHash: this.genesisHash,
      round: this.round,
      contract: this.contract,
      nextAppId: this.nextAppId,
      ...structuredClone({
        applications: this.applications,
        accounts: this.accounts,
        assets: this.assets,
        history: this.history,
      }),
      confirmed: new Map(this.confirmed),
      blocks: new Map(this.blocks),
    });
    return copy;
  }

  get endpoint() {
    return { server: 'http://127.0.0.1', port: 4999, token: 'a'.repeat(64) };
  }

  get indexerEndpoint() {
    return { server: 'http://127.0.0.1', port: 8999, token: '' };
  }

  appAddress(appId: bigint): string {
    return algosdk.getApplicationAddress(appId).toString();
  }

  account(address: string): FakeAccount {
    if (!this.accounts.has(address)) this.accounts.set(address, { amount: 0n });
    return this.accounts.get(address)!;
  }

  holding(address: string, asset: bigint | string): FakeHolding | undefined {
    return this.accounts.get(address)?.assets?.find((entry) => entry.id === BigInt(asset));
  }

  // Applies a group the way algod would, or throws without changing anything.
  private apply(group: algosdk.Transaction[], round: bigint): Map<string, bigint> {
    const accounts = structuredClone(this.accounts);
    const applications = structuredClone(this.applications);
    const created = new Map<string, bigint>();
    let nextAppId = this.nextAppId;
    const account = (address: string) => {
      if (!accounts.has(address)) accounts.set(address, { amount: 0n });
      return accounts.get(address)!;
    };
    const holding = (address: string, asset: bigint) =>
      accounts.get(address)?.assets?.find((entry) => entry.id === asset);
    const ledger: Ledger = {
      round,
      accounts,
      applications,
      account,
      holding,
      pay(from, to, amount) {
        account(from).amount -= amount;
        account(to).amount += amount;
      },
      close(from, to) {
        ledger.pay(from, to, account(from).amount);
        accounts.delete(from);
      },
      transferAsset(from, to, asset, amount) {
        const source = holding(from, asset);
        const target = holding(to, asset);
        if (!source || !target) throw new Error(`asset ${asset} missing from account`);
        if (source.frozen || target.frozen) throw new Error(`asset ${asset} frozen`);
        if (source.amount < amount) throw new Error(`underflow on asset ${asset}`);
        source.amount -= amount;
        target.amount += amount;
      },
    };
    for (const [index, txn] of group.entries()) {
      const sender = txn.sender.toString();
      if (b64(txn.genesisHash!) !== this.genesisHash) throw new Error('genesis hash mismatch');
      if (round < txn.firstValid || round > txn.lastValid) throw new Error('txn dead');
      account(sender).amount -= txn.fee;
      if (txn.payment) {
        ledger.pay(sender, txn.payment.receiver.toString(), txn.payment.amount);
        if (txn.payment.closeRemainderTo)
          ledger.close(sender, txn.payment.closeRemainderTo.toString());
      } else if (txn.assetTransfer) {
        const { assetIndex, amount, receiver } = txn.assetTransfer;
        const to = receiver.toString();
        if (to === sender && amount === 0n && !holding(sender, assetIndex)) {
          if (!this.assets.has(assetIndex)) throw new Error(`asset ${assetIndex} does not exist`);
          (account(sender).assets ??= []).push({ id: assetIndex, amount: 0n });
        } else ledger.transferAsset(sender, to, assetIndex, amount);
      } else if (txn.applicationCall) {
        const call = txn.applicationCall;
        let appId = call.appIndex;
        if (appId === 0n) {
          appId = nextAppId++;
          created.set(txn.txID(), appId);
          applications.set(appId, {
            creator: sender,
            approval: b64(call.approvalProgram),
            clear: b64(call.clearProgram),
            globals: {},
            globalInts: call.numGlobalInts,
            globalBytes: call.numGlobalByteSlices,
            extraPages: call.extraPages,
          });
        } else if (!applications.has(appId)) throw new Error(`application ${appId} does not exist`);
        this.contract?.(ledger, group, index, appId);
        if (call.onComplete === algosdk.OnApplicationComplete.DeleteApplicationOC)
          applications.delete(appId);
      } else throw new Error(`AlgorandNode does not model ${txn.type} transactions`);
    }
    for (const [address, { amount }] of accounts)
      if (amount < 0n) throw new Error(`overspend (account ${address})`);
    this.accounts = accounts;
    this.applications = applications;
    this.nextAppId = nextAppId;
    return created;
  }

  private submit(body: Uint8Array): Response {
    const signed = [...decodeMulti(body, { intMode: IntMode.BIGINT })].map((entry) =>
      algosdk.decodeSignedTransaction(algosdk.msgpackRawEncode(entry as object)),
    );
    this.submissions.push(signed);
    if (signed.some(({ txn }) => this.confirmed.has(txn.txID())))
      return json({ message: 'transaction already in ledger' }, 400);
    if (!this.confirmSubmissions) {
      for (const { txn } of signed) this.pool.set(txn.txID(), { group: signed });
      return json({ txId: signed[0].txn.txID() });
    }
    return this.confirm(signed);
  }

  // Confirms every waiting group in the next round.
  confirmPool(): void {
    const groups = new Set([...this.pool.values()].map(({ group }) => group));
    this.pool.clear();
    for (const group of groups) this.confirm(group);
  }

  private confirm(signed: algosdk.SignedTransaction[]): Response {
    const round = BigInt(this.round) + 1n;
    let created: Map<string, bigint>;
    try {
      created = this.apply(
        signed.map(({ txn }) => txn),
        round,
      );
    } catch (error) {
      return json({ message: `TransactionPool.Remember: ${(error as Error).message}` }, 400);
    }
    this.round = Number(round);
    this.blocks.set(round, signed);
    for (const entry of signed) {
      const txId = entry.txn.txID();
      const applicationIndex = created.get(txId);
      this.confirmed.set(txId, { round, signed: entry, applicationIndex });
      const appId = entry.txn.applicationCall?.appIndex || applicationIndex;
      if (appId) this.history.push({ txId, round, appId });
    }
    if (this.loseNextResponse) {
      this.loseNextResponse = false;
      return json({ message: 'connection reset' }, 503);
    }
    return json({ txId: signed[0].txn.txID() });
  }

  private simulate(body: Uint8Array): Response {
    this.simulations++;
    const request = algosdk.decodeMsgpack(body, algosdk.modelsv2.SimulateRequest);
    this.simulated = request.txnGroups[0].txns;
    if (this.simulationError) {
      this.afterSimulation?.();
      return json({ message: this.simulationError }, 500);
    }
    let failureMessage = this.simulationFailure;
    if (!failureMessage) {
      const saved = [this.accounts, this.applications, this.nextAppId] as const;
      try {
        this.apply(
          request.txnGroups[0].txns.map(({ txn }) => txn),
          BigInt(this.round) + 1n,
        );
      } catch (error) {
        failureMessage = (error as Error).message;
      } finally {
        [this.accounts, this.applications, this.nextAppId] = saved;
      }
    }
    // Changes the chain while the answer is on its way back to Zebgen.
    this.afterSimulation?.();
    return msgpack(
      new algosdk.modelsv2.SimulateResponse({
        version: 2,
        lastRound: this.round,
        txnGroups: [
          new algosdk.modelsv2.SimulateTransactionGroupResult({
            txnResults: [],
            failureMessage,
            failedAt: failureMessage ? this.simulationFailedAt : undefined,
          }),
        ],
      }),
    );
  }

  private block(round: bigint): Response {
    const entries = (this.blocks.get(round) ?? []).map((signed) => {
      // Block payset entries omit the genesis fields their header carries.
      const raw = algosdk.msgpackRawDecode(algosdk.encodeMsgpack(signed)) as {
        txn: Record<string, unknown>;
      };
      delete raw.txn.gh;
      delete raw.txn.gen;
      return { ...raw, hgi: true };
    });
    const genesisHash = Uint8Array.from(atob(this.genesisHash), (c) => c.charCodeAt(0));
    return binary(
      algosdk.msgpackRawEncode({
        block: { rnd: round, gh: genesisHash, gen: this.genesisId, txns: entries },
      }),
    );
  }

  private async handle(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    const intercepted = this.intercept?.(path);
    if (intercepted instanceof Response) return intercepted;
    if (intercepted !== undefined) return json(intercepted);
    if (path === '/v2/transactions/params')
      return json({
        'consensus-version': 'future',
        fee: 0,
        'genesis-hash': this.genesisHash,
        'genesis-id': this.genesisId,
        'last-round': this.round,
        ...(this.minFee === null ? {} : { 'min-fee': this.minFee }),
      });
    if (path === '/v2/status' || path.startsWith('/v2/status/wait-for-block-after/'))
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
    if (path === '/v2/transactions' && request.method === 'POST')
      return this.submit(new Uint8Array(await request.arrayBuffer()));
    if (path === '/v2/transactions/simulate')
      return this.simulate(new Uint8Array(await request.arrayBuffer()));
    const pending = /^\/v2\/transactions\/pending\/([A-Z2-7]{52})$/.exec(path);
    if (pending) {
      const waiting = this.pool.get(pending[1]);
      if (waiting)
        return msgpack(
          new algosdk.modelsv2.PendingTransactionResponse({
            poolError: waiting.poolError ?? '',
            txn: waiting.group.find(({ txn }) => txn.txID() === pending[1])!,
          }),
        );
      const found = this.confirmed.get(pending[1]);
      if (!found) return json({ message: 'txn does not exist' }, 404);
      return msgpack(
        new algosdk.modelsv2.PendingTransactionResponse({
          poolError: '',
          txn: found.signed,
          confirmedRound: found.round,
          applicationIndex: found.applicationIndex,
        }),
      );
    }
    const block = /^\/v2\/blocks\/(\d+)$/.exec(path);
    if (block) return this.block(BigInt(block[1]));
    const asset = /^\/v2\/assets\/(\d+)$/.exec(path);
    if (asset) {
      const found = this.assets.get(BigInt(asset[1]));
      if (!found) return json({ message: 'asset does not exist' }, 404);
      return json({
        index: Number(asset[1]),
        params: {
          creator: algosdk.ALGORAND_ZERO_ADDRESS_STRING,
          decimals: found.decimals,
          'default-frozen': Boolean(found.defaultFrozen),
          total: 10 ** 15,
        },
      });
    }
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
          'extra-program-pages': found.extraPages ?? 0,
          'global-state': Object.entries(found.globals).map(([key, value]) => ({
            key: text(key),
            value:
              value instanceof Uint8Array
                ? { type: 1, bytes: b64(value), uint: 0 }
                : { type: 2, bytes: '', uint: Number(value) },
          })),
          'global-state-schema': {
            'num-uint': found.globalInts ?? 3,
            'num-byte-slice': found.globalBytes ?? 4,
          },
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
        assets: (found.assets ?? []).map((holding) => ({
          'asset-id': Number(holding.id),
          amount: Number(holding.amount),
          'is-frozen': Boolean(holding.frozen),
        })),
      });
    }
    return json({ message: `AlgorandNode has no route for ${path}` }, 404);
  }

  private handleIndexer(request: Request): Response {
    if (!this.indexerOnline) return json({ message: 'indexer offline' }, 503);
    const url = new URL(request.url);
    const row = ({ txId, round }: { txId: string; round: bigint }) => {
      const { txn } = this.confirmed.get(txId)?.signed ?? {};
      return {
        id: txId,
        'confirmed-round': Number(round),
        fee: Number(txn?.fee ?? 0n),
        'first-valid': Number(txn?.firstValid ?? 0n),
        'last-valid': Number(txn?.lastValid ?? 0n),
        sender: txn?.sender.toString() ?? algosdk.ALGORAND_ZERO_ADDRESS_STRING,
        'tx-type': 'appl',
      };
    };
    if (url.pathname === '/v2/transactions') {
      const appId = BigInt(url.searchParams.get('application-id') ?? '0');
      return json({
        'current-round': this.round,
        transactions: this.history.filter((entry) => entry.appId === appId).map(row),
      });
    }
    const lookup = /^\/v2\/transactions\/([A-Z2-7]{52})$/.exec(url.pathname);
    const found = lookup && this.history.find((entry) => entry.txId === lookup[1]);
    if (found) return json({ 'current-round': this.round, transaction: row(found) });
    return json({ message: 'no transaction found' }, 404);
  }
}
