import assert from 'node:assert/strict';
import { test } from 'node:test';
import algosdk from 'algosdk';
import { p2wpkh, Transaction as BitcoinTransaction } from '@scure/btc-signer';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bitcoinNetwork } from '../lib/bitcoin/network.ts';
import {
  bitcoinSwapDeposit,
  prepareBitcoinSwapDeposit,
  inspectBitcoinSwapDeposit,
} from '../lib/bitcoin/swapLifecycle.ts';
import {
  buildBitcoinSwapFunding,
  assertBitcoinSwapFunding,
  bitcoinSwapSponsor,
  assertBitcoinFundingJournal,
} from '../lib/bitcoin/funding.ts';
import nativeArtifact from '../lib/bitcoin/contracts/NativeLeakSwap.json' with { type: 'json' };
import asaArtifact from '../lib/bitcoin/contracts/AsaLeakSwap.json' with { type: 'json' };
import {
  buildBitcoinSwapDeployment,
  bitcoinDeploymentCreatorReserve,
  assertBitcoinDeploymentTransaction,
  assertBitcoinDeploymentPrograms,
  assertBitcoinSwapApplication,
  assertBitcoinDeploymentJournal,
  rejectGenericBitcoinDeployment,
} from '../lib/bitcoin/deployment.ts';
import { fromSeed, KeyContext, XHDWalletAPI, Encoding } from '@algorandfoundation/xhd-wallet-api';
import {
  signCanonicalSwapHandshake,
  signCanonicalBitcoinSwapHandshake,
} from '../lib/wallet/swapHandshakeSigning.ts';
import {
  canonicalBitcoinOffer,
  bitcoinHandshakeAlgoAddress,
  bitcoinProofContext,
  createBitcoinKeyProof,
  verifyBitcoinHandshake,
  bitcoinOfferDigest,
  bitcoinFundingScript,
  verifyBitcoinSwapAgreement,
  BITCOIN_GENESIS_HASHES,
  BITCOIN_DEFAULT_SIGNET_CHALLENGE,
} from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import {
  getSecp256k1PublicKey,
  combineSecp256k1PublicKeys,
  leakySignSecp256k1,
} from 'leakswap-utils/dist/secp256k1.js';
import {
  buildHandshakeUrl,
  parseHandshakeLink,
  encodeHandshake,
  decodeHandshake,
  handshakeSigningBytes,
  offerDigest,
  verifyHandshake,
} from 'leakswap-utils/dist/swapHandshake.js';

const offer = {
  offerId: 'ab'.repeat(16),
  createdAt: 100,
  algoGenesisHash: 'A'.repeat(43) + '=',
  deadlineUnit: 'round',
  createdRound: 100,
  moneroNetwork: 'regtest',
  algoAmount: '10000000',
  xmrAmount: '1000000000000',
  t0: 200,
  t1: 300,
  aliAlgoAddress: 'A'.repeat(58),
  aliPublicSpendKey: 'cd'.repeat(32),
  aliPrivateViewKey: 'ef'.repeat(32),
};
const unsigned = { kind: 'invite', payload: offer, signature: '00'.repeat(64) };

