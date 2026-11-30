// Guest mode loads no Supabase code and makes no Supabase requests (CLAUDE.md
// guardrail; M4 decision in #272). Two halves:
//  1. Source rule: '@supabase/supabase-js' is never imported as a value anywhere
//     in src/ except the one dynamic import in src/sync/supabaseClient.ts.
//  2. Behavior: with no stored session, the session store never asks for the
//     client.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getSessionState, resetSessionForTests, startSession } from './session';
import { hasStoredSession, AUTH_STORAGE_KEY } from './supabaseClient';

const SRC = join(__dirname, '..');
const CLIENT_FILE = 'sync/supabaseClient.ts';

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return walk(p);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [p] : [];
  });
}

const rel = (p: string) => relative(SRC, p).split(sep).join('/');

describe('guest boundary: source', () => {
  const files = walk(SRC);

  it('no static value import of @supabase/supabase-js in src/', () => {
    const offenders = files.filter(f => {
      const src = readFileSync(f, 'utf8');
      // `import type …` is erased at build time; anything else loads the library.
      return /^\s*import\s+(?!type\b)[^;]*?from\s+['"]@supabase\/supabase-js['"]/m.test(src)
        || /^\s*export\s+[^;]*?from\s+['"]@supabase\/supabase-js['"]/m.test(src)
        || /\brequire\(\s*['"]@supabase\/supabase-js['"]\s*\)/.test(src);
    }).map(rel);
    expect(offenders).toEqual([]);
  });

  it('the only dynamic import of the library is in supabaseClient.ts', () => {
    const dynamic = files
      .filter(f => /\bimport\(\s*['"]@supabase\/supabase-js['"]\s*\)/.test(readFileSync(f, 'utf8')))
      .map(rel);
    expect(dynamic).toEqual([CLIENT_FILE]);
  });
});

describe('guest boundary: behavior', () => {
  afterEach(() => resetSessionForTests());

  it('no stored session: starts as guest and never asks for the client', () => {
    const getClient = vi.fn();
    resetSessionForTests({ getClient, hasStored: () => false });
    expect(getSessionState()).toEqual({ status: 'guest' });
    expect(getClient).not.toHaveBeenCalled();
  });

  it('hasStoredSession reads one key and tolerates blocked storage', () => {
    expect(hasStoredSession({ getItem: k => (k === AUTH_STORAGE_KEY ? '{}' : null) })).toBe(true);
    expect(hasStoredSession({ getItem: () => null })).toBe(false);
    expect(hasStoredSession({ getItem: () => { throw new Error('SecurityError'); } })).toBe(false);
    expect(hasStoredSession(undefined)).toBe(false);
  });

  it('startSession is what loads the client (auth routes and stored sessions only)', async () => {
    const auth = {
      getSession: vi.fn(async () => ({ data: { session: null } })),
      onAuthStateChange: vi.fn(),
    };
    const getClient = vi.fn(async () => ({ auth }) as never);
    resetSessionForTests({ getClient, hasStored: () => false });
    await startSession();
    expect(getClient).toHaveBeenCalledTimes(1);
    expect(getSessionState()).toEqual({ status: 'guest' });
  });
});
