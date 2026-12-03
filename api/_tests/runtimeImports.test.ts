// Vercel compiles each server file to ESM without bundling it, and plain Node
// resolves relative imports literally. So every runtime import reachable from a
// route, including into src/, must be a relative path ending in `.js` (Vite, tsc
// and Vitest all accept bare ones, so only a deploy would fail). JSON imports
// are refused too: Node needs an import attribute for them. Type-only imports
// vanish when compiled and don't count. (#286)

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const rel = (p: string) => relative(ROOT, p).split(sep).join('/');

function routes(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const full = join(dir, e.name);
    if (e.isDirectory()) return routes(full);
    return e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [full] : [];
  });
}

/** Relative specifiers left after compiling: what Node will actually resolve. */
export function runtimeImports(source: string): string[] {
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, isolatedModules: true },
  }).outputText;
  return ts.preProcessFile(js, true, true).importedFiles.map(f => f.fileName).filter(s => s.startsWith('.'));
}

function check(entries: string[]): { seen: Set<string>; bad: string[] } {
  const seen = new Set<string>();
  const bad: string[] = [];
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const spec of runtimeImports(readFileSync(file, 'utf8'))) {
      const target = resolve(dirname(file), spec.replace(/\.js$/, '.ts'));
      if (!spec.endsWith('.js') || !existsSync(target)) bad.push(`${rel(file)} -> ${spec}`);
      else visit(target);
    }
  };
  entries.forEach(visit);
  return { seen, bad };
}

describe('server runtime imports', () => {
  it('resolve in plain Node (relative, ending in .js, no JSON)', () => {
    const { seen, bad } = check(routes(join(ROOT, 'api', 'v1')));
    expect(bad).toEqual([]);
    // Not vacuous: the walk reaches shared src/ code.
    expect([...seen].map(rel)).toContain('src/ingest/schema.ts');
  }, 30_000);

  it('ignores type-only imports and reports bare and JSON ones', () => {
    expect(runtimeImports(
      "import type { A } from './a'; import { b } from './b'; import d from './d.json'; import { e } from './e.js'; export const x: A = [b, d, e];",
    )).toEqual(['./b', './d.json', './e.js']);
  });
});
