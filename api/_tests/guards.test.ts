// Server-side guardrails, enforced in CI (spec-account-linking D4, D18, D21, §8):
//   1. only ADMIN_IMPORT_ALLOWLIST may import api/_lib/supabaseAdmin.ts;
//   2. api/ never calls SnapTrade trading endpoints;
//   3. browser code (src/) never imports api/ or the server-only SDKs;
//   4. api/v1/health.ts stays off the secret key.
// Also part of `npm test`; CI runs it as a separately labelled step.

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const THIS_FILE = 'api/_tests/guards.test.ts';

/** Files that may import the secret-key client. Add one only with a D18 reason
 *  (brokerage writes, waitlist, rate limits, profile deletion, alert cron). */
const ADMIN_IMPORT_ALLOWLIST = new Set<string>([
  'api/_lib/rateLimit.ts',
  'api/v1/waitlist.ts',
  // Synced brokerage rows and sync runs are server-written (D7); four narrow functions only.
  'api/_lib/brokerageWriter.ts',
  // The alert cron has no user token; bound to the personal key's owner (D18, §5.13).
  'api/_lib/alertStore.ts',
  // Profile deletion (D18, spec §5.8): the user ID comes from the verified token or deletion_requests.
  'api/_lib/deletion.ts',
]);

/** SnapTrade's order/trade surface. Read-only calls (positions, balances,
 *  order history) are fine; anything that places, previews, or cancels is not. */
const TRADING_CALL = /\b(?:placeOrder|placeForceOrder|placeBracketOrder|placeOCOOrder|placeMlegOrder|placeCryptoOrder|placeSimpleOrder|cancelOrder|cancelUserAccountOrder|replaceOrder|getOrderImpact|getOptionImpact|placeComplexOrder|previewCryptoOrder|TradingApi)\b|\.trading\b|\{[^{}]*\btrading\b[^{}]*\}\s*=/;

/** Server-only packages the browser bundle must not pull in. M4 adds the browser
 *  Supabase client; it will move @supabase/supabase-js to an allowlist for
 *  src/ outside engine/ and ingest/. */
