import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';

const root = new URL(
  '../../leakswap-all/leakswap-protocol/algorand/projects/algorand/',
  import.meta.url,
);
const artifact = JSON.parse(
  readFileSync(
    new URL('smart_contracts/artifacts/leak_swap_asa/AsaLeakSwap.arc56.json', root),
    'utf8',
  ),
);
const sponsor = JSON.parse(
  readFileSync(
    new URL('smart_contracts/leak_swap_asa/sponsor-bytecode-template.json', root),
    'utf8',
  ),
);
assert.equal(artifact.name, 'AsaLeakSwap');
assert.ok(artifact.byteCode.approval && artifact.byteCode.clear);
assert.equal(sponsor.parts.length, 4);
assert.equal(sponsor.fixtures.length, 4);
for (const part of sponsor.parts) assert.match(part, /^(?:[0-9a-f]{2})*$/);
writeFileSync(
  new URL('../lib/contracts/AsaLeakSwap.json', import.meta.url),
  JSON.stringify({ byteCode: artifact.byteCode, schema: artifact.state.schema, sponsor }, null, 2) +
    '\n',
);
console.log('Synchronized compiled ASA contract and verified sponsor bytecode template.');
