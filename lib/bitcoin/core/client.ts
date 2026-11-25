import { Address, OutScript, Transaction, p2wpkh } from '@scure/btc-signer';
import { HDKey } from '@scure/bip32';
import { hex } from '@scure/base';
import type {
  BitcoinAddressBalance,
  BitcoinAccountBalance,
  BitcoinAccountDataSource,
  BitcoinConfirmedAddressBalance,
  BitcoinPendingActivity,
  BitcoinPendingTransaction,
} from '../contracts.ts';
import type { UtxoOutput, UtxoSnapshot } from '../../chains/contracts.ts';
import { bitcoinNetwork, type BitcoinNetworkIdentity } from '../network.ts';
import { validateBitcoinOutput } from '../transactions.ts';
import {
  validateBitcoinCheckpoint,
  validateBitcoinCoreRecovery,
  type BitcoinCheckpoint,
  type BitcoinCoreRecovery,
} from '../recovery.ts';

export type BitcoinCoreRpc = (
  method: string,
  params: readonly unknown[],
  signal?: AbortSignal,
) => Promise<unknown>;

export interface BitcoinPublicDescriptors {
  readonly receiving: string;
  readonly change: string;
}

export interface BitcoinRecoveryOptions {
  readonly startHeight?: number;
  readonly startCheckpoint?: BitcoinCheckpoint;
  readonly rangeEnd?: number;
}

export interface BitcoinDiscoveryOptions extends BitcoinRecoveryOptions {
  readonly gapLimit?: number;
  readonly maxRangeEnd?: number;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid Bitcoin Core response.');
  return value as Record<string, unknown>;
}

function hash(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value))
    throw new Error('Invalid Bitcoin Core block or transaction hash.');
  return value;
}

function integer(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new Error('Invalid Bitcoin Core integer.');
  return value;
}

function satoshis(value: unknown): bigint {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 21_000_000)
    throw new Error('Invalid Bitcoin Core amount.');
  const scaled = Math.round(value * 100_000_000);
  if (scaled / 100_000_000 !== value) throw new Error('Invalid Bitcoin Core amount precision.');
  return BigInt(scaled);
}

function entries(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.length > 500)
    throw new Error('Invalid or oversized Bitcoin Core inventory.');
  return value.map(record);
}

function rawTransaction(value: unknown): Uint8Array {
  if (typeof value !== 'string' || value.length > 800_000 || !/^(?:[0-9a-f]{2})+$/.test(value))
    throw new Error('Invalid Bitcoin Core raw transaction.');
  return hex.decode(value);
}

export class BitcoinCore implements BitcoinAccountDataSource {
  private readonly identity: BitcoinNetworkIdentity;
  private readonly recoveredDescriptors = new Set<string>();
  private recoveredAccount?: BitcoinCoreRecovery;

  constructor(
    identity: BitcoinNetworkIdentity,
    private readonly rpc: BitcoinCoreRpc,
  ) {
    bitcoinNetwork(identity);
    if (identity.network === 'signet')
      throw new Error('Core Signet requires challenge verification and is not yet supported.');
    this.identity = Object.freeze({ ...identity });
  }

  async getNetworkIdentity(signal?: AbortSignal): Promise<BitcoinNetworkIdentity> {
    if ((await this.rpc('getblockhash', [0], signal)) !== this.identity.genesisHash)
      throw new Error('Bitcoin Core genesis does not match the selected network.');
    return { ...this.identity };
  }

  async getCheckpoint(signal?: AbortSignal, lookBack = 0): Promise<BitcoinCheckpoint> {
    if (!Number.isSafeInteger(lookBack) || lookBack < 0 || lookBack > 1000)
      throw new Error('Invalid Bitcoin checkpoint look-back.');
    await this.getNetworkIdentity(signal);
    const tip = await this.tip(signal);
    const height = Math.max(0, tip.height - lookBack);
    const blockHash = hash(await this.rpc('getblockhash', [height], signal));
    if ((await this.rpc('getblockhash', [height], signal)) !== blockHash)
      throw new Error('Bitcoin Core checkpoint changed during the request.');
    await this.getNetworkIdentity(signal);
    return validateBitcoinCheckpoint({ height, blockHash }, this.identity.network);
  }

  private async tip(signal?: AbortSignal) {
    const info = record(await this.rpc('getblockchaininfo', [], signal));
    if (info.initialblockdownload !== false || integer(info.headers) !== integer(info.blocks))
      throw new Error('Bitcoin Core is still syncing.');
    return { height: integer(info.blocks), blockHash: hash(info.bestblockhash), info };
  }

  private async wallet(signal?: AbortSignal) {
    const info = record(await this.rpc('getwalletinfo', [], signal));
    if (info.private_keys_enabled !== false || info.descriptors !== true)
      throw new Error('Bitcoin Core wallet must be descriptor-based and private-keys-disabled.');
    if (info.scanning !== false) throw new Error('Bitcoin Core watch-only scan is incomplete.');
    return info;
  }

  async createWatchWallet(signal?: AbortSignal): Promise<void> {
    await this.getNetworkIdentity(signal);
    await this.rpc('createwallet', ['zebgen-watchonly', true, true, '', false, true, true], signal);
    await this.wallet(signal);
  }

  async verifyWatchWallet(signal?: AbortSignal): Promise<void> {
    await this.getNetworkIdentity(signal);
    await this.wallet(signal);
  }

