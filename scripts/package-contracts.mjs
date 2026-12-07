import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

// Compiles every LeakSwap escrow Zebgen deploys, and the swap page verifies, from the
// protocol commit pinned in vendor/leakswap-utils.json. Run with --check to verify the bundled
// files instead of writing them.
const root = resolve(import.meta.dirname, '..');
const protocol = resolve(root, '../leakswap-all/leakswap-protocol');
const git = (...args) => execFileSync('git', args, { cwd: protocol, encoding: 'utf8' }).trim();
const { commit } = JSON.parse(readFileSync(join(root, 'vendor/leakswap-utils.json'), 'utf8'));
const directory = mkdtempSync(join(tmpdir(), 'zebgen-contracts-'));
// A detached checkout of the pinned commit, so local protocol edits never reach the bundle.
const checkout = join(directory, 'protocol');
git('worktree', 'add', '--detach', checkout, commit);
const project = join(checkout, 'algorand/projects/algorand');
symlinkSync(
  join(protocol, 'algorand/projects/algorand/node_modules'),
  join(project, 'node_modules'),
);
const compiler = JSON.parse(
  readFileSync(join(project, 'node_modules/@algorandfoundation/puya-ts/package.json'), 'utf8'),
);
try {
  for (const spec of [
    {
      name: 'LeakSwap',
      contract: 'algo-ed25519',
      source: 'leak_swap',
      compiled: 'LeakSwap',
      sponsor: 'leak_swap',
    },
    {
      name: 'AsaLeakSwap',
      contract: 'asa-ed25519',
      source: 'leak_swap_asa',
      compiled: 'AsaLeakSwap',
      sponsor: 'leak_swap_asa',
    },
    {
      name: 'LeakSwapSecp256k1',
      contract: 'algo-secp256k1',
      source: 'leak_swap_secp256k1',
      compiled: 'LeakSwapSecp256k1',
      sponsor: 'leak_swap',
    },
    {
      name: 'AsaLeakSwapSecp256k1',
      contract: 'asa-secp256k1',
      source: 'leak_swap_asa_secp256k1',
      compiled: 'AsaLeakSwapSecp256k1',
      sponsor: 'leak_swap_asa',
    },
  ]) {
    const destination = join(root, `lib/contracts/${spec.name}.json`);
    execFileSync(
      join(project, 'node_modules/.bin/puya-ts'),
      [`smart_contracts/${spec.source}/contract.algo.ts`, '--out-dir', directory],
      { cwd: project, stdio: 'pipe' },
    );
    const compiled = JSON.parse(
      readFileSync(join(directory, `${spec.compiled}.arc56.json`), 'utf8'),
    );
    const approval = Buffer.from(compiled.byteCode.approval, 'base64');
    const clear = Buffer.from(compiled.byteCode.clear, 'base64');
    assert.ok(approval.length > 100 && clear.length > 0);
    if (spec.contract.startsWith('algo-'))
      assert.deepEqual(compiled.state.schema.global, { ints: 3, bytes: 4 });
    assert.deepEqual(compiled.state.schema.local, { ints: 0, bytes: 0 });
    const encode = (value) => {
      const bytes = [];
      do {
        const byte = Number(value & 127n);
        value >>= 7n;
        bytes.push(byte | (value ? 128 : 0));
      } while (value);
      return Buffer.from(bytes);
    };
    const compileSponsor = (appId, ali, xin) => {
      const output = execFileSync(
        join(project, 'node_modules/.bin/puya-ts'),
        [
          `smart_contracts/${spec.sponsor}/sponsor_lsig.algo.ts`,
          '--output-bytecode',
          '--out-dir',
          join(directory, spec.sponsor),
          '--cli-template-definitions',
          `APP_ID=${appId}`,
          `ALI_ADDR=0x${ali.toString('hex').toUpperCase()}`,
          `XIN_ADDR=0x${xin.toString('hex').toUpperCase()}`,
        ],
        { cwd: project, stdio: 'pipe', encoding: 'utf8' },
      );
      assert.ok(!output.includes('error:'), output);
      const files = readdirSync(join(directory, spec.sponsor)).filter((name) =>
        name.endsWith('.bin'),
      );
      assert.equal(files.length, 1, 'Expected exactly one sponsor binary');
      return readFileSync(join(directory, spec.sponsor, files[0]));
    };
    const sponsor = compileSponsor(0x010203n, Buffer.alloc(32, 0xa1), Buffer.alloc(32, 0xb2));
    const parts = [];
    let cursor = 0;
    for (const marker of [encode(0x010203n), Buffer.alloc(32, 0xa1), Buffer.alloc(32, 0xb2)]) {
      const offset = sponsor.indexOf(marker);
      assert.ok(offset >= cursor && sponsor.indexOf(marker, offset + 1) === -1);
      parts.push(sponsor.subarray(cursor, offset));
      cursor = offset + marker.length;
    }
    parts.push(sponsor.subarray(cursor));
    const fixtures = [];
    for (const appId of [1n, 128n, 16384n, 0xffffffffffffffffn]) {
      const ali = Buffer.alloc(32, Number(appId & 255n));
      const xin = Buffer.alloc(32, 0xc3);
      const program = compileSponsor(appId, ali, xin);
      assert.deepEqual(
        program,
        Buffer.concat([parts[0], encode(appId), parts[1], ali, parts[2], xin, parts[3]]),
      );
      fixtures.push({
        appId: appId.toString(),
        ali: ali.toString('hex'),
        xin: xin.toString('hex'),
        address: createHash('sha512-256')
          .update(Buffer.concat([Buffer.from('Program'), program]))
          .digest('hex'),
      });
    }
    const artifact = {
      version: 1,
      contract: spec.contract,
      provenance: {
        commit,
        tree: git('rev-parse', `${commit}:algorand/projects/algorand/smart_contracts`),
        compiler: `${compiler.name}@${compiler.version}`,
        approvalSha256: createHash('sha256').update(approval).digest('hex'),
        clearSha256: createHash('sha256').update(clear).digest('hex'),
      },
      approvalProgram: compiled.byteCode.approval,
      clearProgram: compiled.byteCode.clear,
      globalInts: compiled.state.schema.global.ints,
      globalBytes: compiled.state.schema.global.bytes,
      extraPages: Math.max(0, Math.ceil((approval.length + clear.length) / 2048) - 1),
      sponsor: { parts: parts.map((part) => part.toString('hex')), fixtures },
    };
    assert.ok(artifact.extraPages <= 3, 'Contract exceeds AVM program page budget');
    if (process.argv.includes('--check')) {
      assert.deepEqual(
        JSON.parse(readFileSync(destination, 'utf8')),
        artifact,
        `Bundled ${spec.name} contract differs from the pinned protocol source`,
      );
      console.log(`Bundled ${spec.name} contract matches the pinned protocol source.`);
    } else {
      assert.equal(process.argv.length, 2, 'Usage: node scripts/package-contracts.mjs [--check]');
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, JSON.stringify(artifact, null, 2) + '\n');
      console.log(
        `Generated ${destination} from ${commit}; ${approval.length} approval bytes, ${artifact.extraPages} extra pages.`,
      );
    }
  }
} finally {
  git('worktree', 'remove', '--force', checkout);
  rmSync(directory, { recursive: true, force: true });
}
