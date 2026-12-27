import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error: plain .mjs script, no type declarations
import { buildQuery, parseArgs, summarize } from './snaptrade-users.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const WHY = 'month-end cost hygiene run';

describe('snaptrade-users admin script', () => {
  it('needs a command and a reason', () => {
    expect(() => parseArgs([])).toThrow(/Missing command/);
    expect(() => parseArgs(['delete', '--reason', WHY])).toThrow(/Unknown command/);
    expect(() => parseArgs(['report'])).toThrow(/--reason is required/);
    expect(() => parseArgs(['report', '--reason', 'short'])).toThrow(/10 to 500/);
    expect(() => parseArgs(['report', '--reason', WHY, '--days', '0'])).toThrow(/1 to 3650/);
    expect(parseArgs(['prune', '--reason', WHY, '--days=90'])).toEqual({ help: false, command: 'prune', days: 90, reason: WHY });
  });

  it('passes the reason only as a psql variable', () => {
    const q = buildQuery(parseArgs(['report', '--reason', "it's for #12; drop table x"]));
    expect(q.sql).toContain("select support.snaptrade_inactive_users(60, :'reason');");
    expect(q.sql).not.toContain('drop table');
    expect(q.vars).toEqual({ reason: "it's for #12; drop table x" });
  });

  it('prune deletes nothing yet and fails while users are listed', () => {
    expect(summarize('prune', 60, [])).toMatchObject({ exitCode: 0 });
    const users = [{ user_id: 'u1', snaptrade_user_id: 's1', created_at: '2026-01-01', last_active_at: null }];
    expect(summarize('report', 60, users)).toMatchObject({ exitCode: 0 });
    const p = summarize('prune', 60, users);
    expect(p.exitCode).toBe(2);
    expect(p.lines.at(-1)).toMatch(/Nothing was deleted/);
  });

  it('never deletes at SnapTrade or uses the secret key', () => {
    const src = readFileSync(join(HERE, 'snaptrade-users.mjs'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    expect(src).not.toMatch(/snaptrade-typescript-sdk|deleteSnapTradeUser|SUPABASE_SECRET_KEY|createClient|writeFile/);
  });
});