  async watchSwapPublicKey(publicKey: Uint8Array, signal?: AbortSignal): Promise<void> {
    if (publicKey.length !== 33 || ![2, 3].includes(publicKey[0]))
      throw new Error('Bitcoin swap tracking requires a compressed public key.');
    const raw = `wpkh(${hex.encode(publicKey)})`;
    await this.verifyWatchWallet(signal);
    const tip = await this.tip(signal);
    if (tip.info.pruned !== false)
      throw new Error('Bitcoin swap tracking requires an unpruned Core node.');
    const info = record(await this.rpc('getdescriptorinfo', [raw], signal));
    if (
      info.hasprivatekeys !== false ||
      info.issolvable !== true ||
      info.isrange !== false ||
      typeof info.descriptor !== 'string' ||
      info.descriptor.split('#')[0] !== raw ||
      !/#[a-z0-9]{8}$/.test(info.descriptor)
    )
      throw new Error('Bitcoin Core rejected the swap public descriptor.');
    const find = async () =>
      entries(record(await this.rpc('listdescriptors', [false], signal)).descriptors).find(
        (entry) => entry.desc === info.descriptor,
      );
    let stored = await find();
    if (!stored || ![0, 1].includes(stored.timestamp as number)) {
      const imported = entries(
        await this.rpc(
          'importdescriptors',
          [[{ desc: info.descriptor, active: false, timestamp: 0 }]],
          signal,
        ),
      );
      if (imported.length !== 1 || imported[0].success !== true)
        throw new Error('Bitcoin swap watch-only import or historical scan failed.');
      stored = await find();
    }
    const current = await this.tip(signal);
    const processed = record((await this.wallet(signal)).lastprocessedblock);
    if (
      !stored ||
      ![0, 1].includes(stored.timestamp as number) ||
      processed.height !== current.height ||
      processed.hash !== current.blockHash
    )
      throw new Error('Bitcoin swap watch-only scan is incomplete.');
    await this.getNetworkIdentity(signal);
    this.recoveredDescriptors.add(info.descriptor);
  }

  async importPublicDescriptors(
    descriptors: BitcoinPublicDescriptors,
    signal?: AbortSignal,
    options: BitcoinRecoveryOptions = {},
  ): Promise<BitcoinCoreRecovery> {
    const startHeight = options.startHeight ?? 0;
    const rangeEnd = options.rangeEnd ?? 999;
    if (
      !Number.isSafeInteger(startHeight) ||
      startHeight < 0 ||
      !Number.isSafeInteger(rangeEnd) ||
      rangeEnd < 19 ||
      rangeEnd > 9999
    )
      throw new Error('Invalid Bitcoin recovery starting height or address range.');
    const descriptorPattern = /^wpkh\((?:xpub|tpub)[1-9A-HJ-NP-Za-km-z]{107}\/[01]\/\*\)$/;
    if (
      !descriptorPattern.test(descriptors.receiving) ||
      !descriptorPattern.test(descriptors.change) ||
      !descriptors.receiving.endsWith('/0/*)') ||
      !descriptors.change.endsWith('/1/*)')
    )
      throw new Error('Only public receiving and change P2WPKH descriptors are supported.');
    if (descriptors.receiving.replace('/0/*)', '') !== descriptors.change.replace('/1/*)', ''))
      throw new Error('Bitcoin public descriptors must belong to the same account.');
    await this.getNetworkIdentity(signal);
    const tip = await this.tip(signal);
    if (startHeight > tip.height) throw new Error('Bitcoin recovery starts after the node tip.');
    if (tip.info.pruned !== false)
      throw new Error('Full Bitcoin recovery requires an unpruned Core node.');
    await this.wallet(signal);
    const start = {
      height: startHeight,
      blockHash: hash(await this.rpc('getblockhash', [startHeight], signal)),
    };
    if (options.startCheckpoint) {
      const saved = validateBitcoinCheckpoint(options.startCheckpoint, this.identity.network);
      if (saved.height !== startHeight || saved.blockHash !== start.blockHash)
        throw new Error(
          'Saved Bitcoin birth checkpoint changed; select full recovery or verify a new start.',
        );
    }
    let timestamp = 0;
    if (startHeight > 0) {
      const header = record(await this.rpc('getblockheader', [tip.blockHash, true], signal));
      if (header.height !== tip.height) throw new Error('Bitcoin Core tip header changed.');
      timestamp = integer(header.time);
      if (timestamp < 1 || timestamp > 0xffffffff)
        throw new Error('Invalid Bitcoin Core scan timestamp.');
    }
    const imports = [];
    const existing = entries(
      record(await this.rpc('listdescriptors', [false], signal)).descriptors,
    );
    for (const [index, descriptor] of [descriptors.receiving, descriptors.change].entries()) {
      const info = record(await this.rpc('getdescriptorinfo', [descriptor], signal));
      if (
        info.hasprivatekeys !== false ||
        info.isrange !== true ||
        info.issolvable !== true ||
        typeof info.descriptor !== 'string'
      )
        throw new Error('Bitcoin Core rejected the public descriptor.');
      const stored = existing.find((entry) => entry.desc === info.descriptor);
      const importedRange =
        stored && Array.isArray(stored.range)
          ? Math.max(rangeEnd, integer(stored.range[1]))
          : rangeEnd;
      if (importedRange > 19999)
        throw new Error('Existing Core keypool exceeds the supported recovery import range.');
      imports.push({
        desc: info.descriptor,
        timestamp,
        active: true,
        internal: index === 1,
        range: [0, importedRange],
      });
    }
    this.recoveredDescriptors.clear();
    this.recoveredAccount = undefined;
    const result = entries(await this.rpc('importdescriptors', [imports], signal));
    if (result.length !== 2 || result.some((entry) => entry.success !== true))
      throw new Error('Bitcoin Core descriptor import or scan did not complete.');
    if (startHeight > 0) {
      const scan = record(await this.rpc('rescanblockchain', [startHeight], signal));
      if (scan.start_height !== startHeight || integer(scan.stop_height) < tip.height)
        throw new Error('Bitcoin Core limited-history scan did not complete.');
    }
    await this.wallet(signal);
    await this.getNetworkIdentity(signal);
    const through = await this.tip(signal);
    const processed = record((await this.wallet(signal)).lastprocessedblock);
    if (
      processed.height !== through.height ||
      processed.hash !== through.blockHash ||
      (await this.rpc('getblockhash', [startHeight], signal)) !== start.blockHash
    )
      throw new Error('Bitcoin Core recovery checkpoint changed during the scan.');
    const receipt = validateBitcoinCoreRecovery(
      {
        version: 2,
        network: this.identity.network,
        genesisHash: this.identity.genesisHash,
        receiving: imports[0].desc,
        change: imports[1].desc,
        fromHeight: startHeight,
        rangeEnd,
        start,
        timestamp,
        through: { height: through.height, blockHash: through.blockHash },
      },
      this.identity.network,
    );
    for (const descriptor of imports) this.recoveredDescriptors.add(descriptor.desc);
    this.recoveredAccount = receipt;
    return receipt;
  }