test('wallet XHD BTC identity signatures verify complete ALGO and ASA agreements without Monero signing domains', async () => {
  const aliRoot = fromSeed(Buffer.alloc(64, 23));
  const xinRoot = fromSeed(Buffer.alloc(64, 24));
  const aliShare = new Uint8Array(32);
  const xinShare = new Uint8Array(32);
  aliShare[31] = 3;
  xinShare[31] = 4;
  const wallet = new XHDWalletAPI();
  const hex = (bytes) => Buffer.from(bytes).toString('hex');
  try {
    const aliAddress = bitcoinHandshakeAlgoAddress(
      await wallet.keyGen(aliRoot, KeyContext.Address, 0, 0),
    );
    const xinAddress = bitcoinHandshakeAlgoAddress(
      await wallet.keyGen(xinRoot, KeyContext.Address, 0, 0),
    );
    const sign = async (kind, payload, share, root) => {
      const possessionProof = createBitcoinKeyProof(bitcoinProofContext(kind, payload), share);
      const message = { kind, payload, possessionProof };
      const signed = {
        ...message,
        signature: hex(await signCanonicalBitcoinSwapHandshake(root, message)),
      };
      verifyBitcoinHandshake(signed);
      return signed;
    };
    for (const asa of [false, true]) {
      const payload = canonicalBitcoinOffer({
        chain: 'bitcoin',
        curve: 'secp256k1',
        offerId: 'ab'.repeat(16),
        createdAt: 100,
        createdRound: 100,
        deadlineUnit: 'round',
        algoGenesisHash: 'SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=',
        bitcoin: {
          network: 'signet',
          genesisHash: BITCOIN_GENESIS_HASHES.signet,
          signetChallenge: BITCOIN_DEFAULT_SIGNET_CHALLENGE,
        },
        escrow: asa
          ? {
              contract: 'asa-secp256k1',
              asset: { id: '10458941', amount: '1000000', decimals: 6 },
              feePolicy: 'asa-0.5%-if-eligible',
              reservePolicy: 'return-to-ali',
            }
          : {
              contract: 'algo-secp256k1',
              amount: '1000000',
              feePolicy: 'algo-0.5%-if-eligible',
              reservePolicy: 'settlement-recipient',
            },
        satoshis: '100000',
        t0: 1000,
        t1: 2000,
        policy: { confirmations: 6, fundingSafetyRounds: 500, claimSafetyRounds: 500 },
        aliAlgoAddress: aliAddress,
        aliPublicKey: hex(getSecp256k1PublicKey(aliShare)),
      });
      const invite = await sign('bitcoin-invite', payload, aliShare, aliRoot);
      const accepted = await sign(
        'bitcoin-accept',
        {
          chain: 'bitcoin',
          curve: 'secp256k1',
          offerDigest: bitcoinOfferDigest(payload),
          xinAlgoAddress: xinAddress,
          xinPublicKey: hex(getSecp256k1PublicKey(xinShare)),
          fundingScript: bitcoinFundingScript(
            hex(
              combineSecp256k1PublicKeys(
                getSecp256k1PublicKey(aliShare),
                getSecp256k1PublicKey(xinShare),
              ),
            ),
          ),
        },
        xinShare,
        xinRoot,
      );
      verifyBitcoinSwapAgreement({ offer: invite, acceptance: accepted });
      const agreement = { offer: invite, acceptance: accepted };
      const deposit = bitcoinSwapDeposit(agreement);
      const ordinaryKey = secp256k1.getPublicKey(Uint8Array.from([...new Uint8Array(31), 9]), true);
      const ordinary = p2wpkh(ordinaryKey, bitcoinNetwork(deposit.network));
      const previous = new BitcoinTransaction();
      previous.addInput({ txid: '12'.repeat(32), index: 0 });
      previous.addOutput({ script: ordinary.script, amount: 2000000n });
      const snapshot = {
        network: deposit.network,
        address: ordinary.address,
        height: 200,
        blockHash: '34'.repeat(32),
        outputs: [
          {
            txid: previous.id,
            index: 0,
            amount: 2000000n,
            blockHeight: 100,
            previousTransaction: previous.unsignedTx,
          },
        ],
      };
      const depositReview = prepareBitcoinSwapDeposit(agreement, snapshot, ordinaryKey, 2n, 1000n);
      assert.equal(depositReview.recipient, deposit.address);
      assert.equal(depositReview.amount, BigInt(payload.satoshis));
      assert.throws(
        () =>
          prepareBitcoinSwapDeposit(
            agreement,
            { ...snapshot, network: { ...snapshot.network, network: 'mainnet' } },
            ordinaryKey,
            2n,
            1000n,
          ),
        /different network/,
      );
      assert.throws(() =>
        bitcoinSwapDeposit({
          ...agreement,
          acceptance: { ...accepted, payload: { ...accepted.payload, fundingScript: '00' } },
        }),
      );
      const deposited = new BitcoinTransaction();
      deposited.addInput({ txid: previous.id, index: 0 });
      deposited.addOutput({ script: deposit.script, amount: BigInt(payload.satoshis) });
      const depositOutput = {
        txid: deposited.id,
        index: 0,
        amount: BigInt(payload.satoshis),
        blockHeight: 200,
        previousTransaction: deposited.unsignedTx,
      };
      const evidence = { ...snapshot, address: deposit.address, outputs: [depositOutput] };
      assert.equal(inspectBitcoinSwapDeposit(agreement, evidence).status, 'pending');
      assert.equal(
        inspectBitcoinSwapDeposit(agreement, {
          ...evidence,
          height: 200 + payload.policy.confirmations - 1,
        }).status,
        'confirmed',
      );
      assert.equal(
        inspectBitcoinSwapDeposit(agreement, { ...evidence, outputs: [] }).status,
        'missing',
      );
      assert.equal(
        inspectBitcoinSwapDeposit(agreement, {
          ...evidence,
          outputs: [{ ...depositOutput, blockHeight: undefined }],
        }).confirmations,
        0,
      );
      assert.throws(
        () =>
          inspectBitcoinSwapDeposit(agreement, {
            ...evidence,
            outputs: [{ ...depositOutput, amount: depositOutput.amount + 1n }],
          }),
        /amount|owner/,
      );
      assert.throws(
        () =>
          inspectBitcoinSwapDeposit(agreement, {
            ...evidence,
            outputs: [depositOutput, depositOutput],
          }),
        /Duplicate/,
      );
      const params = {
        minFee: 1000n,
        fee: 0n,
        firstValid: 100n,
        lastValid: 1100n,
        genesisHash: Buffer.from(payload.algoGenesisHash, 'base64'),
        genesisID: 'testnet-v1.0',
      };
      const transaction = buildBitcoinSwapDeployment(agreement, params, 100, 8000n);
      const contract = asa ? asaArtifact : nativeArtifact;
      assert.equal(
        bitcoinDeploymentCreatorReserve(agreement.offer.payload.escrow.contract),
        asa ? 571000n : 385500n,
      );
      if (asa) {
        for (const phase of ['initialize', 'fund']) {
          const group = buildBitcoinSwapFunding(agreement, 123n, params, 100, 3000n, phase);
          assertBitcoinSwapFunding(group, agreement, 123n, 3000n, phase);
          assert.equal(group.length, 2);
          assert.equal(
            group.reduce((sum, txn) => sum + txn.fee, 0n),
            phase === 'initialize' ? 3000n : 2000n,
          );
          if (phase === 'initialize') {
            assert.equal(group[0].payment.amount, 200000n);
            assert.equal(group[1].applicationCall.appIndex, 123n);
            assert.deepEqual(group[1].applicationCall.foreignAssets, [10458941n]);
            assert.deepEqual(
              group[1].applicationCall.appArgs[0],
              algosdk.ABIMethod.fromSignature('initializeEscrow(pay)void').getSelector(),
            );
          } else {
            assert.equal(group[0].assetTransfer.assetIndex, 10458941n);
            assert.equal(group[0].assetTransfer.amount, 1000000n);
            assert.equal(group[1].payment.amount, 210000n);
          }
          const journal = {
            version: 1,
            agreementDigest: bitcoinOfferDigest(payload),
            algoGenesisHash: payload.algoGenesisHash,
            algoAddress: aliAddress,
            origin: 'http://127.0.0.1:5289',
            appId: '123',
            deploymentTxId: transaction.txID(),
            unsigned: group.map((txn) => Buffer.from(txn.toByte()).toString('base64')),
          };
          assert.equal(
            assertBitcoinFundingJournal(
              journal,
              agreement,
              journal.origin,
              123n,
              transaction.txID(),
              3000n,
              phase,
            ).length,
            2,
          );
          assert.throws(() =>
            assertBitcoinFundingJournal(
              journal,
              agreement,
              journal.origin,
              123n,
              transaction.txID(),
              3000n,
              phase === 'initialize' ? 'fund' : 'initialize',
            ),
          );
          for (const mutate of [
            (copy) => {
              if (phase === 'initialize') copy[0].payment.amount++;
              else copy[0].assetTransfer.amount++;
            },
            (copy) => {
              if (phase === 'initialize') copy[1].applicationCall.foreignAssets[0]++;
              else copy[0].assetTransfer.assetIndex++;
            },
            (copy) => {
              copy[0].rekeyTo = algosdk.decodeAddress(xinAddress);
            },
            (copy) => {
              copy[1].lastValid++;
            },
          ]) {
            const copy = group.map((txn) => algosdk.decodeUnsignedTransaction(txn.toByte()));
            mutate(copy);
            assert.throws(() => assertBitcoinSwapFunding(copy, agreement, 123n, 3000n, phase));
          }
        }
        assertBitcoinDeploymentTransaction(transaction, agreement, 8000n);
        const call = transaction.applicationCall;
        assert.deepEqual(
          call.approvalProgram,
          Uint8Array.from(Buffer.from(asaArtifact.approvalProgram, 'base64')),
        );
        assert.equal(call.extraPages, 1);
        assert.deepEqual(call.foreignAssets, [10458941n]);
        assert.equal(algosdk.ABIType.from('uint64').decode(call.appArgs.at(-1)), 1000000n);
        assertBitcoinDeploymentPrograms(call.approvalProgram, call.clearProgram, 'asa-secp256k1');
        assert.throws(
          () => assertBitcoinDeploymentPrograms(call.approvalProgram, call.clearProgram),
          /agreed bundled/,
        );
        for (const mutate of [
          (altered) => {
            altered.applicationCall.foreignAssets[0]++;
          },
          (altered) => {
            altered.applicationCall.appArgs.at(-1)[7]++;
          },
          (altered) => {
            altered.applicationCall.extraPages = 0;
          },
          (altered) => {
            altered.applicationCall.approvalProgram = Buffer.from(
              nativeArtifact.approvalProgram,
              'base64',
            );
          },
        ]) {
          const altered = algosdk.decodeUnsignedTransaction(transaction.toByte());
          mutate(altered);
          assert.throws(() => assertBitcoinDeploymentTransaction(altered, agreement, 8000n));
        }
      } else {
        for (const fixture of nativeArtifact.sponsor.fixtures) {
          const parties = {
            offer: {
              payload: {
                escrow: { contract: 'algo-secp256k1' },
                aliAlgoAddress: algosdk.encodeAddress(Buffer.from(fixture.ali, 'hex')),
              },
            },
            acceptance: {
              payload: { xinAlgoAddress: algosdk.encodeAddress(Buffer.from(fixture.xin, 'hex')) },
            },
          };
          assert.equal(
            Buffer.from(
              bitcoinSwapSponsor(BigInt(fixture.appId), parties).address().publicKey,
            ).toString('hex'),
            fixture.address,
          );
        }
        const funding = buildBitcoinSwapFunding(agreement, 123n, params, 100, 2000n);
        assertBitcoinSwapFunding(funding, agreement, 123n, 2000n);
        assert.equal(
          funding[0].payment.receiver.toString(),
          algosdk.getApplicationAddress(123n).toString(),
        );
        assert.equal(funding[0].payment.amount, 1000000n);
        assert.equal(funding[1].payment.amount, 210000n);
        assert.equal(funding[0].lastValid, 120n);
        assert.throws(
          () => buildBitcoinSwapFunding(agreement, 123n, params, 500, 2000n),
          /safety window/,
        );
        assert.throws(
          () => buildBitcoinSwapFunding(agreement, 123n, params, 100, 1999n),
          /fee limit/,
        );
        for (const mutate of [
          (group) => {
            group[0].payment.amount++;
          },
          (group) => {
            group[1].payment.receiver = algosdk.decodeAddress(aliAddress);
          },
          (group) => {
            group[1].fee++;
          },
          (group) => {
            group[0].rekeyTo = algosdk.decodeAddress(xinAddress);
          },
          (group) => {
            group[1].lastValid++;
          },
        ]) {
          const altered = funding.map((payment) =>
            algosdk.decodeUnsignedTransaction(payment.toByte()),
          );
          mutate(altered);
          assert.throws(() => assertBitcoinSwapFunding(altered, agreement, 123n, 2000n), /funding/);
        }
      }
      assert.equal(transaction.sender.toString(), aliAddress);
      assert.equal(transaction.fee, 8000n);
      assert.equal(transaction.lastValid, 120n);
      assertBitcoinDeploymentTransaction(transaction, agreement, 8000n);
      assertBitcoinDeploymentPrograms(
        transaction.applicationCall.approvalProgram,
        transaction.applicationCall.clearProgram,
        payload.escrow.contract,
      );
      assert.equal(
        new algosdk.ABIUintType(64).decode(transaction.applicationCall.appArgs[4]),
        1000n,
      );
      assert.equal(
        new algosdk.ABIUintType(64).decode(transaction.applicationCall.appArgs[5]),
        2000n,
      );
      const state = [
        ...[
          ['aliAlgoAddr', algosdk.decodeAddress(aliAddress).publicKey],
          ['xinAlgoAddr', algosdk.decodeAddress(xinAddress).publicKey],
          ['aliXternalPK', Buffer.from(payload.aliPublicKey, 'hex')],
          ['xinXternalPK', Buffer.from(accepted.payload.xinPublicKey, 'hex')],
        ].map(([key, bytes]) => ({
          key: new TextEncoder().encode(key),
          value: { type: 1, bytes, uint: 0n },
        })),
        ...[
          ['t0', 1000n],
          ['t1', 2000n],
          ['aliReady', 0n],
          ...(asa
            ? [
                ['swapAsset', 10458941n],
                ['quantity', 1000000n],
                ['initialized', 0n],
              ]
            : []),
        ].map(([key, uint]) => ({
          key: new TextEncoder().encode(key),
          value: { type: 2, bytes: new Uint8Array(), uint },
        })),
      ];
      const app = {
        id: 123n,
        params: {
          creator: algosdk.decodeAddress(aliAddress),
          approvalProgram: transaction.applicationCall.approvalProgram,
          clearStateProgram: transaction.applicationCall.clearProgram,
          globalStateSchema: new algosdk.modelsv2.ApplicationStateSchema({
            numUint: contract.globalInts,
            numByteSlice: contract.globalBytes,
          }),
          localStateSchema: new algosdk.modelsv2.ApplicationStateSchema({
            numUint: 0,
            numByteSlice: 0,
          }),
          extraProgramPages: contract.extraPages,
          globalState: state,
        },
      };
      assert.equal(assertBitcoinSwapApplication(app, 123n, agreement), false);
      if (asa) {
        for (const mutate of [
          (copy) => {
            copy.params.globalState[7].value.uint++;
          },
          (copy) => {
            copy.params.globalState[8].value.uint++;
          },
          (copy) => {
            copy.params.globalState[9].value.uint = 2n;
          },
          (copy) => {
            copy.params.globalState[6].value.uint = 1n;
          },
          (copy) => {
            copy.params.extraProgramPages = 0;
          },
        ]) {
          const copy = structuredClone(app);
          copy.params.creator = app.params.creator;
          mutate(copy);
          assert.throws(() => assertBitcoinSwapApplication(copy, 123n, agreement));
        }
        app.params.globalState[9].value.uint = 1n;
        assert.equal(assertBitcoinSwapApplication(app, 123n, agreement), false);
        app.params.globalState[6].value.uint = 1n;
        assert.equal(assertBitcoinSwapApplication(app, 123n, agreement), true);
        app.params.globalState[6].value.uint = 0n;
      }
      for (const mutate of [
        (copy) => {
          copy.id++;
        },
        (copy) => {
          copy.params.creator = xinAddress;
        },
        (copy) => {
          copy.params.approvalProgram[20] ^= 1;
        },
        (copy) => {
          copy.params.globalStateSchema.numUint++;
        },
        (copy) => {
          copy.params.globalState[0].value.bytes[0] ^= 1;
        },
        (copy) => {
          copy.params.globalState[4].value.uint++;
        },
        (copy) => {
          copy.params.globalState[6].value.uint = 2n;
        },
        (copy) => {
          copy.params.globalState.pop();
        },
        (copy) => {
          copy.params.globalState.push(copy.params.globalState[0]);
        },
      ]) {
        const copy = structuredClone(app);
        copy.params.creator = app.params.creator;
        mutate(copy);
        assert.throws(() => assertBitcoinSwapApplication(copy, 123n, agreement));
      }
      for (const [parameters, round, maxFee] of [
        [params, 500, 8000n],
        [params, 99, 8000n],
        [params, 100, 7999n],
        [{ ...params, genesisHash: new Uint8Array(32) }, 100, 8000n],
        [{ ...params, minFee: 2000n }, 100, 8000n],
      ])
        assert.throws(() => buildBitcoinSwapDeployment(agreement, parameters, round, maxFee));
      for (const mutate of [
        (copy) => {
          copy.rekeyTo = algosdk.generateAccount().addr;
        },
        (copy) => {
          copy.fee = 16000n;
        },
        (copy) => {
          copy.lastValid += 1n;
        },
        (copy) => {
          copy.applicationCall.appArgs[1][2] ^= 1;
        },
        (copy) => {
          copy.applicationCall.approvalProgram[20] ^= 1;
        },
      ]) {
        const copy = algosdk.decodeUnsignedTransaction(transaction.toByte());
        mutate(copy);
        assert.throws(() => assertBitcoinDeploymentTransaction(copy, agreement, 8000n));
      }
      const journal = {
        version: 1,
        agreementDigest: bitcoinOfferDigest(payload),
        algoGenesisHash: payload.algoGenesisHash,
        algoAddress: aliAddress,
        origin: 'http://127.0.0.1:5289',
        unsigned: Buffer.from(transaction.toByte()).toString('base64'),
      };
      assert.equal(
        assertBitcoinDeploymentJournal(journal, agreement, journal.origin, 8000n).txID(),
        transaction.txID(),
      );
      assert.throws(
        () =>
          assertBitcoinDeploymentJournal(
            { ...journal, origin: 'http://127.0.0.1:5290' },
            agreement,
            journal.origin,
            8000n,
          ),
        /origin/,
      );
      assert.throws(
        () =>
          assertBitcoinDeploymentJournal(
            {
              ...journal,
              signed: Buffer.from(transaction.signTxn(algosdk.generateAccount().sk)).toString(
                'base64',
              ),
            },
            agreement,
            journal.origin,
            8000n,
          ),
        /Signed Bitcoin deployment/,
      );
      assert.throws(
        () => rejectGenericBitcoinDeployment({ txns: [journal.unsigned] }),
        /wallet-owned agreement review/,
      );
      const message = { kind: invite.kind, payload, possessionProof: invite.possessionProof };
      await assert.rejects(signCanonicalBitcoinSwapHandshake(xinRoot, message), /active wallet/);
      await assert.rejects(signCanonicalSwapHandshake(aliRoot, message), /structured/);
      await assert.rejects(
        signCanonicalBitcoinSwapHandshake(aliRoot, { ...message, extra: true }),
        /structured/,
      );
      await assert.rejects(
        signCanonicalBitcoinSwapHandshake(aliRoot, {
          ...message,
          possessionProof: '00'.repeat(64),
        }),
        /possession proof/,
      );
      const leakyProof = hex(leakySignSecp256k1(new Uint8Array(32), aliShare));
      await assert.rejects(
        signCanonicalBitcoinSwapHandshake(aliRoot, { ...message, possessionProof: leakyProof }),
        /leaky/,
      );
    }
    await assert.rejects(
      signCanonicalBitcoinSwapHandshake(aliRoot, {
        kind: 'bitcoin-invite',
        payload: new Uint8Array([84, 88]),
        possessionProof: '00'.repeat(64),
      }),
    );
  } finally {
    aliRoot.fill(0);
    xinRoot.fill(0);
    aliShare.fill(0);
    xinShare.fill(0);
  }
});

