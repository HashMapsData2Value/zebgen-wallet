import { NETWORK, TEST_NETWORK } from '@scure/btc-signer';
import {
  BITCOIN_GENESIS_HASHES,
  type BitcoinNetworkIdentity,
} from 'leakswap-utils/dist/bitcoinSwapHandshake.js';

export type { BitcoinNetworkIdentity } from 'leakswap-utils/dist/bitcoinSwapHandshake.js';

export function bitcoinNetwork(identity: BitcoinNetworkIdentity) {
  if (
    !identity ||
    !Object.hasOwn(BITCOIN_GENESIS_HASHES, identity.network) ||
    identity.genesisHash !== BITCOIN_GENESIS_HASHES[identity.network] ||
    identity.signetChallenge !== ''
  )
    throw new Error('Unsupported Bitcoin network identity.');
  if (identity.network === 'mainnet') return NETWORK;
  if (identity.network === 'regtest') return { ...TEST_NETWORK, bech32: 'bcrt' };
  return TEST_NETWORK;
}