  async discoverPublicDescriptors(
    descriptors: BitcoinPublicDescriptors,
    signal?: AbortSignal,
    options: BitcoinDiscoveryOptions = {},
  ): Promise<BitcoinCoreRecovery> {
    const gapLimit = options.gapLimit ?? 20;
    const maxRangeEnd = options.maxRangeEnd ?? 9999;
    let rangeEnd = options.rangeEnd ?? 999;
    if (
      !Number.isSafeInteger(gapLimit) ||
      gapLimit < 1 ||
      gapLimit > 1000 ||
      !Number.isSafeInteger(maxRangeEnd) ||
      maxRangeEnd < rangeEnd ||
      maxRangeEnd > 9999
    )
      throw new Error('Invalid Bitcoin discovery gap or range limit.');
    try {
      for (let round = 0; round < 32; round++) {
        signal?.throwIfAborted();
        const recovery = await this.importPublicDescriptors(descriptors, signal, {
          ...options,
          rangeEnd,
        });
        const activity = record(
          await this.rpc(
            'listsinceblock',
            [this.identity.genesisHash, 1, true, false, true],
            signal,
          ),
        );
        const tip = await this.tip(signal);
        if (activity.lastblock !== tip.blockHash || recovery.through.blockHash !== tip.blockHash)
          throw new Error('Bitcoin Core discovery checkpoint changed.');
        const highest: (number | null)[] = [null, null];
        const seen = new Set<string>();
        for (const entry of entries(activity.transactions)) {
          signal?.throwIfAborted();
          if (
            !['send', 'receive', 'generate', 'immature', 'orphan'].includes(
              entry.category as string,
            )
          )
            throw new Error('Invalid Bitcoin Core discovery transaction category.');
          if (entry.category === 'send') continue;
          if (typeof entry.address !== 'string')
            throw new Error('Missing Bitcoin Core discovery address.');
          if (seen.has(entry.address)) continue;
          seen.add(entry.address);
          const info = record(await this.rpc('getaddressinfo', [entry.address], signal));
          const child = this.publicChild(entry.address, info, recovery);
          if (child) highest[child.branch] = Math.max(highest[child.branch] ?? -1, child.index);
        }
        const final = await this.tip(signal);
        const processed = record((await this.wallet(signal)).lastprocessedblock);
        if (
          final.blockHash !== tip.blockHash ||
          processed.hash !== tip.blockHash ||
          processed.height !== tip.height ||
          (await this.rpc('getblockhash', [recovery.fromHeight], signal)) !==
            recovery.start?.blockHash
        )
          throw new Error('Bitcoin Core discovery checkpoint changed.');
        const requiredEnd = Math.max(highest[0] ?? -1, highest[1] ?? -1) + gapLimit;
        if (requiredEnd <= rangeEnd || rangeEnd === maxRangeEnd) {
          const receipt = validateBitcoinCoreRecovery(
            {
              ...recovery,
              discovery: {
                gapLimit,
                maxRangeEnd,
                receivingLastUsed: highest[0],
                changeLastUsed: highest[1],
                status: requiredEnd <= rangeEnd ? 'gap-found' : 'range-limit',
              },
            },
            this.identity.network,
          );
          this.recoveredAccount = receipt;
          return receipt;
        }
        rangeEnd = Math.min(maxRangeEnd, Math.max(requiredEnd, rangeEnd + 100));
      }
      throw new Error('Bitcoin discovery scan budget reached; choose a wider explicit range.');
    } catch (error) {
      this.recoveredDescriptors.clear();
      this.recoveredAccount = undefined;
      throw error;
    }
  }

