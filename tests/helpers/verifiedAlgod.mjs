import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const source = readFileSync(
  new URL('../../lib/algorand/verifiedAlgod.ts', import.meta.url),
  'utf8',
);
const compiled = new Map();

export function loadVerifiedAlgod(require, { esModuleInterop = true } = {}) {
  if (!compiled.has(esModuleInterop))
    compiled.set(
      esModuleInterop,
      ts.transpileModule(source, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          esModuleInterop,
        },
      }).outputText,
    );
  const api = {};
  runInNewContext(compiled.get(esModuleInterop), { exports: api, require });
  return api;
}

export function withVerifiedAlgod(require, { prefix = '../', esModuleInterop = true } = {}) {
  return (name) =>
    name === `${prefix}algorand/verifiedAlgod`
      ? loadVerifiedAlgod((dependency) => require(dependency.replace(/^\.\.\//, prefix)), {
          esModuleInterop,
        })
      : require(name);
}