async function hostileHandshakeValue(bytes, kind = 'invite') {
  const body = `v1.${kind}.${Buffer.from(bytes).toString('base64url')}`;
  const checksum = Buffer.from(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body)),
  ).toString('hex');
  return `${body}.${checksum}`;
}

test('checksummed hostile links reject oversized, invalid UTF-8, invalid JSON and noncanonical payloads', async (context) => {
  const cases = [
    ['oversized payload', Buffer.from(JSON.stringify({ ...unsigned, padding: 'x'.repeat(12000) }))],
    [
      'invalid UTF-8 inside JSON',
      Buffer.concat([Buffer.from('{"payload":"'), Buffer.from([0xc3, 0x28]), Buffer.from('"}')]),
    ],
    ['invalid JSON', Buffer.from('{"kind":"invite",}')],
    ['null envelope', Buffer.from('null')],
    ['array envelope', Buffer.from('[]')],
    ['noncanonical JSON whitespace', Buffer.from(JSON.stringify(unsigned, null, 2))],
  ];
  for (const [label, bytes] of cases) {
    await context.test(label, async () => {
      const value = await hostileHandshakeValue(bytes);
      if (label === 'oversized payload') assert.ok(value.length > 12000 + 512);
      await assert.rejects(decodeHandshake(value), /Incomplete or damaged/);
      await assert.rejects(
        parseHandshakeLink(`https://app.leakswap.com/swap#invite=${value}`),
        /Incomplete or damaged/,
      );
    });
  }
  const invalidBase64Body = 'v1.invite.A';
  const checksum = Buffer.from(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(invalidBase64Body)),
  ).toString('hex');
  await assert.rejects(
    parseHandshakeLink(`https://app.leakswap.com/swap#invite=${invalidBase64Body}.${checksum}`),
    /Incomplete or damaged/,
  );
});