  async restorePublicDescriptors(
    receipt: BitcoinCoreRecovery,
    descriptors: BitcoinPublicDescriptors,
    signal?: AbortSignal,
  ): Promise<void> {
    this.recoveredDescriptors.clear();
    this.recoveredAccount = undefined;
    const recovery = validateBitcoinCoreRecovery(receipt, this.identity.network);
    if (
      recovery.receiving.split('#')[0] !== descriptors.receiving ||
      recovery.change.split('#')[0] !== descriptors.change
    )
      throw new Error('Bitcoin Core recovery does not belong to this wallet.');
    await this.getNetworkIdentity(signal);
    const tip = await this.tip(signal);
    if (
      tip.height < recovery.through.height ||
      (await this.rpc('getblockhash', [recovery.through.height], signal)) !==
        recovery.through.blockHash
    )
      throw new Error('Bitcoin Core recovery checkpoint changed; verify recovery again.');
    if (
      recovery.start &&
      (await this.rpc('getblockhash', [recovery.start.height], signal)) !== recovery.start.blockHash
    )
      throw new Error('Bitcoin Core recovery start checkpoint changed; verify recovery again.');
    const wallet = await this.wallet(signal);
    const processed = record(wallet.lastprocessedblock);
    if (processed.height !== tip.height || processed.hash !== tip.blockHash)
      throw new Error('Bitcoin Core watch-only wallet has not caught up.');
    const inventory = record(await this.rpc('listdescriptors', [false], signal));
    const stored = entries(inventory.descriptors);
    for (const [index, descriptor] of [recovery.receiving, recovery.change].entries()) {
      const found = stored.find((entry) => entry.desc === descriptor);
      if (
        !found ||
        !Number.isSafeInteger(found.timestamp) ||
        (found.timestamp as number) < 0 ||
        (found.timestamp as number) > Math.max(1, recovery.timestamp ?? 0) ||
        (found.internal !== (index === 1) &&
          !(found.active === false && found.internal === undefined)) ||
        !Array.isArray(found.range) ||
        found.range[0] !== 0 ||
        integer(found.range[1]) < recovery.rangeEnd
      )
        throw new Error('Bitcoin Core public descriptor recovery is missing or incomplete.');
    }
    await this.getNetworkIdentity(signal);
    this.recoveredDescriptors.add(recovery.receiving);
    this.recoveredDescriptors.add(recovery.change);
    this.recoveredAccount = recovery;
  }

  private publicChild(
    address: string,
    info: Record<string, unknown>,
    recovery: BitcoinCoreRecovery,
  ) {
    const branch = [recovery.receiving, recovery.change].indexOf(info.parent_desc as string);
    if (branch < 0) return null;
    const path =
      typeof info.hdkeypath === 'string'
        ? /^m\/([01])\/(0|[1-9][0-9]*)$/.exec(info.hdkeypath)
        : null;
    if (
      !path ||
      Number(path[1]) !== branch ||
      !Number.isSafeInteger(Number(path[2])) ||
      Number(path[2]) > 0x7fffffff
    )
      throw new Error('Invalid Bitcoin Core public derivation path.');
    const index = Number(path[2]);
    const account = HDKey.fromExtendedKey(
      recovery.receiving.slice(5).split('/')[0],
      this.identity.network === 'mainnet' ? undefined : { public: 0x043587cf, private: 0x04358394 },
    );
    const publicKey = account.deriveChild(branch).deriveChild(index).publicKey;
    if (
      !publicKey ||
      info.ismine !== true ||
      info.solvable !== true ||
      p2wpkh(publicKey, bitcoinNetwork(this.identity)).address !== address
    )
      throw new Error('Bitcoin Core address does not match its public descriptor.');
    return { branch, index, script: this.script(address) };
  }

