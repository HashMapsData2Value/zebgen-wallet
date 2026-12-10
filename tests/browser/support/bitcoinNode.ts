import { Address, OutScript, Transaction } from '@scure/btc-signer';
import { hex } from '@scure/base';
import { BITCOIN_GENESIS_HASHES } from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import { bitcoinNetwork } from '../../../lib/bitcoin/network';
import { json, serveOrigin } from './http';

interface Output {
  txid: string;
  vout: number;
  address: string;
  value: number;
  height?: number;
}

const randomHash = () => hex.encode(crypto.getRandomValues(new Uint8Array(32)));
const text = (body: string, status = 200) => new Response(body, { status });

// A Bitcoin node behind Zebgen's Esplora client: a set of unspent outputs, blocks by height, a
// mempool and a broadcast endpoint that spends inputs and adds outputs as unconfirmed.
export class BitcoinNode {
  static readonly origin = 'http://127.0.0.1:3002';
  height = 200;
  hashes = new Map<number, string>();
  transactions = new Map<string, string>();
  outputs = new Map<string, Output>();
  feeRate: number | null = 2;
  broadcasts: string[] = [];
  addressQueries: string[] = [];
  feeEstimateRequests = 0;
  acceptBroadcasts = true;
  loseNextResponse = false;

  constructor(
    readonly network: 'regtest' | 'signet' = 'regtest',
    serve = true,
  ) {
    this.hashes.set(0, BITCOIN_GENESIS_HASHES[network]);
    if (serve) this.serve();
  }

  serve(): this {
    serveOrigin(BitcoinNode.origin, (request) => this.handle(request));
    return this;
  }

  get identity() {
    return {
      network: this.network,
      genesisHash: BITCOIN_GENESIS_HASHES[this.network],
      // Zebgen's wallet identities carry no signet challenge (see createBitcoinClient).
      signetChallenge: '',
    };
  }

  // An unserved copy of the chain with fresh observations.
  clone(): BitcoinNode {
    const copy = new BitcoinNode(this.network, false);
    Object.assign(copy, {
      height: this.height,
      ...structuredClone({
        hashes: this.hashes,
        transactions: this.transactions,
        outputs: this.outputs,
      }),
    });
    return copy;
  }

  private hash(height: number): string {
    if (!this.hashes.has(height)) this.hashes.set(height, randomHash());
    return this.hashes.get(height)!;
  }

  private address(script: Uint8Array): string {
    return Address(bitcoinNetwork(this.identity)).encode(OutScript.decode(script));
  }

  private add(transaction: Transaction, raw: Uint8Array, height?: number) {
    this.transactions.set(transaction.id, hex.encode(raw));
    for (let vout = 0; vout < transaction.outputsLength; vout++) {
      const output = transaction.getOutput(vout);
      this.outputs.set(`${transaction.id}:${vout}`, {
        txid: transaction.id,
        vout,
        address: this.address(output.script!),
        value: Number(output.amount),
        height,
      });
    }
  }

  // Someone outside Zebgen pays `address`, confirmed at `height` unless it stays in the mempool.
  fund(address: string, value: bigint, height: number | undefined = 100): string {
    const transaction = new Transaction();
    transaction.addInput({ txid: randomHash(), index: 0 });
    transaction.addOutput({
      script: OutScript.encode(Address(bitcoinNetwork(this.identity)).decode(address)),
      amount: value,
    });
    this.add(transaction, transaction.unsignedTx, height);
    return transaction.id;
  }

  mine(blocks = 1): void {
    this.height += blocks;
    for (const output of this.outputs.values()) output.height ??= this.height - blocks + 1;
  }

  // A reorg returns the transaction's outputs to the mempool.
  unconfirm(txid: string): void {
    for (const output of this.outputs.values()) if (output.txid === txid) delete output.height;
  }

  // Another wallet spends every output paying `address`.
  spendAll(address: string): void {
    for (const [outpoint, output] of this.outputs)
      if (output.address === address) this.outputs.delete(outpoint);
  }

  unspent(address: string): Output[] {
    return [...this.outputs.values()].filter((output) => output.address === address);
  }

  private broadcast(rawHex: string): Response {
    this.broadcasts.push(rawHex);
    const raw = hex.decode(rawHex);
    const transaction = Transaction.fromRaw(raw);
    const spent = Array.from({ length: transaction.inputsLength }, (_, index) => {
      const input = transaction.getInput(index);
      return `${hex.encode(input.txid!)}:${input.index}`;
    });
    if (!this.transactions.has(transaction.id) || !this.acceptBroadcasts) {
      if (spent.some((outpoint) => !this.outputs.has(outpoint)))
        return text('sendrawtransaction RPC error: bad-txns-inputs-missingorspent', 400);
      if (this.acceptBroadcasts) {
        for (const outpoint of spent) this.outputs.delete(outpoint);
        this.add(transaction, raw);
      }
    }
    if (this.loseNextResponse) {
      this.loseNextResponse = false;
      return text('connection reset', 503);
    }
    return text(transaction.id);
  }

  private async handle(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname.replace(/^\//, '');
    if (path === 'tx' && request.method === 'POST') return this.broadcast(await request.text());
    if (path === 'blocks/tip/height') return text(String(this.height));
    const height = /^block-height\/(\d+)$/.exec(path);
    if (height)
      return Number(height[1]) > this.height
        ? text('Block not found', 404)
        : text(this.hash(+height[1]));
    const raw = /^tx\/([0-9a-f]{64})\/hex$/.exec(path);
    if (raw)
      return this.transactions.has(raw[1])
        ? text(this.transactions.get(raw[1])!)
        : text('Transaction not found', 404);
    if (path === 'fee-estimates' && ++this.feeEstimateRequests)
      return this.feeRate === null
        ? text('fee estimates unavailable', 503)
        : json({ 1: this.feeRate, 6: this.feeRate, 144: this.feeRate });
    const utxo = /^address\/([^/]+)\/utxo$/.exec(path);
    if (utxo) {
      const address = decodeURIComponent(utxo[1]);
      this.addressQueries.push(address);
      return json(
        this.unspent(address).map(({ txid, vout, value, height: confirmed }) => ({
          txid,
          vout,
          value,
          status:
            confirmed === undefined
              ? { confirmed: false }
              : { confirmed: true, block_height: confirmed, block_hash: this.hash(confirmed) },
        })),
      );
    }
    return text(`BitcoinNode has no route for ${path}`, 404);
  }
}