test('checksummed invite and acceptance links reject malformed public spend keys', async (context) => {
  const acceptance = {
    kind: 'accept',
    payload: {
      offerDigest: await offerDigest(offer),
      xinAlgoAddress: 'B'.repeat(58),
      xinPublicSpendKey: '01'.repeat(32),
      xinPrivateViewKey: '02'.repeat(32),
    },
    signature: unsigned.signature,
  };
  for (const message of [unsigned, acceptance]) {
    const field = message.kind === 'invite' ? 'aliPublicSpendKey' : 'xinPublicSpendKey';
    for (const [label, key] of [
      ['short', 'ab'.repeat(31)],
      ['long', 'ab'.repeat(33)],
      ['nonhex', 'gg'.repeat(32)],
      ['uppercase', 'AB'.repeat(32)],
      ['nonstring', Array(32).fill(1)],
    ]) {
      await context.test(`${message.kind}: ${label}`, async () => {
        const hostile = { ...message, payload: { ...message.payload, [field]: key } };
        const value = await hostileHandshakeValue(
          Buffer.from(JSON.stringify(hostile)),
          message.kind,
        );
        await assert.rejects(
          parseHandshakeLink(`https://app.leakswap.com/swap#${message.kind}=${value}`),
          /Incomplete or damaged/,
        );
      });
    }
  }
});

