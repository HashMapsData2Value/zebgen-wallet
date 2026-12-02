import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import ts from 'typescript';
import algosdk from 'algosdk';

const root = resolve(import.meta.dirname, '..');
const workspace = resolve(root, '..');
const privateRoot = resolve(workspace, 'leakswap-all/leakswap-private');
const protocol = resolve(workspace, 'leakswap-all/leakswap-protocol');
const walletArtifact = resolve(root, 'lib/contracts/AsaLeakSwap.json');
const bitcoinArtifact = resolve(root, 'lib/bitcoin/contracts/AsaLeakSwap.json');
const pageArtifact = resolve(
  privateRoot,
  'vendor/leakswap-protocol/algorand/projects/algorand/smart_contracts/artifacts/leak_swap_asa/AsaLeakSwap.arc56.json',
);
const pageContract = resolve(privateRoot, 'swap-page/src/Swap/leakSwapContract.ts');
const pageBudget = resolve(privateRoot, 'swap-page/src/Swap/fundingBudget.ts');
const walletTreasury = resolve(root, 'lib/swap/contractActions.ts');
const walletRecords = resolve(root, 'lib/wallet/swapRecords.ts');
const bitcoinDeployment = resolve(root, 'lib/swap/deploySwap.ts');
const bitcoinLifecycle = resolve(root, 'lib/bitcoin/swapLifecycle.ts');
const bitcoinHandshakes = new Set([
  resolve(root, 'node_modules/leakswap-utils/dist/bitcoinSwapHandshake.js'),
  resolve(privateRoot, 'e2e-ui/node_modules/leakswap-utils/dist/bitcoinSwapHandshake.js'),
  resolve(protocol, 'leakswap-utils/dist/bitcoinSwapHandshake.js'),
  resolve(protocol, 'leakswap-utils/src/bitcoinSwapHandshake.ts'),
  resolve(privateRoot, 'vendor/leakswap-protocol/leakswap-utils/src/bitcoinSwapHandshake.ts'),
]);
const handshakes = new Set([
  resolve(root, 'node_modules/leakswap-utils/dist/swapHandshake.js'),
  resolve(privateRoot, 'e2e-ui/node_modules/leakswap-utils/dist/swapHandshake.js'),
  resolve(protocol, 'leakswap-utils/dist/swapHandshake.js'),
  resolve(protocol, 'leakswap-utils/src/swapHandshake.ts'),
  resolve(privateRoot, 'vendor/leakswap-protocol/leakswap-utils/src/swapHandshake.ts'),
]);
const registries = new Set([
  resolve(root, 'node_modules/leakswap-utils/dist/algorandAssets.js'),
  resolve(privateRoot, 'e2e-ui/node_modules/leakswap-utils/dist/algorandAssets.js'),
  resolve(protocol, 'leakswap-utils/dist/algorandAssets.js'),
  resolve(protocol, 'leakswap-utils/src/algorandAssets.ts'),
  resolve(privateRoot, 'vendor/leakswap-protocol/leakswap-utils/src/algorandAssets.ts'),
]);

