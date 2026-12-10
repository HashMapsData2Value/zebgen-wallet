import algosdk from 'algosdk';
import {
  BITCOIN_DEFAULT_SIGNET_CHALLENGE,
  BITCOIN_GENESIS_HASHES,
} from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import {
  acceptBitcoinSwapInvite,
  confirmBitcoinSwapAcceptance,
  createBitcoinSwapInvite,
  type BitcoinInviteTerms,
} from '../../../lib/wallet/swapHandshakeVault';
import { unlockBitcoinSwapShare } from '../../../lib/wallet/bitcoinSwapShareVault';
import { signRawTransactions } from '../../../lib/algorand/wallet/algoWallet';
import { deploySwap, prepareSwapDeployment } from '../../../lib/swap/deploySwap';
import { deploymentJournalKey } from '../../../lib/swap/deployment';
import { fundBitcoinSwap, prepareBitcoinSwapFunding } from '../../../lib/bitcoin/wallet/fundSwap';
import { bitcoinSwapDeposit } from '../../../lib/bitcoin/swapLifecycle';
import { bitcoinSwapSponsor } from '../../../lib/bitcoin/funding';
import { sealRecord } from '../../../lib/wallet/seedVault';
import { bytesToBase64 } from '../../../lib/provider/base64';
import { browser } from 'wxt/browser';
import { vi } from 'vitest';
import { AlgorandNode } from './algorandNode';
import { BitcoinNode } from './bitcoinNode';
import { leakSwapContract } from './leakSwapContract';
import { restoreZebgen, snapshotZebgen, wipeZebgen } from './setup';
import { SECRET, SITE, connectZebgen, installZebgen } from './zebgen';

export const ASA_ID = 10458941n;
export const SATOSHIS = 100_000n;
type Role = 'ali' | 'xin';
type Snapshot = Awaited<ReturnType<typeof snapshotZebgen>>;

interface BitcoinSwapOptions {
  asa?: boolean;
  // `accepted`: agreed only and `deployed`: Ali created the escrow app, both with Ali active.
  // `funded`: Ali funded the escrow, Xin active.
  stage?: 'accepted' | 'deployed' | 'funded';
}

const built = new Map<boolean, ReturnType<typeof buildBitcoinSwap>>();

// Two Zebgen installs holding one real Bitcoin agreement, beside fake Algorand and Bitcoin
// chains. Each agreement is built once; every test replays the saved installs and chains.
export async function bitcoinSwap({ asa = false, stage = 'funded' }: BitcoinSwapOptions = {}) {
  if (!built.has(asa)) built.set(asa, buildBitcoinSwap(asa));
  const swap = await built.get(asa)!;
  const chains = swap[stage];
  const personas = new Map<Role, Snapshot>(Object.entries(chains.personas) as [Role, Snapshot][]);
  let active: Role = stage === 'funded' ? 'xin' : 'ali';
  await restoreZebgen(personas.get(active)!);
  connectZebgen(swap.moneroNetwork);
  vi.clearAllMocks();
  const algod = chains.algod.clone().serve();
  const btc = chains.btc.clone().serve();
  return {
    ...swap.agreed,
    algod,
    btc,
    get active() {
      return active;
    },
    // Switches the browser to the other party's Zebgen, keeping what this one saved.
    async become(role: Role) {
      if (role === active) return;
      personas.set(active, await snapshotZebgen());
      await restoreZebgen(personas.get(role)!);
      connectZebgen(swap.moneroNetwork);
      active = role;
    },
  };
}

// Zebgen refuses to deploy ASA/BTC itself; the swap page does, with Zebgen preparing the
// transaction and Ali's wallet signing it. Plays that path and journals it as the page would.
export async function pageDeploys(
  prepared: Awaited<ReturnType<typeof prepareSwapDeployment>>,
  algod: AlgorandNode,
) {
  const [signed] = await signRawTransactions(SECRET, 0, [prepared.unsigned]);
  await browser.storage.local.set({
    [deploymentJournalKey(prepared.terms)]: await sealRecord(
      {
        version: 1,
        agreementDigest: prepared.params.agreementDigest,
        algoGenesisHash: prepared.terms.genesisHash,
        algoAddress: prepared.terms.ali,
        origin: SITE,
        unsigned: bytesToBase64(prepared.unsigned),
        signed: bytesToBase64(signed),
      },
      SECRET,
    ),
  });
  const { endpoint } = algod;
  await new algosdk.Algodv2(endpoint.token, endpoint.server, endpoint.port)
    .sendRawTransaction(signed)
    .do();
  return algosdk.decodeSignedTransaction(signed).txn;
}

