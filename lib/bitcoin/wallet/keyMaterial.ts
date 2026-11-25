import { HDKey } from '@scure/bip32';
import { generateMnemonic, mnemonicToSeedSync, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { p2wpkh } from '@scure/btc-signer';
import { BITCOIN_GENESIS_HASHES } from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import { bitcoinNetwork, type BitcoinNetworkIdentity } from '../network.ts';

export type BitcoinNetworkId = BitcoinNetworkIdentity['network'];

export interface BitcoinWalletOptions {
  network: BitcoinNetworkId;
  account: number;
  passphrase?: string;
}

export function validateBitcoinWalletOptions(options: BitcoinWalletOptions) {
  if (!options || !Object.hasOwn(BITCOIN_GENESIS_HASHES, options.network))
    throw new Error('Unsupported Bitcoin network.');
  if (!Number.isSafeInteger(options.account) || options.account < 0 || options.account >= 2 ** 31)
    throw new Error('Bitcoin account must be an integer between 0 and 2147483647.');
  if (options.passphrase !== undefined && typeof options.passphrase !== 'string')
    throw new Error('Invalid BIP39 passphrase.');
  return {
    network: options.network,
    account: options.account,
    passphrase: options.passphrase ?? '',
  };
}

export function normalizeBitcoinMnemonic(mnemonic: string) {
  const normalized = mnemonic.trim().toLowerCase().split(/\s+/).join(' ');
  if (!validateMnemonic(normalized, wordlist)) throw new Error('Invalid English BIP39 mnemonic.');
  return normalized;
}

export function generateBitcoinMnemonic() {
  return generateMnemonic(wordlist, 256);
}

export function deriveBitcoinPublicDescriptors(mnemonic: string, options: BitcoinWalletOptions) {
  const { network, account, passphrase } = validateBitcoinWalletOptions(options);
  const seed = mnemonicToSeedSync(normalizeBitcoinMnemonic(mnemonic), passphrase);
  const versions =
    network === 'mainnet'
      ? { public: 0x0488b21e, private: 0x0488ade4 }
      : { public: 0x043587cf, private: 0x04358394 };
  let node: HDKey | undefined;
  try {
    node = HDKey.fromMasterSeed(seed, versions);
    for (const index of [
      84 + 2 ** 31,
      (network === 'mainnet' ? 0 : 1) + 2 ** 31,
      account + 2 ** 31,
    ]) {
      const child: HDKey = node.deriveChild(index);
      node.wipePrivateData();
      node = child;
    }
    const publicKey = node.publicExtendedKey;
    return { receiving: `wpkh(${publicKey}/0/*)`, change: `wpkh(${publicKey}/1/*)` };
  } finally {
    node?.wipePrivateData();
    seed.fill(0);
  }
}

export function deriveBitcoinWalletAddress(mnemonic: string, options: BitcoinWalletOptions) {
  const { network, account, passphrase } = validateBitcoinWalletOptions(options);
  const coinType = network === 'mainnet' ? 0 : 1;
  const derivationPath = `m/84'/${coinType}'/${account}'/0/0`;
  const seed = mnemonicToSeedSync(normalizeBitcoinMnemonic(mnemonic), passphrase);
  let node: HDKey | undefined;
  try {
    node = HDKey.fromMasterSeed(seed);
    for (const index of [84 + 2 ** 31, coinType + 2 ** 31, account + 2 ** 31, 0, 0]) {
      const child: HDKey = node.deriveChild(index);
      node.wipePrivateData();
      node = child;
    }
    if (!node.publicKey) throw new Error('Unable to derive Bitcoin public key.');
    const address = p2wpkh(
      node.publicKey,
      bitcoinNetwork({
        network,
        genesisHash: BITCOIN_GENESIS_HASHES[network],
        signetChallenge: '',
      }),
    ).address;
    if (!address) throw new Error('Unable to derive Bitcoin address.');
    return { address, derivationPath };
  } finally {
    node?.wipePrivateData();
    seed.fill(0);
  }
}

export async function withBitcoinSigningKey<Result>(
  mnemonic: string,
  options: BitcoinWalletOptions,
  operation: (privateKey: Uint8Array) => Promise<Result>,
): Promise<Result> {
  const { network, account, passphrase } = validateBitcoinWalletOptions(options);
  const seed = mnemonicToSeedSync(normalizeBitcoinMnemonic(mnemonic), passphrase);
  let node: HDKey | undefined;
  let privateKey: Uint8Array | undefined;
  try {
    node = HDKey.fromMasterSeed(seed);
    for (const index of [
      84 + 2 ** 31,
      (network === 'mainnet' ? 0 : 1) + 2 ** 31,
      account + 2 ** 31,
      0,
      0,
    ]) {
      const child: HDKey = node.deriveChild(index);
      node.wipePrivateData();
      node = child;
    }
    if (!node.privateKey) throw new Error('Bitcoin signing key is unavailable.');
    privateKey = node.privateKey.slice();
    return await operation(privateKey);
  } finally {
    privateKey?.fill(0);
    node?.wipePrivateData();
    seed.fill(0);
  }
}