test('checksummed links reject unknown envelope and payload fields instead of silently dropping them', async (context) => {
  const acceptance = {
    kind: 'accept',
    payload: {
      offerDigest: await offerDigest(offer),
      xinAlgoAddress: 'B'.repeat(58),
      xinPublicSpendKey: '01'.repeat(32),
      xinPrivateViewKey: '02'.repeat(32),
    },
    signature: unsigned.signature,
  };
  for (const message of [unsigned, acceptance]) {
    for (const [label, hostile] of [
      ['envelope', { ...message, extra: true }],
      ['payload', { ...message, payload: { ...message.payload, extra: true } }],
      [
        'prototype-named payload field',
        { ...message, payload: { ...message.payload, ['__proto__']: { extra: true } } },
      ],
    ]) {
      await context.test(`${message.kind}: ${label}`, async () => {
        const value = await hostileHandshakeValue(
          Buffer.from(JSON.stringify(hostile)),
          message.kind,
        );
        await assert.rejects(
          parseHandshakeLink(`https://app.leakswap.com/swap#${message.kind}=${value}`),
          /Incomplete or damaged/,
        );
      });
    }
  }
});

test('well-formed links cannot authenticate with a wrong signer or a checksummed deadline alteration', async () => {
  const root = fromSeed(Buffer.alloc(64, 13));
  const otherRoot = fromSeed(Buffer.alloc(64, 14));
  try {
    const wallet = new XHDWalletAPI();
    const publicKey = await wallet.keyGen(root, KeyContext.Address, 0, 0);
    const otherPublicKey = await wallet.keyGen(otherRoot, KeyContext.Address, 0, 0);
    assert.notDeepEqual(publicKey, otherPublicKey);
    const acceptance = {
      kind: 'accept',
      payload: {
        offerDigest: await offerDigest(offer),
        xinAlgoAddress: 'B'.repeat(58),
        xinPublicSpendKey: '01'.repeat(32),
        xinPrivateViewKey: '02'.repeat(32),
      },
    };
    for (const message of [{ kind: 'invite', payload: offer }, acceptance]) {
      const signature = Buffer.from(await signCanonicalSwapHandshake(root, message)).toString(
        'hex',
      );
      const signed = { ...message, signature };
      const parsed = await parseHandshakeLink(
        await buildHandshakeUrl('https://app.leakswap.com', signed),
      );
      await verifyHandshake(parsed, publicKey);
      await assert.rejects(
        verifyHandshake(parsed, otherPublicKey),
        /Swap authentication signature is invalid/,
      );
      for (const length of [0, 31, 33])
        await assert.rejects(verifyHandshake(parsed, new Uint8Array(length)));
      if (message.kind === 'invite') {
        for (const field of ['createdRound', 't0', 't1']) {
          const tampered = { ...signed, payload: { ...offer, [field]: offer[field] + 1 } };
          const tamperedLink = await buildHandshakeUrl('https://app.leakswap.com', tampered);
          const decoded = await parseHandshakeLink(tamperedLink);
          assert.equal(decoded.payload[field], offer[field] + 1);
          assert.notEqual(await offerDigest(decoded.payload), await offerDigest(offer));
          await assert.rejects(
            verifyHandshake(decoded, publicKey),
            /Swap authentication signature is invalid/,
          );
        }
      }
    }
  } finally {
    root.fill(0);
    otherRoot.fill(0);
  }
});

