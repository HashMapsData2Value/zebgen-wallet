import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as depositGuard from '../../lib/swap/depositGuard.ts';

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

const historySource = ts.transpileModule(
  readFileSync(new URL('../../lib/swap/settlementHistory.ts', import.meta.url), 'utf8'),
  {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  },
).outputText;

// Shared wallet modules load for real against each harness's mocked dependencies.
export function withVerifiedAlgod(require, { prefix = '../', esModuleInterop = true } = {}) {
  const dependencies = (dependency) => require(dependency.replace(/^\.\.\//, prefix));
  return (name) => {
    if (name === `${prefix}algorand/verifiedAlgod`)
      return loadVerifiedAlgod(dependencies, { esModuleInterop });
    if (name === `${prefix}swap/depositGuard`) return depositGuard;
    if (name === `${prefix}swap/settlementHistory`) {
      const api = {};
      runInNewContext(historySource, { exports: api, require: dependencies, console, Map });
      return api;
    }
    return require(name);
  };
}
