import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { p2wpkh } from '@scure/btc-signer';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  combineSecp256k1PrivateKeys,
  combineSecp256k1PublicKeys,
  extractScalarFromLeakySecp256k1Signature,
  generateSecp256k1KeyPair,
  leakySignSecp256k1,
  secp256k1SettlementDigest,
} from 'leakswap-utils/dist/secp256k1.js';
import {
  BITCOIN_GENESIS_HASHES,
  canonicalBitcoinOffer,
  bitcoinOfferDigest,
  bitcoinFundingScript,
  bitcoinProofContext,
  createBitcoinKeyProof,
  bitcoinHandshakeSigningBytes,
  verifyBitcoinSwapAgreement,
} from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import {
  buildBitcoinSwapDeployment,
  assertBitcoinDeploymentPrograms,
  assertBitcoinSwapApplication,
} from '../lib/bitcoin/deployment.ts';
import { bitcoinNetwork } from '../lib/bitcoin/network.ts';
import { prepareBitcoinPayment, signBitcoinPayment } from '../lib/bitcoin/transactions.ts';
import { createChainManager } from '../../leakswap-all/leakswap-private/docker/local-chains.mjs';
import { runIsolatedAvm } from '../../leakswap-all/leakswap-protocol/algorand/projects/algorand/scripts/test-asa-localnet.mjs';