export function readLocalnetAsaFixture(path) {
  const fixture = JSON.parse(readFileSync(path, 'utf8'));
  assert.ok(
    [
      'leakswap-disposable-asa-browser-test',
      'leakswap-disposable-asa-bitcoin-browser-test',
    ].includes(fixture.kind),
    'Unsupported disposable ASA fixture kind',
  );
  const endpoint = new URL(fixture.algodUrl);
  assert.equal(endpoint.protocol, 'http:');
  assert.ok(['127.0.0.1', 'localhost'].includes(endpoint.hostname));
  assert.match(fixture.genesisId, /^(devnet|sandnet|dockernet|localnet)(-|$)/);
  assert.equal(Buffer.from(fixture.genesisHash, 'base64').length, 32);
  assert.ok(
    ![
      'wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=',
      'SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=',
      'mFgazF+2uRS1tMiL9dsj01hJGySEmPN28B/TjjvpVW0=',
    ].includes(fixture.genesisHash),
    'Public chain identity is forbidden in ASA browser fixtures',
  );
  assert.equal(dirname(resolve(fixture.outputRoot)), resolve(tmpdir()));
  assert.match(basename(fixture.outputRoot), /^leakswap-browser-docker-[a-zA-Z0-9]+$/);
  assert.equal(resolve(path), join(resolve(fixture.outputRoot), 'asa-fixture.json'));
  assert.match(fixture.asset.id, /^[1-9][0-9]*$/);
  assert.ok(BigInt(fixture.asset.id) <= 0xffffffffffffffffn);
  assert.equal(fixture.asset.network, 'localnet');
  assert.equal(fixture.asset.symbol, 'TASA');
  assert.equal(fixture.asset.decimals, 6);
  assert.ok(algosdk.isValidAddress(fixture.treasury));
  assert.ok(fixture.artifact.byteCode.approval && fixture.artifact.byteCode.clear);
  return fixture;
}