test('timestamp invitations fail closed even with a valid link checksum', async () => {
  const { deadlineUnit, createdRound, ...legacyOffer } = offer;
  assert.throws(
    () => handshakeSigningBytes('invite', legacyOffer),
    /Legacy timestamp swaps are not supported/,
  );
  const value = await hostileHandshakeValue(
    Buffer.from(JSON.stringify({ ...unsigned, payload: legacyOffer })),
  );
  await assert.rejects(decodeHandshake(value), /Legacy timestamp swaps are not supported/);
  await assert.rejects(
    parseHandshakeLink(`https://app.leakswap.com/swap#invite=${value}`),
    /Legacy timestamp swaps are not supported/,
  );
});

test('restore height is canonical, authenticated, bounded and optional for round-based offers', async () => {
  assert.equal(
    JSON.parse(new TextDecoder().decode(handshakeSigningBytes('invite', offer))).payload
      .moneroRestoreHeight,
    undefined,
  );
  const payload = { ...offer, moneroRestoreHeight: 15000 };
  const signed = { ...unsigned, payload };
  assert.deepEqual(await decodeHandshake(await encodeHandshake(signed)), signed);
  assert.deepEqual(
    handshakeSigningBytes('invite', Object.fromEntries(Object.entries(payload).reverse())),
    handshakeSigningBytes('invite', payload),
  );
  assert.notEqual(
    await offerDigest(payload),
    await offerDigest({ ...payload, moneroRestoreHeight: 15001 }),
  );
  for (const moneroRestoreHeight of [-1, 0.5, 0x100000000, '15000', null, undefined]) {
    assert.throws(() => handshakeSigningBytes('invite', { ...offer, moneroRestoreHeight }));
  }
  const root = fromSeed(Buffer.alloc(64, 11));
  try {
    const publicKey = await new XHDWalletAPI().keyGen(root, KeyContext.Address, 0, 0);
    const signature = Buffer.from(
      await signCanonicalSwapHandshake(root, { kind: 'invite', payload }),
    ).toString('hex');
    await verifyHandshake({ ...signed, signature }, publicKey);
    await assert.rejects(
      verifyHandshake(
        { ...signed, signature, payload: { ...payload, moneroRestoreHeight: 15001 } },
        publicKey,
      ),
      /invalid/,
    );
    await assert.rejects(verifyHandshake({ ...unsigned, signature }, publicKey), /invalid/);
  } finally {
    root.fill(0);
  }
});