  async getAccountBalance(signal?: AbortSignal): Promise<BitcoinAccountBalance> {
    const recovery = this.recoveredAccount;
    if (!recovery) throw new Error('Bitcoin Core account recovery coverage has not been verified.');
    const operationSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(60_000)])
      : AbortSignal.timeout(60_000);
    operationSignal.throwIfAborted();
    await this.restorePublicDescriptors(
      recovery,
      { receiving: recovery.receiving.split('#')[0], change: recovery.change.split('#')[0] },
      operationSignal,
    );
    const tip = await this.tip(operationSignal);
    const params = [0, 9999999, [], true, { include_immature_coinbase: true, maximumCount: 501 }];
    const inventory = () => this.rpc('listunspent', params, operationSignal).then(entries);
    const rows = await inventory();
    const owners = new Map<string, ReturnType<BitcoinCore['publicChild']>>();
    const owner = async (address: string) => {
      if (!owners.has(address))
        owners.set(
          address,
          this.publicChild(
            address,
            record(await this.rpc('getaddressinfo', [address], operationSignal)),
            recovery,
          ),
        );
      const child = owners.get(address);
      return child && child.index <= recovery.rangeEnd ? child : null;
    };
    let confirmed = 0n;
    let pending = 0n;
    let immature = 0n;
    const seen = new Set<string>();
    for (const row of rows) {
      operationSignal.throwIfAborted();
      if (!Array.isArray(row.parent_descs))
        throw new Error('Missing Bitcoin Core output descriptors.');
      if (!row.parent_descs.some((desc) => desc === recovery.receiving || desc === recovery.change))
        continue;
      if (typeof row.address !== 'string') throw new Error('Missing Bitcoin Core account address.');
      const child = await owner(row.address);
      if (!owners.get(row.address))
        throw new Error('Bitcoin Core output ownership disagrees with its descriptor.');
      if (!child) continue;
      const txid = hash(row.txid);
      const index = integer(row.vout);
      const outpoint = `${txid}:${index}`;
      if (index > 0xffffffff || seen.has(outpoint) || row.scriptPubKey !== hex.encode(child.script))
        throw new Error('Invalid or duplicate Bitcoin Core account output.');
      seen.add(outpoint);
      const coin = record(await this.rpc('gettxout', [txid, index, true], operationSignal));
      const amount = satoshis(row.amount);
      const confirmations = integer(row.confirmations);
      if (
        confirmations > tip.height ||
        coin.bestblock !== tip.blockHash ||
        satoshis(coin.value) !== amount ||
        coin.confirmations !== confirmations ||
        record(coin.scriptPubKey).hex !== row.scriptPubKey ||
        typeof coin.coinbase !== 'boolean'
      )
        throw new Error('Bitcoin Core account output changed during the scan.');
      if (coin.coinbase && confirmations <= 100) immature += amount;
      else if (confirmations === 0) pending += amount;
      else confirmed += amount;
    }
    const activityParams = [tip.blockHash, 1, true, false, true];
    const pendingActivity = async () => {
      const activity = record(await this.rpc('listsinceblock', activityParams, operationSignal));
      if (activity.lastblock !== tip.blockHash)
        throw new Error('Bitcoin Core account tip changed.');
      return [
        ...new Set(
          entries(activity.transactions)
            .filter((entry) => entry.confirmations === 0)
            .map((entry) => hash(entry.txid)),
        ),
      ].sort();
    };
    const txids = await pendingActivity();
    let downloaded = 0;
    const transactions = new Map<string, Awaited<ReturnType<BitcoinCore['transaction']>>>();
    const loadTransaction = async (txid: string) => {
      if (!transactions.has(txid)) {
        const transaction = await this.transaction(txid, operationSignal);
        downloaded += transaction.raw.length;
        if (downloaded > 8_000_000)
          throw new Error('Bitcoin Core account pending download budget exceeded.');
        transactions.set(txid, transaction);
      }
      return transactions.get(txid)!;
    };
    const spent = new Set<string>();
    let inputs = 0;
    for (const txid of txids) {
      const transaction = await loadTransaction(txid);
      operationSignal.throwIfAborted();
      if (transaction.confirmations !== 0)
        throw new Error('Bitcoin Core account pending activity changed.');
      for (let index = 0; index < transaction.parsed.inputsLength; index++) {
        if (++inputs > 500) throw new Error('Bitcoin Core account pending input budget exceeded.');
        const input = transaction.parsed.getInput(index);
        if (!input.txid || input.index === undefined)
          throw new Error('Invalid Bitcoin Core account pending input.');
        const outpoint = `${hex.encode(input.txid)}:${input.index}`;
        if (spent.has(outpoint))
          throw new Error('Conflicting Bitcoin Core account pending activity.');
        spent.add(outpoint);
        const result = await this.rpc(
          'gettxout',
          [hex.encode(input.txid), input.index, false],
          operationSignal,
        );
        if (!result) continue;
        const coin = record(result);
        const script = record(coin.scriptPubKey);
        if (typeof script.hex !== 'string' || !/^0014[0-9a-f]{40}$/.test(script.hex)) continue;
        const address = Address(bitcoinNetwork(this.identity)).encode(
          OutScript.decode(hex.decode(script.hex)),
        );
        const child = await owner(address);
        if (!child) continue;
        if (coin.coinbase === true && integer(coin.confirmations) <= 100)
          throw new Error('Bitcoin Core pending spend uses an immature coinbase.');
        const previous = await loadTransaction(hex.encode(input.txid));
        const amount = satoshis(coin.value);
        validateBitcoinOutput(
          {
            txid: hex.encode(input.txid),
            index: input.index,
            amount,
            previousTransaction: previous.raw,
          },
          child.script,
        );
        confirmed += amount;
        pending -= amount;
      }
    }
    const signature = (items: Record<string, unknown>[]) =>
      JSON.stringify(
        items
          .map((row) => [
            row.txid,
            row.vout,
            row.address,
            row.amount,
            row.confirmations,
            row.scriptPubKey,
            row.parent_descs,
          ])
          .sort(),
      );
    if (
      signature(rows) !== signature(await inventory()) ||
      JSON.stringify(txids) !== JSON.stringify(await pendingActivity()) ||
      (await this.tip(operationSignal)).blockHash !== tip.blockHash ||
      (await this.rpc('getblockhash', [recovery.fromHeight], operationSignal)) !==
        (recovery.start?.blockHash ?? this.identity.genesisHash)
    )
      throw new Error('Bitcoin Core account balance changed during the scan.');
    const processed = record((await this.wallet(operationSignal)).lastprocessedblock);
    if (processed.hash !== tip.blockHash || processed.height !== tip.height)
      throw new Error('Bitcoin Core account wallet has not caught up.');
    const total = confirmed + pending + immature;
    const maximum = 21_000_000n * 100_000_000n;
    if (
      confirmed < 0n ||
      confirmed > maximum ||
      confirmed + pending < 0n ||
      immature < 0n ||
      immature > maximum ||
      total < 0n ||
      total > maximum
    )
      throw new Error('Invalid Bitcoin Core account balance.');
    operationSignal.throwIfAborted();
    return {
      network: { ...this.identity },
      confirmed,
      pending,
      immature,
      total,
      coverage: {
        fromHeight: recovery.fromHeight,
        rangeEnd: recovery.rangeEnd,
        through: { height: tip.height, blockHash: tip.blockHash },
        ...(recovery.discovery ? { discovery: recovery.discovery } : {}),
      },
    };
  }

  private script(address: string): Uint8Array {
    const owner = Address(bitcoinNetwork(this.identity)).decode(address);
    if (owner.type !== 'wpkh') throw new Error('Bitcoin Core currently requires a P2WPKH address.');
    return OutScript.encode(owner);
  }

  private async inventory(address: string, signal?: AbortSignal) {
    return entries(await this.rpc('listunspent', [0, 9999999, [address], true], signal));
  }

  private async trackedInventory(address: string, signal?: AbortSignal) {
    if (this.recoveredDescriptors.size === 0)
      throw new Error('Bitcoin Core recovery coverage has not been verified.');
    const script = this.script(address);
    await this.getNetworkIdentity(signal);
    const tip = await this.tip(signal);
    await this.wallet(signal);
    const addressInfo = record(await this.rpc('getaddressinfo', [address], signal));
    if (
      addressInfo.ismine !== true ||
      addressInfo.solvable !== true ||
      typeof addressInfo.parent_desc !== 'string' ||
      !this.recoveredDescriptors.has(addressInfo.parent_desc)
    )
      throw new Error('Bitcoin address is not tracked by the Core watch-only wallet.');
    const rows = await this.inventory(address, signal);
    const seen = new Set<string>();
    for (const row of rows) {
      const outpoint = `${hash(row.txid)}:${integer(row.vout)}`;
      if (
        integer(row.vout) > 0xffffffff ||
        seen.has(outpoint) ||
        row.address !== address ||
        row.scriptPubKey !== hex.encode(script)
      )
        throw new Error('Invalid or duplicate Bitcoin Core outpoint.');
      integer(row.confirmations);
      satoshis(row.amount);
      seen.add(outpoint);
    }
    return { tip, rows };
  }

  private async verifyInventory(
    address: string,
    initial: { tip: { blockHash: string }; rows: Record<string, unknown>[] },
    signal?: AbortSignal,
  ) {
    const final = await this.inventory(address, signal);
    const signature = (rows: Record<string, unknown>[]) =>
      JSON.stringify(
        rows
          .map((row) => [
            row.txid,
            row.vout,
            row.amount,
            row.confirmations,
            row.scriptPubKey,
            row.address,
          ])
          .sort(),
      );
    const tip = await this.tip(signal);
    if (signature(initial.rows) !== signature(final) || initial.tip.blockHash !== tip.blockHash)
      throw new Error('Bitcoin Core UTXOs or chain changed during the scan.');
    const wallet = await this.wallet(signal);
    const processed = record(wallet.lastprocessedblock);
    if (processed.hash !== tip.blockHash || processed.height !== tip.height)
      throw new Error('Bitcoin Core wallet has not caught up with the node.');
    await this.getNetworkIdentity(signal);
  }

  private async transaction(txid: string, signal?: AbortSignal) {
    const transaction = record(await this.rpc('gettransaction', [txid, true], signal));
    const raw = rawTransaction(transaction.hex);
    const parsed = Transaction.fromRaw(raw, {
      allowUnknownInputs: true,
      allowUnknownOutputs: true,
    });
    if (parsed.id !== txid) throw new Error('Bitcoin Core returned a different transaction.');
    return {
      raw,
      parsed,
      blockhash: transaction.blockhash,
      confirmations: integer(transaction.confirmations),
    };
  }

  async getSnapshot(
    address: string,
    signal?: AbortSignal,
  ): Promise<UtxoSnapshot<BitcoinNetworkIdentity>> {
    const script = this.script(address);
    const operationSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
      : AbortSignal.timeout(30_000);
    const tracked = await this.trackedInventory(address, operationSignal);
    const { tip, rows: initial } = tracked;
    const outputs: UtxoOutput[] = [];
    const seen = new Set<string>();
    let downloaded = 0;
    for (const entry of initial) {
      const txid = hash(entry.txid);
      const index = integer(entry.vout);
      const confirmations = integer(entry.confirmations);
      if (index > 0xffffffff || seen.has(`${txid}:${index}`) || entry.address !== address)
        throw new Error('Invalid or duplicate Bitcoin Core outpoint.');
      seen.add(`${txid}:${index}`);
      const previous = await this.transaction(txid, operationSignal);
      downloaded += previous.raw.length;
      if (downloaded > 8_000_000)
        throw new Error('Bitcoin Core inventory exceeds the download budget.');
      if (confirmations !== previous.confirmations)
        throw new Error('Bitcoin Core confirmations changed during the scan.');
      let blockHeight: number | undefined;
      if (confirmations > 0) {
        const blockHash = hash(previous.blockhash);
        const header = record(await this.rpc('getblockheader', [blockHash, true], operationSignal));
        blockHeight = integer(header.height);
        if (
          blockHeight > tip.height ||
          confirmations !== tip.height - blockHeight + 1 ||
          (await this.rpc('getblockhash', [blockHeight], operationSignal)) !== blockHash
        )
          throw new Error('Bitcoin Core confirmation is on a different fork.');
      }
      const output = {
        txid,
        index,
        amount: satoshis(entry.amount),
        ...(blockHeight === undefined ? {} : { blockHeight }),
        previousTransaction: previous.raw,
      };
      validateBitcoinOutput(output, script);
      const unspent = await this.rpc('gettxout', [txid, index, true], operationSignal);
      if (!unspent || satoshis(record(unspent).value) !== output.amount)
        throw new Error('Bitcoin Core output was spent or changed during the scan.');
      outputs.push(output);
    }
    await this.verifyInventory(address, tracked, operationSignal);
    return {
      network: { ...this.identity },
      address,
      height: tip.height,
      blockHash: tip.blockHash,
      outputs,
    };
  }

  async getPendingTransactions(
    address: string,
    signal?: AbortSignal,
  ): Promise<BitcoinPendingActivity> {
    const operationSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(60_000)])
      : AbortSignal.timeout(60_000);
    operationSignal.throwIfAborted();
    const script = hex.encode(this.script(address));
    await this.getNetworkIdentity(operationSignal);
    const tip = await this.tip(operationSignal);
    const inventory = async () => {
      const response = record(await this.rpc('getrawmempool', [false, true], operationSignal));
      const sequence = integer(response.mempool_sequence);
      if (!Array.isArray(response.txids) || response.txids.length > 500)
        throw new Error('Pending inspection exceeded the 500-transaction mempool limit.');
      const txids = response.txids.map(hash).sort();
      if (new Set(txids).size !== txids.length)
        throw new Error('Invalid Bitcoin Core mempool inventory.');
      return { sequence, txids };
    };
    const before = await inventory();
    const parsed = new Map<string, Transaction>();
    let downloaded = 0;
    let inputCount = 0;
    for (const txid of before.txids) {
      operationSignal.throwIfAborted();
      const raw = rawTransaction(
        await this.rpc('getrawtransaction', [txid, false], operationSignal),
      );
      downloaded += raw.length;
      if (downloaded > 8_000_000)
        throw new Error('Pending inspection exceeded the download limit.');
      const transaction = Transaction.fromRaw(raw, {
        allowUnknownInputs: true,
        allowUnknownOutputs: true,
      });
      if (transaction.id !== txid)
        throw new Error('Bitcoin Core substituted a pending transaction.');
      inputCount += transaction.inputsLength;
      if (inputCount > 2000) throw new Error('Pending inspection exceeded the input limit.');
      parsed.set(txid, transaction);
    }
    const transactions: BitcoinPendingTransaction[] = [];
    const spent = new Set<string>();
    for (const [txid, transaction] of parsed) {
      operationSignal.throwIfAborted();
      let received = 0n;
      let sent = 0n;
      let inputTotal = 0n;
      let outputTotal = 0n;
      for (let index = 0; index < transaction.outputsLength; index++) {
        const output = transaction.getOutput(index);
        if (output.amount === undefined || !output.script)
          throw new Error('Invalid pending output.');
        outputTotal += output.amount;
        if (hex.encode(output.script) === script) received += output.amount;
      }
      for (let index = 0; index < transaction.inputsLength; index++) {
        operationSignal.throwIfAborted();
        const input = transaction.getInput(index);
        if (!input.txid || input.index === undefined) throw new Error('Invalid pending input.');
        const parentId = hex.encode(input.txid);
        const outpoint = `${parentId}:${input.index}`;
        if (spent.has(outpoint)) throw new Error('Conflicting pending transactions.');
        spent.add(outpoint);
        const parent = parsed.get(parentId);
        let value: bigint;
        let ownerScript: string;
        if (parent) {
          if (input.index >= parent.outputsLength)
            throw new Error('Invalid pending parent output.');
          const output = parent.getOutput(input.index);
          if (output.amount === undefined || !output.script)
            throw new Error('Invalid pending parent output.');
          value = output.amount;
          ownerScript = hex.encode(output.script);
        } else {
          const coin = record(
            await this.rpc('gettxout', [parentId, input.index, false], operationSignal),
          );
          if (coin.bestblock !== tip.blockHash || integer(coin.confirmations) < 1)
            throw new Error('Pending input checkpoint changed or its value is unknown.');
          value = satoshis(coin.value);
          const output = record(coin.scriptPubKey);
          if (typeof output.hex !== 'string' || !/^(?:[0-9a-f]{2})*$/.test(output.hex))
            throw new Error('Invalid pending input script.');
          ownerScript = output.hex;
        }
        inputTotal += value;
        if (ownerScript === script) sent += value;
      }
      if (inputTotal < outputTotal || inputTotal > 2_100_000_000_000_000n)
        throw new Error('Invalid pending transaction amounts.');
      if (received > 0n || sent > 0n)
        transactions.push({
          txid,
          received,
          sent,
          net: received - sent,
          fee: inputTotal - outputTotal,
        });
    }
    const after = await inventory();
    const current = await this.tip(operationSignal);
    await this.getNetworkIdentity(operationSignal);
    if (JSON.stringify(before) !== JSON.stringify(after) || current.blockHash !== tip.blockHash)
      throw new Error('Bitcoin Core mempool changed during inspection. Refresh to check again.');
    operationSignal.throwIfAborted();
    return { network: { ...this.identity }, address, transactions };
  }

  async scanConfirmedBalance(
    address: string,
    signal?: AbortSignal,
  ): Promise<BitcoinConfirmedAddressBalance> {
    const operationSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(1_800_000)])
      : AbortSignal.timeout(1_800_000);
    operationSignal.throwIfAborted();
    const script = hex.encode(this.script(address));
    await this.getNetworkIdentity(operationSignal);
    const before = await this.tip(operationSignal);
    const scan = record(
      await this.rpc('scantxoutset', ['start', [`addr(${address})`]], operationSignal),
    );
    operationSignal.throwIfAborted();
    if (
      scan.success !== true ||
      scan.height !== before.height ||
      scan.bestblock !== before.blockHash
    )
      throw new Error('Bitcoin Core UTXO scan is incomplete or its checkpoint changed.');
    const outputs = entries(scan.unspents);
    let total = 0n;
    let immature = 0n;
    const seen = new Set<string>();
    for (const output of outputs) {
      operationSignal.throwIfAborted();
      const txid = hash(output.txid);
      const index = integer(output.vout);
      const height = integer(output.height);
      const outpoint = `${txid}:${index}`;
      if (
        index > 0xffffffff ||
        seen.has(outpoint) ||
        output.scriptPubKey !== script ||
        height < 1 ||
        height > before.height
      )
        throw new Error('Invalid Bitcoin Core address UTXO.');
      seen.add(outpoint);
      const coin = record(await this.rpc('gettxout', [txid, index, false], operationSignal));
      const amount = satoshis(output.amount);
      if (
        coin.bestblock !== before.blockHash ||
        satoshis(coin.value) !== amount ||
        record(coin.scriptPubKey).hex !== script ||
        coin.confirmations !== before.height - height + 1 ||
        typeof coin.coinbase !== 'boolean'
      )
        throw new Error('Bitcoin Core address UTXO changed during the scan.');
      total += amount;
      if (coin.coinbase && integer(coin.confirmations) <= 100) immature += amount;
    }
    if (total !== satoshis(scan.total_amount) || total > 2_100_000_000_000_000n)
      throw new Error('Bitcoin Core UTXO scan total does not match its outputs.');
    const after = await this.tip(operationSignal);
    await this.getNetworkIdentity(operationSignal);
    if (after.height !== before.height || after.blockHash !== before.blockHash)
      throw new Error(
        'Bitcoin Core UTXO scan checkpoint changed. Refresh to scan the current tip.',
      );
    operationSignal.throwIfAborted();
    return {
      network: { ...this.identity },
      address,
      confirmedOnly: true,
      confirmed: total - immature,
      pending: null,
      immature,
      total,
      height: before.height,
      blockHash: before.blockHash,
    };
  }

  async getBalance(address: string, signal?: AbortSignal): Promise<BitcoinAddressBalance> {
    const operationSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
      : AbortSignal.timeout(30_000);
    const tracked = await this.trackedInventory(address, operationSignal);
    const script = this.script(address);
    let confirmed = tracked.rows
      .filter((entry) => entry.confirmations !== 0)
      .reduce((sum, entry) => sum + satoshis(entry.amount), 0n);
    let pending = tracked.rows
      .filter((entry) => entry.confirmations === 0)
      .reduce((sum, entry) => sum + satoshis(entry.amount), 0n);
    const activity = record(
      await this.rpc('listsinceblock', [tracked.tip.blockHash, 1, true, false], operationSignal),
    );
    const txids = new Set(
      entries(activity.transactions)
        .filter((entry) => entry.confirmations === 0)
        .map((entry) => hash(entry.txid)),
    );
    const spent = new Set<string>();
    let inputs = 0;
    for (const txid of txids) {
      const transaction = await this.transaction(txid, operationSignal);
      if (transaction.confirmations !== 0)
        throw new Error('Bitcoin Core pending activity changed.');
      const parsed = transaction.parsed;
      for (let index = 0; index < parsed.inputsLength; index++) {
        if (++inputs > 500)
          throw new Error('Bitcoin Core pending activity exceeds the input limit.');
        const input = parsed.getInput(index);
        if (!input.txid || input.index === undefined)
          throw new Error('Invalid Bitcoin Core pending input.');
        const outpoint = `${hex.encode(input.txid)}:${input.index}`;
        if (spent.has(outpoint)) throw new Error('Conflicting Bitcoin Core pending activity.');
        spent.add(outpoint);
        const unspent = await this.rpc(
          'gettxout',
          [hex.encode(input.txid), input.index, false],
          operationSignal,
        );
        if (!unspent) continue;
        const coin = record(unspent);
        if (record(coin.scriptPubKey).hex === hex.encode(script)) {
          const previous = await this.transaction(hex.encode(input.txid), operationSignal);
          const amount = satoshis(coin.value);
          validateBitcoinOutput(
            {
              txid: hex.encode(input.txid),
              index: input.index,
              amount,
              previousTransaction: previous.raw,
            },
            script,
          );
          confirmed += amount;
          pending -= amount;
        }
      }
    }
    await this.verifyInventory(address, tracked, operationSignal);
    const finalActivity = record(
      await this.rpc('listsinceblock', [tracked.tip.blockHash, 1, true, false], operationSignal),
    );
    const finalTxids = new Set(
      entries(finalActivity.transactions)
        .filter((entry) => entry.confirmations === 0)
        .map((entry) => hash(entry.txid)),
    );
    if (JSON.stringify([...txids].sort()) !== JSON.stringify([...finalTxids].sort()))
      throw new Error('Bitcoin Core pending activity changed during the scan.');
    const maximum = 21_000_000n * 100_000_000n;
    if (
      confirmed < 0n ||
      confirmed > maximum ||
      confirmed + pending < 0n ||
      confirmed + pending > maximum
    )
      throw new Error('Invalid Bitcoin Core balance.');
    return {
      network: { ...this.identity },
      address,
      confirmed,
      pending,
      total: confirmed + pending,
    };
  }

  async estimateFeeRate(targetBlocks: number, signal?: AbortSignal): Promise<bigint> {
    if (!Number.isSafeInteger(targetBlocks) || targetBlocks < 1 || targetBlocks > 1008)
      throw new Error('Invalid Bitcoin fee confirmation target.');
    await this.getNetworkIdentity(signal);
    const result = record(
      await this.rpc('estimatesmartfee', [targetBlocks, 'conservative'], signal),
    );
    const rate = satoshis(result.feerate);
    if (rate <= 0n || rate > 10_000_000n)
      throw new Error('Invalid or unavailable Bitcoin Core fee estimate.');
    return (rate + 999n) / 1000n;
  }

  async broadcast(transaction: Uint8Array, signal?: AbortSignal): Promise<string> {
    const raw = transaction.slice();
    if (raw.length > 400_000) throw new Error('Bitcoin Core transaction is too large.');
    const txid = Transaction.fromRaw(raw).id;
    await this.getNetworkIdentity(signal);
    try {
      if ((await this.rpc('sendrawtransaction', [hex.encode(raw)], signal)) !== txid)
        throw new Error('Bitcoin Core returned a different transaction ID.');
      return txid;
    } catch (cause) {
      throw new Error('Bitcoin broadcast outcome is uncertain; do not automatically retry.', {
        cause,
      });
    }
  }
}
