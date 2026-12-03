import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const protocol = resolve(process.argv[2] ?? join(root, '../leakswap-all/leakswap-protocol'));
// Optional vendor directory of another consumer (the swap page) so every package
// carries the same commit-pinned archive and provenance metadata.
const destination = resolve(process.argv[3] ?? join(root, 'vendor'));
const source = join(protocol, 'leakswap-utils');
const git = (...args) => execFileSync('git', args, { cwd: protocol, encoding: 'utf8' }).trim();
const commit = git('rev-parse', 'HEAD');
assert.match(commit, /^[a-f0-9]{40}$/);
assert.equal(
  git('status', '--porcelain', '--untracked-files=all', '--', 'leakswap-utils'),
  '',
  'Shared library source must be committed before packaging',
);
const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
assert.equal(manifest.name, 'leakswap-utils');
const temporary = mkdtempSync(join(tmpdir(), 'zebgen-utils-package-'));
try {
  const staging = join(temporary, 'package');
  mkdirSync(staging);
  for (const file of ['package.json', 'README.md', 'LICENSE', 'LICENSE.md', 'LICENSE.txt']) {
    if (existsSync(join(source, file))) copyFileSync(join(source, file), join(staging, file));
  }
  execFileSync('npm', ['run', 'build', '--', '--outDir', join(staging, 'dist')], {
    cwd: source,
    stdio: 'inherit',
  });
  assert.ok(existsSync(join(staging, 'dist/index.js')));
  assert.ok(existsSync(join(staging, 'dist/index.d.ts')));
  assert.equal(git('rev-parse', 'HEAD'), commit);
  assert.equal(git('status', '--porcelain', '--untracked-files=all', '--', 'leakswap-utils'), '');
  const [packed] = JSON.parse(
    execFileSync(
      'npm',
      ['pack', '--offline', '--ignore-scripts', '--json', '--pack-destination', temporary],
      {
        cwd: staging,
        encoding: 'utf8',
      },
    ),
  );
  assert.equal(basename(packed.filename), packed.filename);
  const archive = `leakswap-utils-${commit}.tgz`;
  const contents = readFileSync(join(temporary, packed.filename));
  const integrity = `sha512-${createHash('sha512').update(contents).digest('base64')}`;
  assert.equal(integrity, packed.integrity);
  mkdirSync(destination, { recursive: true });
  copyFileSync(join(temporary, packed.filename), join(destination, archive));
  writeFileSync(
    join(destination, 'leakswap-utils.json'),
    JSON.stringify(
      {
        repository: 'https://github.com/HashMapsData2Value/leakswap-protocol.git',
        commit,
        tree: git('rev-parse', 'HEAD:leakswap-utils'),
        version: manifest.version,
        archive,
        integrity,
      },
      null,
      2,
    ) + '\n',
  );
  console.log(
    `Created ${join(destination, archive)} (${contents.length} bytes). No package was published.`,
  );
  console.log(
    `Install locally: npm install --offline --ignore-scripts --no-audit --no-fund ${join(destination, archive)}`,
  );
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