for (const scenario of [
  { name: 'ready-claim', method: 'claim', ready: true },
  { name: 'timeout-claim', method: 'claim', ready: false, boundary: 'after-t0' },
  { name: 'leaky-refund', method: 'refund', ready: false },
  { name: 'leaky-refund-at-t0', method: 'refund', ready: false, boundary: 'at-t0' },
  { name: 'ready-punish-refund', method: 'punish', ready: true, boundary: 'at-t1' },
  { name: 'timeout-punish-refund', method: 'punish', ready: false, boundary: 'at-t1' },
]) {
  test(
    `funded ALGO/BTC ${scenario.name}: ${scenario.method === 'punish' ? 'refunds ALGO without revealing a share or spending BTC' : 'recovers the confirmed share and spends regtest BTC'}`,
    { timeout: 360_000 },
    async (suite) => {
      const originalDirectory = process.cwd();
      const protocolDirectory = fileURLToPath(
        new URL(
          '../../leakswap-all/leakswap-protocol/algorand/projects/algorand/',
          import.meta.url,
        ),
      );
      const aliShare = generateSecp256k1KeyPair();
      const xinShare = generateSecp256k1KeyPair();
      const fundingKey = secp256k1.utils.randomSecretKey();
      const recipientKey = secp256k1.utils.randomSecretKey();
      let recoveredShare;
      let recoveredKey;
      try {
        await createChainManager().withDisposable('bitcoin', async ({ compose, identity }) => {
          assert.equal(identity.genesis, BITCOIN_GENESIS_HASHES.regtest);
          const rpc = (method, ...parameters) =>
            compose([
              'exec',
              '-T',
              'bitcoin',
              'bitcoin-cli',
              '-regtest',
              '-datadir=/home/bitcoin/.bitcoin',
              method,
              ...parameters.map((value) =>
                typeof value === 'string' ? value : JSON.stringify(value),
              ),
            ]);
          assert.throws(() => rpc('listwallets'), /disabled|not found|Method not found/i);
          const network = {
            network: 'regtest',
            genesisHash: identity.genesis,
            signetChallenge: '',
          };
          const fundingPublicKey = secp256k1.getPublicKey(fundingKey, true);
          const combinedPublicKey = secp256k1.Point.fromBytes(
            new Uint8Array([
              4,
              ...combineSecp256k1PublicKeys(aliShare.publicKey, xinShare.publicKey),
            ]),
          ).toBytes(true);
          const address = (publicKey) => p2wpkh(publicKey, bitcoinNetwork(network)).address;
          const fundingAddress = address(fundingPublicKey);
          const combinedAddress = address(combinedPublicKey);
          const destination = address(secp256k1.getPublicKey(recipientKey, true));
          const firstBlock = JSON.parse(rpc('generatetoaddress', 1, fundingAddress))[0];
          const coinbase = JSON.parse(rpc('getblock', firstBlock, 2)).tx[0];
          rpc('generatetoaddress', 100, fundingAddress);
          const depositAmount = 1_000_000n;
          const fundingSnapshot = {
            network,
            address: fundingAddress,
            height: Number(rpc('getblockcount')),
            blockHash: rpc('getbestblockhash'),
            outputs: [
              {
                txid: coinbase.txid,
                index: 0,
                amount: 5_000_000_000n,
                blockHeight: 1,
                previousTransaction: Uint8Array.from(
                  Buffer.from(rpc('getrawtransaction', coinbase.txid, false, firstBlock), 'hex'),
                ),
              },
            ],
          };
          const deposit = signBitcoinPayment(
            prepareBitcoinPayment(fundingSnapshot, {
              publicKey: fundingPublicKey,
              recipient: combinedAddress,
              amount: depositAmount,
              feeRate: 2n,
              maxFee: 1_000n,
              minConfirmations: 6,
            }),
            fundingKey,
          );
          assert.equal(
            rpc('sendrawtransaction', Buffer.from(deposit.transaction).toString('hex')),
            deposit.txid,
          );
          const depositBlocks = JSON.parse(rpc('generatetoaddress', 6, fundingAddress));
          const confirmedDeposit = JSON.parse(
            rpc('getrawtransaction', deposit.txid, true, depositBlocks[0]),
          );
          assert.equal(confirmedDeposit.confirmations, 6);
          assert.equal(confirmedDeposit.vout[0].scriptPubKey.address, combinedAddress);
          assert.equal(
            BigInt(Math.round(confirmedDeposit.vout[0].value * 100_000_000)),
            depositAmount,
          );
          const combinedSnapshot = {
            network,
            address: combinedAddress,
            height: Number(rpc('getblockcount')),
            blockHash: rpc('getbestblockhash'),
            outputs: [
              {
                txid: deposit.txid,
                index: 0,
                amount: depositAmount,
                blockHeight: 102,
                previousTransaction: deposit.transaction,
              },
            ],
          };
          const spendReview = prepareBitcoinPayment(combinedSnapshot, {
            publicKey: combinedPublicKey,
            recipient: destination,
            amount: 900_000n,
            feeRate: 2n,
            maxFee: 1_000n,
            minConfirmations: 6,
          });
          assert.throws(
            () => signBitcoinPayment(spendReview, aliShare.privateKey),
            /key|owner|sender/i,
          );
          assert.throws(
            () => signBitcoinPayment(spendReview, xinShare.privateKey),
            /key|owner|sender/i,
          );

          process.chdir(protocolDirectory);
          await runIsolatedAvm(
            suite,
            true,
            async ({ algod, algosdk, dispenser, send, params, compile, directory }) => {
              const ali = algosdk.generateAccount();
              const xin = algosdk.generateAccount();
              try {
                await send(
                  algosdk.makePaymentTxnWithSuggestedParamsFromObject({
                    sender: dispenser.addr,
                    receiver: ali.addr,
                    amount: 10_000_000n,
                    suggestedParams: await params(),
                  }),
                  dispenser,
                );
                const native = compile(
                  'smart_contracts/leak_swap_secp256k1/contract.algo.ts',
                  'btc-native',
                  'LeakSwapSecp256k1',
                );
                execFileSync(
                  resolve('node_modules/.bin/puya-ts'),
                  [
                    'smart_contracts/leak_swap/sponsor_lsig.algo.ts',
                    '--out-dir',
                    resolve(directory, 'btc-sponsor'),
                  ],
                  { stdio: 'pipe' },
                );
                const approval = Uint8Array.from(Buffer.from(native.byteCode.approval, 'base64'));
                const clear = Uint8Array.from(Buffer.from(native.byteCode.clear, 'base64'));
                const round = (await algod.status().do()).lastRound;
                const t0 = round + 20n;
                const t1 = round + 40n;
                assertBitcoinDeploymentPrograms(approval, clear);
                const suggested = await params(8000n);
                const payload = canonicalBitcoinOffer({
                  chain: 'bitcoin',
                  curve: 'secp256k1',
                  offerId: 'ab'.repeat(16),
                  createdAt: Date.now(),
                  createdRound: Number(round),
                  deadlineUnit: 'round',
                  algoGenesisHash: Buffer.from(suggested.genesisHash).toString('base64'),
                  bitcoin: {
                    network: 'regtest',
                    genesisHash: BITCOIN_GENESIS_HASHES.regtest,
                    signetChallenge: '',
                  },
                  escrow: {
                    contract: 'algo-secp256k1',
                    amount: '5000000',
                    feePolicy: 'algo-0.5%-if-eligible',
                    reservePolicy: 'settlement-recipient',
                  },
                  satoshis: '1000000',
                  t0: Number(t0),
                  t1: Number(t1),
                  policy: { confirmations: 6, fundingSafetyRounds: 5, claimSafetyRounds: 5 },
                  aliAlgoAddress: ali.addr.toString(),
                  aliPublicKey: Buffer.from(aliShare.publicKey).toString('hex'),
                });
                const signHandshake = (kind, message, share, account) => {
                  const possessionProof = createBitcoinKeyProof(
                    bitcoinProofContext(kind, message),
                    share,
                  );
                  return {
                    kind,
                    payload: message,
                    possessionProof,
                    signature: Buffer.from(
                      ed25519.sign(
                        bitcoinHandshakeSigningBytes(kind, message, possessionProof),
                        account.sk.slice(0, 32),
                      ),
                    ).toString('hex'),
                  };
                };
                const offer = signHandshake('bitcoin-invite', payload, aliShare.privateKey, ali);
                const acceptance = signHandshake(
                  'bitcoin-accept',
                  {
                    chain: 'bitcoin',
                    curve: 'secp256k1',
                    offerDigest: bitcoinOfferDigest(payload),
                    xinAlgoAddress: xin.addr.toString(),
                    xinPublicKey: Buffer.from(xinShare.publicKey).toString('hex'),
                    fundingScript: bitcoinFundingScript(
                      Buffer.from(
                        combineSecp256k1PublicKeys(aliShare.publicKey, xinShare.publicKey),
                      ).toString('hex'),
                    ),
                  },
                  xinShare.privateKey,
                  xin,
                );
                verifyBitcoinSwapAgreement({ offer, acceptance });
                const deployment = buildBitcoinSwapDeployment(
                  { offer, acceptance },
                  suggested,
                  Number(round),
                  8000n,
                );
                await send(deployment, ali);
                const appId = (await algod.pendingTransactionInformation(deployment.txID()).do())
                  .applicationIndex;
                assert.ok(appId);
                assert.equal(
                  assertBitcoinSwapApplication(await algod.getApplicationByID(appId).do(), appId, {
                    offer,
                    acceptance,
                  }),
                  false,
                );
                const appAddress = algosdk.getApplicationAddress(appId);
                const sponsorTemplate = readFileSync(
                  resolve(directory, 'btc-sponsor/FeeSponsorLSig.teal'),
                  'utf8',
                );
                const substitutions = {
                  TMPL_APP_ID: appId.toString(),
                  TMPL_ALI_ADDR: `0x${Buffer.from(ali.addr.publicKey).toString('hex')}`,
                  TMPL_XIN_ADDR: `0x${Buffer.from(xin.addr.publicKey).toString('hex')}`,
                };
                const sponsorSource = sponsorTemplate.replace(
                  /\bTMPL_(?:APP_ID|ALI_ADDR|XIN_ADDR)\b/g,
                  (name) => substitutions[name],
                );
                const sponsorProgram = await algod.compile(sponsorSource).do();
                const sponsor = new algosdk.LogicSigAccount(
                  Uint8Array.from(Buffer.from(sponsorProgram.result, 'base64')),
                );
                const algoAmount = 5_000_000n;
                for (const [receiver, amount] of [
                  [appAddress, algoAmount],
                  [sponsor.address(), 210_000n],
                ])
                  await send(
                    algosdk.makePaymentTxnWithSuggestedParamsFromObject({
                      sender: ali.addr,
                      receiver,
                      amount,
                      suggestedParams: await params(),
                    }),
                    ali,
                  );
                assert.equal((await algod.accountInformation(appAddress).do()).amount, algoAmount);
                if (scenario.ready) {
                  const ready = new algosdk.AtomicTransactionComposer();
                  ready.addMethodCall({
                    appID: appId,
                    sender: ali.addr,
                    signer: algosdk.makeBasicAccountTransactionSigner(ali),
                    suggestedParams: await params(2000n),
                    method: algosdk.ABIMethod.fromSignature('setReady(pay)void'),
                    methodArgs: [
                      {
                        txn: algosdk.makePaymentTxnWithSuggestedParamsFromObject({
                          sender: sponsor.address(),
                          receiver: ali.addr,
                          amount: 102_000n,
                          suggestedParams: await params(0n),
                        }),
                        signer: algosdk.makeLogicSigAccountTransactionSigner(sponsor),
                      },
                    ],
                  });
                  await ready.execute(algod, 4);
                }
                assert.ok(JSON.parse(rpc('gettxout', deposit.txid, 0)));
                const isClaim = scenario.method === 'claim';
                const recipient = isClaim ? xin : ali;
                const revealedShare = isClaim ? xinShare : aliShare;
                const retainedShare = isClaim ? aliShare : xinShare;
                const methods = {
                  claim: 'leakyClaim(byte[],pay)void',
                  refund: 'leakyRefund(byte[],pay)void',
                  punish: 'punishRefund(pay)void',
                };
                const method = algosdk.ABIMethod.fromSignature(methods[scenario.method]);
                const digest = secp256k1SettlementDigest(appAddress.publicKey);
                async function settlement(action) {
                  const payee = action === 'claim' ? xin : ali;
                  const share = action === 'claim' ? xinShare : aliShare;
                  const payment = {
                    txn: algosdk.makePaymentTxnWithSuggestedParamsFromObject({
                      sender: sponsor.address(),
                      receiver: payee.addr,
                      amount: 0,
                      closeRemainderTo: payee.addr,
                      suggestedParams: await params(0n),
                    }),
                    signer: algosdk.makeLogicSigAccountTransactionSigner(sponsor),
                  };
                  const claim = new algosdk.AtomicTransactionComposer();
                  claim.addMethodCall({
                    appID: appId,
                    sender: payee.addr,
                    signer: algosdk.makeBasicAccountTransactionSigner(payee),
                    suggestedParams: await params(8000n),
                    onComplete: algosdk.OnApplicationComplete.DeleteApplicationOC,
                    appAccounts: [
                      ali.addr,
                      xin.addr,
                      'KMRBWAK47LNYSDWH2FW3Q7BLZFXKHXURZG3SVUONHBHG5MPBNB2PIZKZBA',
                    ],
                    method: algosdk.ABIMethod.fromSignature(methods[action]),
                    methodArgs:
                      action === 'punish'
                        ? [payment]
                        : [leakySignSecp256k1(digest, share.privateKey), payment],
                  });
                  return claim.execute(algod, 4);
                }
                const balances = async () =>
                  Promise.all(
                    [ali.addr, xin.addr, appAddress, sponsor.address()].map(
                      async (account) => (await algod.accountInformation(account).do()).amount,
                    ),
                  );
                async function rejectSettlement(action) {
                  const before = await balances();
                  const beforeRound = (await algod.status().do()).lastRound;
                  await assert.rejects(() => settlement(action), /assert|logic eval|rejected/i);
                  assert.deepEqual(await balances(), before);
                  assert.equal((await algod.status().do()).lastRound, beforeRound);
                  await algod.getApplicationByID(appId).do();
                  assert.ok(JSON.parse(rpc('gettxout', deposit.txid, 0)));
                }
                async function advanceToRound(target) {
                  while ((await algod.status().do()).lastRound < target) {
                    await send(
                      algosdk.makePaymentTxnWithSuggestedParamsFromObject({
                        sender: ali.addr,
                        receiver: ali.addr,
                        amount: 0,
                        suggestedParams: await params(),
                      }),
                      ali,
                    );
                  }
                }
                if (!scenario.ready) await rejectSettlement('claim');
                else await rejectSettlement('refund');
                await rejectSettlement('punish');
                if (scenario.boundary === 'at-t0') await advanceToRound(t0 - 1n);
                if (scenario.boundary === 'after-t0') {
                  await advanceToRound(t0);
                  await rejectSettlement('refund');
                  await rejectSettlement('punish');
                }
                if (scenario.boundary === 'at-t1') {
                  await advanceToRound(t1 - 2n);
                  await rejectSettlement('punish');
                  await advanceToRound(t1 - 1n);
                  await rejectSettlement('claim');
                  await rejectSettlement('refund');
                }
                const recipientBefore = (await algod.accountInformation(recipient.addr).do())
                  .amount;
                const sponsorBefore = (await algod.accountInformation(sponsor.address()).do())
                  .amount;
                const claimed = await settlement(scenario.method);
                const confirmation = await algod
                  .pendingTransactionInformation(claimed.txIDs.at(-1))
                  .do();
                assert.ok(confirmation.confirmedRound > 0n);
                if (scenario.boundary === 'at-t0') assert.equal(confirmation.confirmedRound, t0);
                else if (scenario.boundary === 'after-t0')
                  assert.equal(confirmation.confirmedRound, t0 + 1n);
                else if (scenario.boundary === 'at-t1')
                  assert.equal(confirmation.confirmedRound, t1);
                else assert.ok(confirmation.confirmedRound < t0);
                const transaction = confirmation.txn.txn;
                assert.equal(transaction.applicationCall.appIndex, appId);
                assert.equal(
                  transaction.applicationCall.onComplete,
                  algosdk.OnApplicationComplete.DeleteApplicationOC,
                );
                assert.equal(transaction.sender.toString(), recipient.addr.toString());
                assert.deepEqual(
                  new Uint8Array(transaction.applicationCall.appArgs[0]),
                  method.getSelector(),
                );
                await assert.rejects(
                  () => algod.getApplicationByID(appId).do(),
                  /404|does not exist|not found/i,
                );
                assert.equal(
                  (await algod.accountInformation(recipient.addr).do()).amount,
                  recipientBefore + algoAmount + sponsorBefore - 8000n,
                );
                assert.equal((await algod.accountInformation(appAddress).do()).amount, 0n);
                assert.equal((await algod.accountInformation(sponsor.address()).do()).amount, 0n);
                if (scenario.method === 'punish') {
                  assert.equal(transaction.applicationCall.appArgs.length, 1);
                  assert.equal((confirmation.logs ?? []).length, 0);
                  const untouched = JSON.parse(rpc('gettxout', deposit.txid, 0));
                  assert.equal(untouched.scriptPubKey.address, combinedAddress);
                  assert.equal(BigInt(Math.round(untouched.value * 100_000_000)), depositAmount);
                  assert.ok(untouched.confirmations >= 6);
                  assert.deepEqual(JSON.parse(rpc('getrawmempool')), []);
                  for (const share of [aliShare, xinShare])
                    assert.throws(
                      () => signBitcoinPayment(spendReview, share.privateKey),
                      /key|owner|sender/i,
                    );
                  console.log(
                    `Verified ${scenario.name} at t1: ALGO returned, no share disclosed, BTC remains locked. No automatic Bitcoin refund.`,
                  );
                  return;
                }
                assert.equal(transaction.applicationCall.appArgs.length, 2);
                const confirmedSignature = Uint8Array.from(
                  algosdk.ABIType.from('byte[]').decode(
                    new Uint8Array(transaction.applicationCall.appArgs[1]),
                  ),
                );
                recoveredShare = extractScalarFromLeakySecp256k1Signature(
                  confirmedSignature,
                  digest,
                  revealedShare.publicKey,
                );
                assert.deepEqual(recoveredShare, revealedShare.privateKey);
                assert.throws(() =>
                  extractScalarFromLeakySecp256k1Signature(
                    confirmedSignature,
                    digest,
                    retainedShare.publicKey,
                  ),
                );
                recoveredKey = combineSecp256k1PrivateKeys(
                  retainedShare.privateKey,
                  recoveredShare,
                );
                assert.deepEqual(secp256k1.getPublicKey(recoveredKey, true), combinedPublicKey);
                const spend = signBitcoinPayment(spendReview, recoveredKey);
                const rawSpend = Buffer.from(spend.transaction).toString('hex');
                const accepted = JSON.parse(rpc('testmempoolaccept', [rawSpend]))[0];
                assert.equal(accepted.allowed, true);
                assert.equal(accepted.txid, spend.txid);
                assert.equal(BigInt(Math.round(accepted.fees.base * 100_000_000)), spend.fee);
                assert.equal(rpc('sendrawtransaction', rawSpend), spend.txid);
                const spendBlock = JSON.parse(rpc('generatetoaddress', 1, fundingAddress))[0];
                const confirmedSpend = JSON.parse(
                  rpc('getrawtransaction', spend.txid, true, spendBlock),
                );
                assert.equal(confirmedSpend.confirmations, 1);
                assert.equal(confirmedSpend.vout[0].scriptPubKey.address, destination);
                assert.equal(
                  BigInt(Math.round(confirmedSpend.vout[0].value * 100_000_000)),
                  spendReview.amount,
                );
                assert.equal(confirmedSpend.vout[1].scriptPubKey.address, combinedAddress);
                assert.equal(spendReview.amount + spendReview.change + spend.fee, depositAmount);
                assert.equal(rpc('gettxout', deposit.txid, 0), '');
                console.log(
                  'Verified real ALGO settlement, confirmed on-chain share recovery and Bitcoin Core-accepted recovered-key spend. No browser/provider certification or public transactions.',
                );
              } finally {
                ali.sk.fill(0);
                xin.sk.fill(0);
              }
            },
          );
        });
      } finally {
        process.chdir(originalDirectory);
        aliShare.privateKey.fill(0);
        xinShare.privateKey.fill(0);
        fundingKey.fill(0);
        recipientKey.fill(0);
        recoveredShare?.fill(0);
        recoveredKey?.fill(0);
      }
    },
  );
}