test('checksummed links round-trip and all partial envelope prefixes fail closed', async () => {
  const value = await encodeHandshake(unsigned);
  assert.deepEqual(await decodeHandshake(value), unsigned);
  const url = await buildHandshakeUrl('https://app.leakswap.com', unsigned);
  assert.deepEqual(await parseHandshakeLink(url), unsigned);
  for (let length = 0; length < value.length; length++)
    await assert.rejects(decodeHandshake(value.slice(0, length)), /Incomplete or damaged/);
  await assert.rejects(
    parseHandshakeLink('https://app.leakswap.com/swap'),
    /Incomplete or damaged/,
  );
  await assert.rejects(parseHandshakeLink(url + '&invite=duplicate'), /Incomplete or damaged/);
  await assert.rejects(
    decodeHandshake(value.replace('v1.invite', 'v1.accept')),
    /Incomplete or damaged/,
  );
});

test('canonical fields bind amounts, networks and identity, and reject raw bytes or domain overrides', async () => {
  const reversed = Object.fromEntries(Object.entries(offer).reverse());
  assert.deepEqual(
    handshakeSigningBytes('invite', reversed),
    handshakeSigningBytes('invite', offer),
  );
  assert.notEqual(await offerDigest(offer), await offerDigest({ ...offer, algoAmount: '1' }));
  for (const payload of [
    'TX',
    new Uint8Array([84, 88]),
    { ...offer, domain: 'TX' },
    { ...offer, algoAmount: '1e7' },
    { ...offer, t1: 1 },
  ]) {
    assert.throws(() => handshakeSigningBytes('invite', payload));
  }
  for (const prefix of ['TX', 'MX', 'mx', 'Program', 'ProgData'])
    assert.equal(
      new TextDecoder().decode(handshakeSigningBytes('invite', offer)).startsWith(prefix),
      false,
    );
});

test('real XHD data signatures verify only over the exact application-domain bytes', async () => {
  const root = fromSeed(Buffer.alloc(64, 7));
  try {
    const wallet = new XHDWalletAPI();
    const publicKey = await wallet.keyGen(root, KeyContext.Address, 0, 0);
    const bytes = handshakeSigningBytes('invite', offer);
    const signature = await wallet.signData(root, KeyContext.Address, 0, 0, bytes, {
      encoding: Encoding.NONE,
      schema: { type: 'object', properties: { 0: { const: 123 } }, required: ['0'] },
    });
    const signed = { ...unsigned, signature: Buffer.from(signature).toString('hex') };
    assert.deepEqual(
      Buffer.from(await signCanonicalSwapHandshake(root, { kind: 'invite', payload: offer })),
      Buffer.from(signature),
    );
    await verifyHandshake(signed, publicKey);
    await assert.rejects(
      verifyHandshake({ ...signed, payload: { ...offer, xmrAmount: '1' } }, publicKey),
      /invalid/,
    );
    const acceptance = {
      kind: 'accept',
      payload: {
        offerDigest: await offerDigest(offer),
        xinAlgoAddress: 'B'.repeat(58),
        xinPublicSpendKey: '01'.repeat(32),
        xinPrivateViewKey: '02'.repeat(32),
      },
      signature: signed.signature,
    };
    await assert.rejects(verifyHandshake(acceptance, publicKey), /invalid/);
    const acceptanceBytes = handshakeSigningBytes('accept', acceptance.payload);
    const schema = {
      type: 'object',
      additionalProperties: false,
      properties: Object.fromEntries(
        Array.from(acceptanceBytes, (byte, index) => [String(index), { const: byte }]),
      ),
      required: Array.from(acceptanceBytes, (_, index) => String(index)),
    };
    const acceptanceSignature = await wallet.signData(
      root,
      KeyContext.Address,
      0,
      0,
      acceptanceBytes,
      { encoding: Encoding.NONE, schema },
    );
    await verifyHandshake(
      { ...acceptance, signature: Buffer.from(acceptanceSignature).toString('hex') },
      publicKey,
    );
    assert.deepEqual(
      Buffer.from(
        await signCanonicalSwapHandshake(root, { kind: 'accept', payload: acceptance.payload }),
      ),
      Buffer.from(acceptanceSignature),
    );
    await assert.rejects(
      signCanonicalSwapHandshake(root, { kind: 'invite', payload: new Uint8Array([84, 88]) }),
    );
    for (const prefix of ['TX', 'MX', 'Program', 'ProgData']) {
      await assert.rejects(
        wallet.signData(
          root,
          KeyContext.Address,
          0,
          0,
          new TextEncoder().encode(prefix + 'payload'),
          { encoding: Encoding.NONE, schema: {} },
        ),
      );
    }
    const prefixedBytes = new Uint8Array([...new TextEncoder().encode('TX'), ...acceptanceBytes]);
    await assert.rejects(
      crypto.subtle
        .verify(
          'Ed25519',
          await crypto.subtle.importKey('raw', publicKey, 'Ed25519', false, ['verify']),
          acceptanceSignature,
          prefixedBytes,
        )
        .then((valid) => assert.equal(valid, true)),
    );
  } finally {
    root.fill(0);
  }
});

