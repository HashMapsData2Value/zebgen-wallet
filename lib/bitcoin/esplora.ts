import { Address, OutScript, Transaction } from '@scure/btc-signer';
import { hex } from '@scure/base';
import type { UtxoOutput, UtxoSnapshot } from '../chains/contracts.ts';
import type {
  BitcoinAddressBalance,
  BitcoinDataSource,
  BitcoinPendingActivity,
  BitcoinPendingTransaction,
} from './contracts.ts';
import { bitcoinNetwork, type BitcoinNetworkIdentity } from './network.ts';
import { validateBitcoinOutput } from './transactions.ts';
import { validateBitcoinCheckpoint, type BitcoinCheckpoint } from './recovery.ts';

const hashPattern = /^[0-9a-f]{64}$/;
const MAX_MONEY = 21_000_000 * 100_000_000;
export type { BitcoinAddressBalance } from './contracts.ts';

export class BitcoinNodeHttpError extends Error {
  constructor(readonly status: number) {
    super(`Bitcoin node request failed (${status}).`);
    this.name = 'BitcoinNodeHttpError';
  }
}

export { nodeConnectionErrorMessage as bitcoinConnectionErrorMessage } from '../network/nodeConnectionErrors.ts';

function statsBalance(value: unknown): bigint {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid Bitcoin balance statistics.');
  const stats = value as Record<string, unknown>;
  for (const key of [
    'funded_txo_count',
    'spent_txo_count',
    'tx_count',
    'funded_txo_sum',
    'spent_txo_sum',
  ]) {
    const amount = stats[key];
    if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 0)
      throw new Error('Invalid Bitcoin balance statistics.');
  }
  return BigInt(stats.funded_txo_sum as number) - BigInt(stats.spent_txo_sum as number);
}

type Row = {
  txid: string;
  vout: number;
  value: number;
  status: { confirmed: boolean; block_height?: number; block_hash?: string };
};

function rows(value: unknown): Row[] {
  if (!Array.isArray(value) || value.length > 500)
    throw new Error('Invalid or oversized Bitcoin UTXO response.');
  const seen = new Set<string>();
  return value.map((entry: Row) => {
    if (
      !entry ||
      !hashPattern.test(entry.txid) ||
      !Number.isSafeInteger(entry.vout) ||
      entry.vout < 0 ||
      entry.vout > 0xffffffff ||
      !Number.isSafeInteger(entry.value) ||
      entry.value < 0 ||
      entry.value > MAX_MONEY ||
      !entry.status ||
      typeof entry.status.confirmed !== 'boolean' ||
      (entry.status.confirmed &&
        (!Number.isSafeInteger(entry.status.block_height) ||
          entry.status.block_height! < 0 ||
          !hashPattern.test(entry.status.block_hash ?? '')))
    )
      throw new Error('Invalid Bitcoin UTXO response.');
    const id = `${entry.txid}:${entry.vout}`;
    if (seen.has(id)) throw new Error('Duplicate Bitcoin outpoint.');
    seen.add(id);
    return {
      txid: entry.txid,
      vout: entry.vout,
      value: entry.value,
      status: entry.status.confirmed
        ? {
            confirmed: true,
            block_height: entry.status.block_height,
            block_hash: entry.status.block_hash,
          }
        : { confirmed: false },
    };
  });
}

const rowIdentity = (entries: Row[]) =>
  JSON.stringify(
    [...entries].sort(
      (left, right) => left.txid.localeCompare(right.txid) || left.vout - right.vout,
    ),
  );

export class BitcoinEsplora implements BitcoinDataSource {
  private readonly endpoint: string;
  private readonly identity: BitcoinNetworkIdentity;

