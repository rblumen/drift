import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error: plain .mjs script, no type declarations
import { COMMANDS, parseArgs, buildQuery, pgEnv, redact, explain } from './support-read.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const UID = 'a0000000-0000-4000-8000-000000000001';
const WHY = 'sync fails for this user (support #12)';
// Synthetic connection settings; nothing here is real.
const URL_ENV = { DRIFT_SUPPORT_DB_URL: 'postgres://maint_test.projref:s3cretpass@pooler.example.test:5432/postgres', PATH: '/bin' };

describe('support-read admin script', () => {
  it('refuses to run without a reason', () => {
    expect(() => parseArgs(['overview', UID])).toThrow(/--reason is required/);
    expect(() => parseArgs(['overview', UID, '--reason', '   '])).toThrow(/--reason is required/);
    expect(() => parseArgs(['overview', UID, '--reason='])).toThrow(/--reason is required/);
    expect(() => parseArgs(['overview', UID, '--reason'])).toThrow(/needs a value/);
    expect(() => parseArgs(['overview', UID, '--reason', 'debug'])).toThrow(/at least 10/);
  });

  it('parses each command', () => {
    expect(parseArgs(['overview', UID, '--reason', WHY])).toMatchObject({ command: 'overview', id: UID, reason: WHY, tickers: false });
    expect(parseArgs(['report', '42', `--reason=${WHY}`])).toMatchObject({ command: 'report', id: '42' });
    expect(parseArgs(['activity', UID, '--reason', WHY, '--limit', '5'])).toMatchObject({ limit: 5 });
    expect(Object.keys(COMMANDS).sort()).toEqual(['activity', 'holdings', 'overview', 'portfolio', 'report']);
  });

  it('validates IDs and flags', () => {
    expect(() => parseArgs(['overview', 'not-a-uuid', '--reason', WHY])).toThrow(/UUID/);
    expect(() => parseArgs(['report', '1; drop table x', '--reason', WHY])).toThrow(/positive integer/);
    expect(() => parseArgs(['dump', UID, '--reason', WHY])).toThrow(/Unknown command/);
    expect(() => parseArgs(['overview', UID, '--reason', WHY, '--tickers'])).toThrow(/only to holdings/);
    expect(() => parseArgs(['activity', UID, '--reason', WHY, '--limit', '0'])).toThrow(/1 to 200/);
    expect(() => parseArgs(['overview', UID, '--reason', WHY, '--out', 'x.json'])).toThrow(/Unknown option/);
  });

  it('fetches tickers only with --tickers', () => {
    const plain = buildQuery(parseArgs(['holdings', UID, '--reason', WHY]));
    const withTickers = buildQuery(parseArgs(['holdings', UID, '--reason', WHY, '--tickers']));
    expect(plain.sql).toContain("support.linked_holdings(:'subject'::uuid, :'reason', false)");
    expect(withTickers.sql).toContain("support.linked_holdings(:'subject'::uuid, :'reason', true)");
  });

  it('passes the ID and reason only as psql variables', () => {
    const reason = "it's for support; drop table x";
    const q = buildQuery(parseArgs(['overview', UID, '--reason', reason]));
    expect(q.vars).toEqual({ subject: UID, reason });
    expect(q.sql).not.toContain(reason);
    expect(q.sql).not.toContain(UID);
    expect(q.sql).toMatch(/^\\set ON_ERROR_STOP on$/m);
  });

  it('builds libpq settings from DRIFT_SUPPORT_DB_URL and drops inherited PG settings', () => {
    const env = pgEnv({ ...URL_ENV, PGPASSWORD: 'inherited', PGHOST: 'elsewhere' });
    expect(env).toMatchObject({
      PGHOST: 'pooler.example.test', PGPORT: '5432', PGUSER: 'maint_test.projref',
      PGPASSWORD: 's3cretpass', PGDATABASE: 'postgres', PGSSLMODE: 'require',
    });
    expect(env.DRIFT_SUPPORT_DB_URL).toBeUndefined();
    expect(() => pgEnv({})).toThrow(/DRIFT_SUPPORT_DB_URL is not set/);
    expect(() => pgEnv({ DRIFT_SUPPORT_DB_URL: 'postgres://postgres.projref:pw@h/postgres' })).toThrow(/own maintainer login/);
  });

  it('redacts connection settings from psql errors', () => {
    const env = pgEnv(URL_ENV);
    const msg = redact('connection to server at "pooler.example.test" failed: password for user "maint_test.projref" s3cretpass', env);
    expect(msg).not.toMatch(/pooler\.example\.test|maint_test|s3cretpass/);
    expect(explain('ERROR:  reason_required')).toMatch(/reason/);
    expect(explain('ERROR:  not_a_registered_maintainer')).toMatch(/support\.maintainers/);
  });

  it('never uses the secret key, writes files, or prints the environment', () => {
    const src = readFileSync(join(HERE, 'support-read.mjs'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    expect(src).not.toMatch(/SUPABASE_SECRET_KEY|supabaseAdmin|createClient/);
    expect(src).not.toMatch(/writeFile|appendFile|createWriteStream/);
    expect(src).not.toMatch(/console\.\w+\([^)]*(childEnv|process\.env|DRIFT_SUPPORT_DB_URL)\b/);
  });

  it('documents its connection variable in .env.example without a value', () => {
    const example = readFileSync(join(HERE, '..', '..', '.env.example'), 'utf8');
    expect(example).toMatch(/^DRIFT_SUPPORT_DB_URL=$/m);
  });
});