// @supabase/supabase-js is not here: since M4 the browser uses it for sign-in and
// sync, loaded lazily. src/sync/guestBoundary.test.ts governs where src/ may load it.
const SERVER_ONLY_PACKAGES = ['jose', '@sentry/', 'snaptrade-typescript-sdk'];

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(?:ts|tsx|js|mjs|cjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const rel = (p: string) => relative(ROOT, p).split(sep).join('/');
const read = (p: string) => readFileSync(p, 'utf8');

/** Module specifiers from import / export-from / dynamic import / require. */
function specifiers(src: string): string[] {
  const re = /\b(?:import|export)\s+(?:type\s+)?(?:[\w*{}\s,$]+?\s+from\s+)?['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  return [...src.matchAll(re)].map(m => m[1] ?? m[2] ?? m[3]);
}

const apiFiles = walk(join(ROOT, 'api'));
const srcFiles = walk(join(ROOT, 'src'));
const repoFiles = [...apiFiles, ...srcFiles, join(ROOT, 'build', 'supabaseCsp.ts'), join(ROOT, 'vite.config.ts')];

describe('API guardrails', () => {
  it('only allowlisted files import supabaseAdmin', () => {
    const offenders = repoFiles
      .filter(f => specifiers(read(f)).some(s => /(?:^|\/)supabaseAdmin(?:\.[jt]s)?$/.test(s)))
      .map(rel)
      .filter(f => !ADMIN_IMPORT_ALLOWLIST.has(f));
    expect(offenders, 'supabaseAdmin imported outside the D18 allowlist').toEqual([]);
  });

  it('the secret key is reachable only through its own files, however it is imported', () => {
    // Plain text, comments stripped, so no import style slips past a pattern.
    const code = (f: string) => read(join(ROOT, f)).replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$|\s\/\/ .*$/gm, '');
    const server = apiFiles.map(rel).filter(f => !f.includes('.test.'));
    const using = (re: RegExp, allowed: string[]) => server.filter(f => re.test(code(f)) && !allowed.includes(f));
    expect(using(/supabaseSecretKey|SUPABASE_SECRET_KEY/, ['api/_lib/env.ts', 'api/_lib/supabaseAdmin.ts'])).toEqual([]);
    expect(using(/supabaseAdmin/, ['api/_lib/supabaseAdmin.ts', ...ADMIN_IMPORT_ALLOWLIST])).toEqual([]);
    expect(using(/createClient\s*\(/, ['api/_lib/supabase.ts', 'api/_lib/supabaseAdmin.ts'])).toEqual([]);
    expect(using(/process\s*\.\s*env/, ['api/_lib/env.ts'])).toEqual([]);
    // Only linkingContext builds a writer, from the verified token's user ID.
    expect(using(/brokerageWriter\s*\(/, ['api/_lib/brokerageWriter.ts', 'api/_lib/linking.ts', 'api/_lib/cron/alerts.ts'])).toEqual([]);
    // The cron's writer and store are for the configured owner, never a value from the request.
    expect(code('api/_lib/cron/alerts.ts').match(/deps\.(?:writer|store)\([^)]*\)/g)).toEqual(['deps.store(ownerId)', 'deps.writer(ownerId)']);
    expect(using(/alertStore\s*\(/, ['api/_lib/alertStore.ts', 'api/_lib/cron/alerts.ts', 'api/v1/snaptrade/sync.ts'])).toEqual([]);
    // The sync route's snapshot store is for the verified caller, never a value from the request.
    expect(code('api/v1/snaptrade/sync.ts').match(/deps\.snapshot\([^,)]*/g)).toEqual(['deps.snapshot(link.userId']);
    expect(code('api/v1/snaptrade/sync.ts').match(/alertStore\([^)]*\)/g)).toEqual(['alertStore(userId)']);
    expect(code('api/_lib/linking.ts').match(/deps\.writer\([^)]*\)/g)).toEqual(['deps.writer(userId)']);
  });

  it('the allowlist names real files', () => {
    const existing = new Set(apiFiles.map(rel));
    for (const f of ADMIN_IMPORT_ALLOWLIST) expect(existing.has(f), f).toBe(true);
  });

  it('api/ contains no SnapTrade trading calls', () => {
    const offenders = apiFiles.map(rel).filter(f => f !== THIS_FILE && TRADING_CALL.test(read(join(ROOT, f))));
    expect(offenders, 'trading endpoint referenced in api/').toEqual([]);
  });

  it('the trading pattern catches the obvious shapes', () => {
    for (const s of ['client.trading.placeOrder(', 'new TradingApi(', 'snaptrade.trading.getOrderImpact', 'placeComplexOrder(', 'const { trading } = client']) {
      expect(TRADING_CALL.test(s), s).toBe(true);
    }
    expect(TRADING_CALL.test('accountInformation.getAllAccountPositions(')).toBe(false);
  });

  it('src/ never imports api/ or server-only packages', () => {
    const offenders: string[] = [];
    // Test files aren't bundled (and the engine boundary test quotes imports).
    for (const f of srcFiles.filter(p => !/\.test\.tsx?$/.test(p))) {
      for (const s of specifiers(read(f))) {
        const intoApi = s.startsWith('.') && rel(resolve(dirname(f), s)).startsWith('api/');
        const serverPkg = SERVER_ONLY_PACKAGES.some(p => s === p || s.startsWith(p.endsWith('/') ? p : `${p}/`));
        if (intoApi || serverPkg) offenders.push(`${rel(f)} -> ${s}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('brokerageWriter uses the secret key only for its four functions', () => {
    const src = read(join(ROOT, 'api/_lib/brokerageWriter.ts'));
    expect([...src.matchAll(/\bcall\(\s*['"`](\w+)['"`]/g)].map(m => m[1]).sort())
      .toEqual(['delete_brokerage_login', 'finish_sync', 'replace_holdings', 'upsert_brokerage_data']);
    expect([...src.matchAll(/supabaseAdmin\(\)\.(\w+)/g)].map(m => m[1])).toEqual(['rpc']);
    expect(src.match(/\brpc\(/g)).toHaveLength(2); // the default, and the one call inside call()
  });

  it('the connection delete route checks ownership before the SnapTrade delete', () => {
    // Comments stripped: only code counts.
    const src = read(join(ROOT, 'api/v1/snaptrade/connections/[id].ts')).replace(/^\s*\/\/.*$/gm, '');
    const handlerBody = src.slice(src.indexOf('createDeleteConnectionHandler'));
    const check = handlerBody.indexOf('isCallersConnection(');
    const del = handlerBody.indexOf('deleteConnection(');
    expect(check).toBeGreaterThan(-1);
    expect(del).toBeGreaterThan(check);
    expect(src).toMatch(/ownsLogin\(link\.userId, id\)/);
    expect(src).toMatch(/listConnections\(\)/);
  });

  it('the sync route finishes runs only through the server writer', () => {
    const src = read(join(ROOT, 'api/v1/snaptrade/sync.ts'));
    expect(src).not.toMatch(/rpc\(\s*['"`]finish_sync/);
    expect(src.match(/\.finishSync\(/g)?.length).toBeGreaterThan(0);
    expect(src.match(/\b(\w+(?:\.\w+)?)\.finishSync\(/g)?.every(m => m.startsWith('link.writer.'))).toBe(true);
  });

  it('the health route does not touch the secret key', () => {
    const src = read(join(ROOT, 'api/v1/health.ts'));
    expect(specifiers(src).some(s => s.includes('supabaseAdmin'))).toBe(false);
    expect(src).not.toMatch(/SUPABASE_SECRET_KEY|supabaseSecretKey/);
  });
});
