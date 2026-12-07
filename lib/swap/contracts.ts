import algoEd25519 from '../contracts/LeakSwap.json' with { type: 'json' };
import asaEd25519 from '../contracts/AsaLeakSwap.json' with { type: 'json' };
import algoSecp256k1 from '../contracts/LeakSwapSecp256k1.json' with { type: 'json' };
import asaSecp256k1 from '../contracts/AsaLeakSwapSecp256k1.json' with { type: 'json' };

// Every escrow Zebgen deploys and the swap page verifies, compiled by scripts/package-contracts.mjs
// from the pinned protocol commit. Monero swaps use the ed25519 contracts, Bitcoin swaps secp256k1.
export const SWAP_CONTRACTS = {
  'algo-ed25519': algoEd25519,
  'asa-ed25519': asaEd25519,
  'algo-secp256k1': algoSecp256k1,
  'asa-secp256k1': asaSecp256k1,
} as const;

export type SwapContractKind = keyof typeof SWAP_CONTRACTS;
export type SwapContract = (typeof SWAP_CONTRACTS)[SwapContractKind];

export function swapContract(kind: SwapContractKind): SwapContract {
  if (!Object.hasOwn(SWAP_CONTRACTS, kind)) throw new Error('Unsupported LeakSwap contract.');
  return SWAP_CONTRACTS[kind];
}