export function createLocalnetAsaPlugin(fixture) {
  const bitcoin = fixture.kind === 'leakswap-disposable-asa-bitcoin-browser-test';
  const factory = ts.factory;
  const expression = (text) =>
    ts.createSourceFile('fixture.ts', `(${text})`, ts.ScriptTarget.Latest).statements[0].expression
      .expression;
  return {
    name: 'disposable-localnet-asa-browser-fixture',
    enforce: 'pre',
    config() {
      return { optimizeDeps: { exclude: ['leakswap-utils'] } };
    },
    configResolved(config) {
      assert.equal(
        config.mode,
        'development',
        'ASA browser fixtures are forbidden in production builds',
      );
      if (config.command === 'serve' && config.root === resolve(privateRoot, 'swap-page'))
        assert.equal(config.server.host, '127.0.0.1');
      if (config.command === 'build') {
        const output = resolve(config.build.outDir);
        const extension = resolve(fixture.outputRoot, 'extension');
        assert.ok(
          output === extension || output.startsWith(`${extension}/`),
          'ASA fixture output must remain in its disposable extension directory',
        );
      }
    },
    load(id) {
      const path = id.split('?')[0];
      if (bitcoin && path === bitcoinArtifact) {
        const original = JSON.parse(readFileSync(path, 'utf8'));
        return JSON.stringify({
          ...original,
          approvalProgram: fixture.artifact.byteCode.approval,
          clearProgram: fixture.artifact.byteCode.clear,
        });
      }
      if (bitcoin) return null;
      if (path !== walletArtifact && path !== pageArtifact) return null;
      const original = JSON.parse(readFileSync(path, 'utf8'));
      return JSON.stringify({ ...original, byteCode: fixture.artifact.byteCode });
    },
    transform(code, id) {
      const path = id.split('?')[0];
      const registry = registries.has(path);
      const handshake = handshakes.has(path);
      const bitcoinHandshake = bitcoin && bitcoinHandshakes.has(path);
      const bitcoinDeploy = bitcoin && path === bitcoinDeployment;
      const bitcoinSettlement = bitcoin && path === bitcoinLifecycle;
      if (
        bitcoin &&
        !registry &&
        !bitcoinHandshake &&
        !bitcoinDeploy &&
        !bitcoinSettlement &&
        path !== pageContract &&
        path !== pageBudget
      )
        return null;
      if (
        !registry &&
        !handshake &&
        !bitcoinHandshake &&
        !bitcoinDeploy &&
        !bitcoinSettlement &&
        path !== walletRecords &&
        path !== pageContract &&
        path !== pageBudget &&
        path !== walletTreasury
      )
        return null;
      const source = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true);
      let changes = 0;
      const transformed = ts.transform(source, [
        (context) => {
          const visit = (node) => {
            if (
              bitcoinSettlement &&
              ts.isIdentifier(node) &&
              node.text === 'SWAP_TREASURY' &&
              ts.isArrayLiteralExpression(node.parent)
            ) {
              changes++;
              return factory.createConditionalExpression(
                expression("offer.escrow.contract === 'asa-secp256k1'"),
                undefined,
                factory.createStringLiteral(fixture.treasury),
                undefined,
                node,
              );
            }
            if (
              bitcoinDeploy &&
              ts.isIfStatement(node) &&
              ts.isThrowStatement(node.thenStatement) &&
              ts.isNewExpression(node.thenStatement.expression) &&
              node.thenStatement.expression.arguments?.[0]?.text ===
                'ASA/BTC deployment is not supported by this operation.' &&
              node.expression
                .getText(source)
                .includes("owner.terms.asset && owner.terms.chain.symbol === 'BTC'")
            ) {
              changes++;
              return factory.createEmptyStatement();
            }
            if (
              registry &&
              ts.isCallExpression(node) &&
              node.expression.getText(source) === 'Object.freeze' &&
              node.arguments.length === 1 &&
              ts.isArrayLiteralExpression(node.arguments[0])
            ) {
              changes++;
              return factory.updateCallExpression(node, node.expression, node.typeArguments, [
                factory.updateArrayLiteralExpression(node.arguments[0], [
                  ...node.arguments[0].elements,
                  expression(`Object.freeze(${JSON.stringify(fixture.asset)})`),
                ]),
              ]);
            }
            if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
              const name = node.name.text;
              if (
                bitcoinHandshake &&
                name === 'algoNetwork' &&
                node.initializer.getText(source).includes('offer.algoGenesisHash')
              ) {
                changes++;
                return factory.updateVariableDeclaration(
                  node,
                  node.name,
                  node.exclamationToken,
                  node.type,
                  factory.createConditionalExpression(
                    expression(`offer.algoGenesisHash === ${JSON.stringify(fixture.genesisHash)}`),
                    undefined,
                    factory.createStringLiteral('localnet'),
                    undefined,
                    node.initializer,
                  ),
                );
              }
              if (path === walletTreasury && name === 'SWAP_TREASURY') {
                changes++;
                return factory.updateVariableDeclaration(
                  node,
                  node.name,
                  node.exclamationToken,
                  node.type,
                  factory.createStringLiteral(fixture.treasury),
                );
              }
              const genesis =
                path === pageContract
                  ? 'suggestedParams.genesisHash'
                  : path === pageBudget
                    ? 'offer.algoGenesisHash'
                    : path === walletRecords
                      ? 'record.genesisHash'
                      : handshake
                        ? 'common.algoGenesisHash'
                        : null;
              if (
                genesis &&
                name === 'network' &&
                node.initializer.getText(source).includes(genesis)
              ) {
                changes++;
                return factory.updateVariableDeclaration(
                  node,
                  node.name,
                  node.exclamationToken,
                  node.type,
                  factory.createConditionalExpression(
                    expression(`${genesis} === ${JSON.stringify(fixture.genesisHash)}`),
                    undefined,
                    factory.createStringLiteral('localnet'),
                    undefined,
                    node.initializer,
                  ),
                );
              }
            }
            if (
              (handshake || path === walletRecords) &&
              ts.isConditionalExpression(node) &&
              ts.isStringLiteral(node.whenTrue) &&
              node.whenTrue.text === 'mainnet' &&
              ts.isStringLiteral(node.whenFalse) &&
              node.whenFalse.text === 'stagenet' &&
              node.condition.getText(source).includes('network')
            ) {
              changes++;
              return factory.createConditionalExpression(
                expression("network === 'localnet'"),
                undefined,
                factory.createStringLiteral('regtest'),
                undefined,
                node,
              );
            }
            return ts.visitEachChild(node, visit, context);
          };
          return (node) => ts.visitNode(node, visit);
        },
      ]);
      try {
        assert.equal(
          changes,
          handshake || path === walletRecords ? 2 : 1,
          `Unexpected ASA fixture transform surface: ${path}`,
        );
        return { code: ts.createPrinter().printFile(transformed.transformed[0]), map: null };
      } finally {
        transformed.dispose();
      }
    },
  };
}