test('real wallet signer authenticates ASA offers and acceptances with distinct application domains', async () => {
  const root = fromSeed(Buffer.alloc(64, 21));
  try {
    const wallet = new XHDWalletAPI();
    const publicKey = await wallet.keyGen(root, KeyContext.Address, 0, 0);
    const { algoAmount, ...base } = offer;
    const asaOffer = {
      ...base,
      algoGenesisHash: 'SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=',
      moneroNetwork: 'stagenet',
      contract: 'asa',
      asset: { id: '10458941', amount: '5000000', decimals: 6 },
      feePolicy: 'asa-0.5%-if-eligible',
      reservePolicy: 'return-to-ali',
    };
    const acceptance = {
      contract: 'asa',
      offerDigest: await offerDigest(asaOffer),
      xinAlgoAddress: 'B'.repeat(58),
      xinPublicSpendKey: '01'.repeat(32),
      xinPrivateViewKey: '02'.repeat(32),
    };
    for (const [kind, payload, domain] of [
      ['invite', asaOffer, 'LeakSwap/Offer/ASA'],
      ['accept', acceptance, 'LeakSwap/Acceptance/ASA'],
    ]) {
      const signature = await signCanonicalSwapHandshake(root, { kind, payload });
      const signed = { kind, payload, signature: Buffer.from(signature).toString('hex') };
      const parsed = await parseHandshakeLink(
        await buildHandshakeUrl('http://127.0.0.1:5188', signed),
      );
      await verifyHandshake(parsed, publicKey);
      const bytes = handshakeSigningBytes(kind, payload);
      assert.ok(new TextDecoder().decode(bytes).startsWith(`{"domain":"${domain}","payload":`));
      const key = await crypto.subtle.importKey('raw', publicKey, 'Ed25519', false, ['verify']);
      const wrongDomain = new TextEncoder().encode(
        new TextDecoder().decode(bytes).replace(domain, domain.replace('/ASA', '/v1')),
      );
      assert.equal(await crypto.subtle.verify('Ed25519', key, signature, wrongDomain), false);
      await assert.rejects(signCanonicalSwapHandshake(root, { kind, payload, domain: 'TX' }));
    }
  } finally {
    root.fill(0);
  }
});

test('manual handshake signer never invokes Ajv-backed signData and rejects arbitrary signing inputs', async () => {
  const root = fromSeed(Buffer.alloc(64, 9));
  const originalSignData = XHDWalletAPI.prototype.signData;
  XHDWalletAPI.prototype.signData = () => {
    throw new Error('Ajv-backed signing must not be invoked.');
  };
  try {
    const wallet = new XHDWalletAPI();
    const publicKey = await wallet.keyGen(root, KeyContext.Address, 0, 0);
    const signature = await signCanonicalSwapHandshake(root, { kind: 'invite', payload: offer });
    await verifyHandshake(
      { ...unsigned, signature: Buffer.from(signature).toString('hex') },
      publicKey,
    );
    const acceptance = {
      offerDigest: await offerDigest(offer),
      xinAlgoAddress: 'B'.repeat(58),
      xinPublicSpendKey: '01'.repeat(32),
      xinPrivateViewKey: '02'.repeat(32),
    };
    const acceptedSignature = await signCanonicalSwapHandshake(root, {
      kind: 'accept',
      payload: acceptance,
    });
    await verifyHandshake(
      {
        kind: 'accept',
        payload: acceptance,
        signature: Buffer.from(acceptedSignature).toString('hex'),
      },
      publicKey,
    );
    for (const input of [
      null,
      'TX',
      new Uint8Array([84, 88]),
      { kind: 'TX', payload: offer },
      { kind: 'invite', payload: offer, domain: 'MX' },
      { kind: 'invite', payload: { ...offer, bytes: 'TX' } },
      { kind: 'invite', payload: { ...offer, algoAmount: '0' } },
      { kind: 'invite', payload: { ...offer, t1: 1 } },
    ]) {
      await assert.rejects(signCanonicalSwapHandshake(root, input));
    }
    const key = await crypto.subtle.importKey('raw', publicKey, 'Ed25519', false, ['verify']);
    for (const prefix of ['TX', 'MX', 'Program', 'ProgData']) {
      const prefixed = new TextEncoder().encode(
        prefix + new TextDecoder().decode(handshakeSigningBytes('invite', offer)),
      );
      assert.equal(await crypto.subtle.verify('Ed25519', key, signature, prefixed), false);
    }
  } finally {
    XHDWalletAPI.prototype.signData = originalSignData;
    root.fill(0);
  }
});
