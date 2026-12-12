import * as bip39 from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { createWalletLock } from '../../../lib/wallet/walletLock';
import { importAlgoMnemonic } from '../../../lib/algorand/wallet/algoWallet';
import { getNetworkSettings, saveNetworkSettings } from '../../../lib/network/networkStore';
import { cloneAlgorandPreset, cloneMoneroPreset } from '../../../lib/network/networks';
import { generateMoneroKeyMaterial } from '../../../lib/monero/wallet/keyMaterial';
import { saveMoneroWallet } from '../../../lib/wallet/moneroVault';
import { onExtensionMessage } from './extension';
import {
  discardPreparedTransactions,
  prepareTransaction,
  submitPreparedTransaction,
  type PrepareTransactionRequest,
} from '../../../lib/wallet/transactionService';
import { moneroNode } from './moneroNode';
import { importBitcoinWallet } from '../../../lib/bitcoin/wallet/walletVault';
import { saveBitcoinEndpoint } from '../../../lib/bitcoin/networkConnection';
import {
  activeConnectionAccounts,
  approveConnection,
} from '../../../lib/provider/connectionApproval';
import type { AlgorandNode } from './algorandNode';
import { BitcoinNode } from './bitcoinNode';
import { restoreZebgen, snapshotZebgen } from './setup';

export const SECRET = 'correct horse battery staple';
// The swap page origin every test persona has connected to.
export const SITE = 'http://127.0.0.1:5289';

export interface FundingWalletOptions {
  restoreHeight?: number;
  restoreNetwork?: string;
  scanRestoreHeights?: Record<string, number>;
}

// Background services that Zebgen's pages reach through extension messages.
export function connectZebgen(moneroNetwork: string): void {
  moneroNode.network = moneroNetwork;
  onExtensionMessage('monero:probeDaemon', () => ({ ok: true, height: moneroNode.height }));
  // The background worker's prepared-transaction service, for the popup page as owner.
  onExtensionMessage('wallet:prepareTransaction', (message) =>
    prepareTransaction(POPUP, message.request as PrepareTransactionRequest),
  );
  onExtensionMessage('wallet:submitTransaction', (message) =>
    submitPreparedTransaction(POPUP, message.id as string, message.lockSecret as string),
  );
  onExtensionMessage('wallet:discardTransactions', () => {
    discardPreparedTransactions(POPUP);
    return { ok: true };
  });
}
const POPUP = 'popup';

// A freshly installed Zebgen set up through its own APIs: lock, Algorand seed, a normal Monero
// funding wallet, optionally a Bitcoin wallet, settings pointing at the fake nodes, and an
// approved connection to the swap page.
export async function installZebgen(
  algod: AlgorandNode,
  wallet: FundingWalletOptions = {},
  bitcoin?: BitcoinNode,
  // A known identity and password, e.g. to reinstall Zebgen on a new device.
  { mnemonic = bip39.generateMnemonic(wordlist, 256), secret = SECRET } = {},
) {
  const algorand = cloneAlgorandPreset(algod.network);
  algorand.algod = algod.endpoint;
  algorand.indexer = algod.indexerEndpoint;
  // The Monero network Zebgen pairs with each Algorand network for swaps.
  const monero = cloneMoneroPreset(
    { localnet: 'regtest', testnet: 'stagenet', mainnet: 'mainnet' }[algod.network] as
      | 'regtest'
      | 'stagenet'
      | 'mainnet',
  );
  await saveNetworkSettings({ algorand, monero });
  connectZebgen(monero.network);
  await createWalletLock(secret);
  const { algoAddress } = await importAlgoMnemonic(mnemonic, secret);
  const funding = generateMoneroKeyMaterial(monero.networkType);
  const fundingWalletId = await saveMoneroWallet(
    funding,
    secret,
    wallet.restoreHeight ?? 12,
    true,
    wallet.restoreNetwork ?? monero.network,
    wallet.scanRestoreHeights,
  );
  let bitcoinAddress = '';
  if (bitcoin) {
    await saveBitcoinEndpoint(bitcoin.network, BitcoinNode.origin);
    ({ address: bitcoinAddress } = await importBitcoinWallet(
      bip39.generateMnemonic(wordlist, 256),
      secret,
      { network: bitcoin.network, account: 0 },
    ));
  }
  await approveConnection(SITE, await activeConnectionAccounts());
  return {
    algoAddress: algoAddress as string,
    mnemonic,
    funding,
    fundingWalletId,
    monero,
    bitcoinAddress,
  };
}

// The user edits a node setting; any request reviewed before must be reviewed again.
export async function changeNetworkSettings(): Promise<void> {
  const settings = await getNetworkSettings();
  await saveNetworkSettings({
    ...settings,
    algorand: { ...settings.algorand, indexer: { ...settings.algorand.indexer, port: 9000 } },
  });
}

export type Role = 'ali' | 'xin';
type Snapshot = Awaited<ReturnType<typeof snapshotZebgen>>;

// Both parties' Zebgen installs in one browser: one is active, the other's saved state waits.
export async function personas(saved: Record<Role, Snapshot>, first: Role, moneroNetwork: string) {
  const installs = new Map(Object.entries(saved) as [Role, Snapshot][]);
  let active = first;
  await restoreZebgen(installs.get(active)!);
  connectZebgen(moneroNetwork);
  return {
    get active() {
      return active;
    },
    // Switches the browser to the other party's Zebgen, keeping what this one saved.
    async become(role: Role) {
      if (role === active) return;
      installs.set(active, await snapshotZebgen());
      await restoreZebgen(installs.get(role)!);
      connectZebgen(moneroNetwork);
      active = role;
    },
  };
}