async function buildBitcoinSwap(asa: boolean) {
  await wipeZebgen();
  const algod = new AlgorandNode(asa ? 'testnet' : 'localnet');
  algod.contract = leakSwapContract;
  algod.round = 100;
  if (asa) algod.assets.set(ASA_ID, { decimals: 6 });
  const btc = new BitcoinNode(asa ? 'signet' : 'regtest');
  const terms = {
    deadlineUnit: 'round' as const,
    bitcoin: {
      network: btc.network,
      genesisHash: BITCOIN_GENESIS_HASHES[btc.network],
      signetChallenge: asa ? BITCOIN_DEFAULT_SIGNET_CHALLENGE : '',
    },
    escrow: asa
      ? {
          contract: 'asa-secp256k1' as const,
          asset: { id: ASA_ID.toString(), amount: '1000000', decimals: 6 },
          feePolicy: 'asa-0.5%-if-eligible' as const,
          reservePolicy: 'return-to-ali' as const,
        }
      : {
          contract: 'algo-secp256k1' as const,
          amount: '1000000',
          feePolicy: 'algo-0.5%-if-eligible' as const,
          reservePolicy: 'settlement-recipient' as const,
        },
    satoshis: SATOSHIS.toString(),
    t0: 1000,
    t1: 2000,
    policy: { confirmations: 6, fundingSafetyRounds: 100, claimSafetyRounds: 100 },
  };

  const ali = await installZebgen(algod, {}, btc);
  algod.accounts.set(ali.algoAddress, {
    amount: 20_000_000n,
    assets: asa ? [{ id: ASA_ID, amount: 1_000_000n }] : [],
  });
  const invite = await createBitcoinSwapInvite(terms as BitcoinInviteTerms, SECRET, SITE);
  const aliInvited = await snapshotZebgen();
  await wipeZebgen();

  const xin = await installZebgen(algod, {}, btc);
  algod.accounts.set(xin.algoAddress, {
    amount: 210_000n,
    assets: asa ? [{ id: ASA_ID, amount: 0n }] : [],
  });
  btc.fund(xin.bitcoinAddress, 2_000_000n);
  const accepted = await acceptBitcoinSwapInvite(invite.capsule, SECRET, SITE);
  const offer = accepted.offer.payload;
  const xinShare = await unlockBitcoinSwapShare(
    offer,
    'xin',
    SITE,
    accepted.acceptance.payload.xinPublicKey,
    SECRET,
  );
  const xinAccepted = await snapshotZebgen();

  await restoreZebgen(aliInvited);
  connectZebgen(ali.monero.network);
  const agreement = await confirmBitcoinSwapAcceptance(accepted.capsule, SECRET, SITE);
  const aliShare = await unlockBitcoinSwapShare(offer, 'ali', SITE, offer.aliPublicKey, SECRET);
  const accepted_ = {
    algod: algod.clone(),
    btc: btc.clone(),
    personas: { ali: await snapshotZebgen(), xin: xinAccepted },
  };

  // Ali deploys and funds the escrow.
  algod.round = 150;
  const digest = invite.offerDigest;
  const deployment = { agreementDigest: digest, maxFeeMicroAlgos: '8000' };
  const prepared = await prepareSwapDeployment(deployment, SECRET, SITE);
  if (asa) await pageDeploys(prepared, algod);
  else await deploySwap(prepared, SECRET, SITE);
  const deployed = {
    algod: algod.clone(),
    btc: btc.clone(),
    personas: { ali: await snapshotZebgen(), xin: xinAccepted },
  };
  for (let phase = 0; phase < (asa ? 2 : 1); phase++)
    await fundBitcoinSwap(
      await prepareBitcoinSwapFunding(
        { agreementDigest: digest, maxFeeMicroAlgos: asa ? '3000' : '2000' },
        SECRET,
        SITE,
      ),
      SECRET,
      SITE,
    );
  const appId = algod.nextAppId - 1n;
  algod.round = 200;
  const funded = {
    algod: algod.clone(),
    btc: btc.clone(),
    personas: { ali: await snapshotZebgen(), xin: xinAccepted },
  };
  return {
    moneroNetwork: ali.monero.network,
    accepted: accepted_,
    deployed,
    funded,
    agreed: {
      agreement,
      offer,
      digest,
      appId,
      escrow: algosdk.getApplicationAddress(appId).toString(),
      sponsor: bitcoinSwapSponsor(appId, agreement).address().toString(),
      deposit: bitcoinSwapDeposit(agreement),
      shares: { ali: aliShare, xin: xinShare },
      ali: { algoAddress: ali.algoAddress, bitcoinAddress: ali.bitcoinAddress },
      xin: { algoAddress: xin.algoAddress, bitcoinAddress: xin.bitcoinAddress },
      // A lifecycle request as the swap page sends it, before a party picks the action.
      params: {
        agreementDigest: digest,
        appId: appId.toString(),
        action: 'deposit' as const,
        maxFeeSatoshis: '1000',
        feeRate: '2',
        maxFeeMicroAlgos: '10000',
      },
    },
  };
}