  constructor(
    endpoint: string,
    identity: BitcoinNetworkIdentity,
    private readonly fetcher: typeof fetch = globalThis.fetch.bind(globalThis),
  ) {
    bitcoinNetwork(identity);
    const url = new URL(endpoint);
    if (
      (url.protocol !== 'https:' &&
        !(
          url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
        )) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error('Bitcoin node URL must use HTTPS or loopback HTTP without credentials.');
    this.endpoint = url.href.replace(/\/$/, '');
    this.identity = Object.freeze({ ...identity });
  }

  private async request(
    path: string,
    signal?: AbortSignal,
    body?: string,
    limit = 256_000,
  ): Promise<string> {
    const requestSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
      : AbortSignal.timeout(15_000);
    requestSignal.throwIfAborted();
    const response = await this.fetcher(`${this.endpoint}/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      ...(body === undefined ? {} : { body, headers: { 'Content-Type': 'text/plain' } }),
      signal: requestSignal,
      redirect: 'error',
      cache: 'no-store',
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new BitcoinNodeHttpError(response.status);
    }
    if (response.redirected) throw new Error('Bitcoin node redirects are not allowed.');
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Bitcoin node response is empty.');
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        requestSignal.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) throw new Error('Bitcoin node response exceeds the download limit.');
        chunks.push(value);
      }
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim();
  }

  private async verifyNetwork(signal?: AbortSignal): Promise<void> {
    const genesis = await this.request('block-height/0', signal, undefined, 128);
    if (genesis !== this.identity.genesisHash)
      throw new Error('Bitcoin node genesis does not match the selected network.');
  }

  async getNetworkIdentity(signal?: AbortSignal): Promise<BitcoinNetworkIdentity> {
    await this.verifyNetwork(signal);
    return { ...this.identity };
  }

  async getCheckpoint(signal?: AbortSignal, lookBack = 0): Promise<BitcoinCheckpoint> {
    if (!Number.isSafeInteger(lookBack) || lookBack < 0 || lookBack > 1000)
      throw new Error('Invalid Bitcoin checkpoint look-back.');
    const operationSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
      : AbortSignal.timeout(30_000);
    await this.verifyNetwork(operationSignal);
    const tip = await this.request('blocks/tip/height', operationSignal, undefined, 32);
    if (!/^(0|[1-9][0-9]*)$/.test(tip) || !Number.isSafeInteger(Number(tip)))
      throw new Error('Invalid Bitcoin tip height.');
    const height = Math.max(0, Number(tip) - lookBack);
    const blockHash = await this.request(`block-height/${height}`, operationSignal, undefined, 128);
    const checkpoint = validateBitcoinCheckpoint({ height, blockHash }, this.identity.network);
    if (
      (await this.request(`block-height/${height}`, operationSignal, undefined, 128)) !== blockHash
    )
      throw new Error('Bitcoin checkpoint changed during the request.');
    await this.verifyNetwork(operationSignal);
    return checkpoint;
  }

  async getBalance(address: string, signal?: AbortSignal): Promise<BitcoinAddressBalance> {
    const owner = Address(bitcoinNetwork(this.identity)).decode(address);
    if (owner.type !== 'wpkh')
      throw new Error('Bitcoin balances currently require a P2WPKH address.');
    const operationSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
      : AbortSignal.timeout(30_000);
    await this.verifyNetwork(operationSignal);
    const data: unknown = JSON.parse(
      await this.request(
        `address/${encodeURIComponent(address)}`,
        operationSignal,
        undefined,
        4096,
      ),
    );
    if (
      !data ||
      typeof data !== 'object' ||
      Array.isArray(data) ||
      (data as Record<string, unknown>).address !== address
    )
      throw new Error('Bitcoin balance response is for another address.');
    const stats = data as Record<string, unknown>;
    const confirmed = statsBalance(stats.chain_stats);
    const pending = statsBalance(stats.mempool_stats);
    const total = confirmed + pending;
    if (confirmed < 0n || confirmed > BigInt(MAX_MONEY) || total < 0n || total > BigInt(MAX_MONEY))
      throw new Error('Invalid Bitcoin balance amount.');
    await this.verifyNetwork(operationSignal);
    return { network: { ...this.identity }, address, confirmed, pending, total };
  }

  async getPendingTransactions(
    address: string,
    signal?: AbortSignal,
  ): Promise<BitcoinPendingActivity> {
    const owner = Address(bitcoinNetwork(this.identity)).decode(address);
    if (owner.type !== 'wpkh') throw new Error('Pending inspection requires a P2WPKH address.');
    const script = hex.encode(OutScript.encode(owner));
    const operationSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
      : AbortSignal.timeout(30_000);
    await this.verifyNetwork(operationSignal);
    const inventory = async () => {
      const response: unknown = JSON.parse(
        await this.request(
          `address/${encodeURIComponent(address)}/txs/mempool`,
          operationSignal,
          undefined,
          900_000,
        ),
      );
      if (!Array.isArray(response) || response.length >= 50)
        throw new Error('Pending inspection may be truncated at the server transaction limit.');
      if (
        response.some(
          (row) =>
            !row ||
            typeof row.txid !== 'string' ||
            !hashPattern.test(row.txid) ||
            row.status?.confirmed !== false,
        )
      )
        throw new Error('Invalid pending transaction inventory.');
      return response as Record<string, unknown>[];
    };
    const before = await inventory();
    const seen = new Set<string>();
    const transactions: BitcoinPendingTransaction[] = [];
    const inputs = new Set<string>();
    const output = (value: unknown) => {
      if (!value || typeof value !== 'object') throw new Error('Missing pending previous output.');
      const row = value as Record<string, unknown>;
      if (
        typeof row.scriptpubkey !== 'string' ||
        row.scriptpubkey.length > 20000 ||
        !/^(?:[0-9a-f]{2})*$/.test(row.scriptpubkey) ||
        typeof row.value !== 'number' ||
        !Number.isSafeInteger(row.value) ||
        row.value < 0 ||
        row.value > MAX_MONEY
      )
        throw new Error('Invalid pending output.');
      return { script: row.scriptpubkey, amount: BigInt(row.value) };
    };
    for (const row of before) {
      operationSignal.throwIfAborted();
      if (
        !row ||
        typeof row.txid !== 'string' ||
        !hashPattern.test(row.txid) ||
        seen.has(row.txid) ||
        !row.status ||
        typeof row.status !== 'object' ||
        !('confirmed' in row.status) ||
        row.status.confirmed !== false ||
        !Array.isArray(row.vin) ||
        row.vin.length === 0 ||
        row.vin.length > 2000 ||
        !Array.isArray(row.vout) ||
        row.vout.length === 0 ||
        row.vout.length > 2000
      )
        throw new Error('Invalid pending transaction.');
      seen.add(row.txid);
      let received = 0n,
        sent = 0n,
        inputTotal = 0n,
        outputTotal = 0n;
      for (const input of row.vin) {
        if (
          !input ||
          input.is_coinbase !== false ||
          typeof input.txid !== 'string' ||
          !hashPattern.test(input.txid) ||
          !Number.isSafeInteger(input.vout) ||
          input.vout < 0 ||
          input.vout > 0xffffffff ||
          inputs.has(`${input.txid}:${input.vout}`)
        )
          throw new Error('Invalid pending input.');
        inputs.add(`${input.txid}:${input.vout}`);
        const previous = output(input.prevout);
        inputTotal += previous.amount;
        if (previous.script === script) sent += previous.amount;
      }
      for (const value of row.vout) {
        const next = output(value);
        outputTotal += next.amount;
        if (next.script === script) received += next.amount;
      }
      if (
        (received === 0n && sent === 0n) ||
        inputTotal < outputTotal ||
        inputTotal > BigInt(MAX_MONEY) ||
        typeof row.fee !== 'number' ||
        !Number.isSafeInteger(row.fee) ||
        row.fee < 0 ||
        BigInt(row.fee) !== inputTotal - outputTotal
      )
        throw new Error('Invalid pending transaction amounts or address.');
      transactions.push({
        txid: row.txid,
        received,
        sent,
        net: received - sent,
        fee: inputTotal - outputTotal,
      });
    }
    const after = await inventory();
    if (JSON.stringify([...seen].sort()) !== JSON.stringify(after.map((row) => row?.txid).sort()))
      throw new Error('Pending transactions changed during inspection. Refresh to check again.');
    await this.verifyNetwork(operationSignal);
    operationSignal.throwIfAborted();
    return {
      network: { ...this.identity },
      address,
      transactions: transactions.sort((left, right) => left.txid.localeCompare(right.txid)),
    };
  }

  async getSnapshot(
    address: string,
    signal?: AbortSignal,
  ): Promise<UtxoSnapshot<BitcoinNetworkIdentity>> {
    const owner = Address(bitcoinNetwork(this.identity)).decode(address);
    if (owner.type !== 'wpkh')
      throw new Error('Bitcoin scanning currently requires a P2WPKH address.');
    const script = OutScript.encode(owner);
    const operationSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(60_000)])
      : AbortSignal.timeout(60_000);
    await this.verifyNetwork(operationSignal);
    const heightText = await this.request('blocks/tip/height', operationSignal, undefined, 32);
    const height = Number(heightText);
    if (
      !/^(0|[1-9][0-9]*)$/.test(heightText) ||
      !Number.isSafeInteger(height) ||
      height > 0xffffffff
    )
      throw new Error('Invalid Bitcoin tip height.');
    const blockHash = await this.request(`block-height/${height}`, operationSignal, undefined, 128);
    if (!hashPattern.test(blockHash)) throw new Error('Invalid Bitcoin tip hash.');
    const path = `address/${encodeURIComponent(address)}/utxo`;
    const initial = rows(JSON.parse(await this.request(path, operationSignal)));
    const rawTransactions = new Map<string, Uint8Array>();
    const blockHashes = new Map<number, string>();
    const outputs: UtxoOutput[] = [];
    let downloaded = 0;
    for (const entry of initial) {
      if (entry.status.confirmed) {
        const inclusion = entry.status.block_height!;
        if (inclusion > height) throw new Error('Bitcoin tip changed during the scan.');
        let hash = blockHashes.get(inclusion);
        if (hash === undefined) {
          hash = await this.request(`block-height/${inclusion}`, operationSignal, undefined, 128);
          blockHashes.set(inclusion, hash);
        }
        if (hash !== entry.status.block_hash)
          throw new Error('Bitcoin confirmation is on a different fork.');
      }
      let previousTransaction = rawTransactions.get(entry.txid);
      if (!previousTransaction) {
        const remaining = 16_000_000 - downloaded;
        if (remaining <= 0) throw new Error('Bitcoin scan exceeds the download budget.');
        const raw = await this.request(
          `tx/${entry.txid}/hex`,
          operationSignal,
          undefined,
          Math.min(8_000_000, remaining),
        );
        if (!/^(?:[0-9a-f]{2})+$/.test(raw)) throw new Error('Invalid Bitcoin raw transaction.');
        downloaded += raw.length;
        if (downloaded > 16_000_000) throw new Error('Bitcoin scan exceeds the download budget.');
        previousTransaction = hex.decode(raw);
        rawTransactions.set(entry.txid, previousTransaction);
      }
      const output = {
        txid: entry.txid,
        index: entry.vout,
        amount: BigInt(entry.value),
        ...(entry.status.confirmed ? { blockHeight: entry.status.block_height } : {}),
        previousTransaction: previousTransaction.slice(),
      };
      validateBitcoinOutput(output, script);
      outputs.push(output);
    }
    const final = rows(JSON.parse(await this.request(path, operationSignal)));
    if (
      rowIdentity(initial) !== rowIdentity(final) ||
      (await this.request(`block-height/${height}`, operationSignal, undefined, 128)) !== blockHash
    )
      throw new Error('Bitcoin UTXOs or chain changed during the scan.');
    await this.verifyNetwork(operationSignal);
    return { network: { ...this.identity }, address, height, blockHash, outputs };
  }

  async estimateFeeRate(targetBlocks: number, signal?: AbortSignal): Promise<bigint> {
    if (!Number.isSafeInteger(targetBlocks) || targetBlocks < 1 || targetBlocks > 1008)
      throw new Error('Invalid Bitcoin fee confirmation target.');
    await this.verifyNetwork(signal);
    const estimates: unknown = JSON.parse(await this.request('fee-estimates', signal));
    if (!estimates || typeof estimates !== 'object' || Array.isArray(estimates))
      throw new Error('Invalid Bitcoin fee estimates.');
    const entries = Object.entries(estimates);
    if (
      entries.length === 0 ||
      entries.some(
        ([target, rate]) =>
          !/^[1-9][0-9]*$/.test(target) ||
          Number(target) > 1008 ||
          typeof rate !== 'number' ||
          !Number.isFinite(rate) ||
          rate <= 0 ||
          rate > 10_000,
      )
    )
      throw new Error('Invalid Bitcoin fee estimates.');
    entries.sort((left, right) => Number(left[0]) - Number(right[0]));
    const selected =
      entries.filter(([target]) => Number(target) <= targetBlocks).at(-1) ?? entries[0];
    return BigInt(Math.ceil(selected[1] as number));
  }

  async broadcast(transaction: Uint8Array, signal?: AbortSignal): Promise<string> {
    const raw = transaction.slice();
    if (raw.length > 4_000_000) throw new Error('Bitcoin transaction is too large.');
    const txid = Transaction.fromRaw(raw).id;
    await this.verifyNetwork(signal);
    try {
      const returned = await this.request('tx', signal, hex.encode(raw), 128);
      if (returned !== txid) throw new Error('Bitcoin node returned an unexpected transaction ID.');
      return txid;
    } catch (cause) {
      throw new Error('Bitcoin broadcast outcome is uncertain; do not automatically retry.', {
        cause,
      });
    }
  }
}
