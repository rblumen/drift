// The migration safety check (CLAUDE.md, "Migration safety"). Synthetic SQL only.
import { describe, expect, it } from 'vitest';
import { readdirSync } from 'node:fs';
// @ts-expect-error: plain .mjs script, no type declarations
import { BASELINE, RULES, checkDir, findRisks, overrides, stamp, strip } from './migration-safety.mjs';

const rules = (sql: string): string[] => findRisks(sql).map((f: { rule: string }) => f.rule);

describe('migration safety', () => {
  it('lets additive changes through', () => {
    expect(rules(`
      create table public.notes (id uuid primary key, body text not null);
      alter table public.alert_checks add column last_failure_notified_at timestamptz;
      alter table public.notes add column kind text not null default 'plain';
      create index notes_kind_idx on public.notes (kind);
      create or replace function public.touch() returns void language sql as $$ select 1 $$;
      grant select on public.notes to authenticated;
      create policy notes_select on public.notes for select to authenticated using (true);
    `)).toEqual([]);
  });

  it.each([
    ['drop-table', 'drop table public.notes;'],
    ['drop-column', 'alter table public.notes drop column body;'],
    ['drop-schema', 'drop schema old cascade;'],
    ['drop-view', 'drop materialized view public.totals;'],
    ['drop-type', 'drop type public.mood;'],
    ['rename', 'alter table public.notes rename column body to text;'],
    ['rename', 'alter table public.notes rename to memos;'],
    ['alter-type', 'alter table public.notes alter column body type varchar(10);'],
    ['alter-type', 'alter table public.notes alter column body set data type jsonb using body::jsonb;'],
    ['set-not-null', 'alter table public.notes alter column body set not null;'],
    ['add-not-null-column', 'alter table public.notes add column kind text not null;'],
    ['unique', 'create unique index notes_body_key on public.notes (body);'],
    ['unique', 'alter table public.notes add constraint notes_body_key unique (body);'],
    ['add-check', 'alter table public.notes add constraint body_len check (length(body) < 100);'],
    ['truncate', 'truncate public.notes;'],
    ['delete-rows', "delete from public.notes where kind = 'old';"],
    ['revoke', 'revoke update on public.notes from authenticated;'],
    ['drop-function', 'drop function if exists public.finish_sync(bigint);'],
  ])('flags %s', (rule, sql) => {
    expect(rules(sql)).toContain(rule);
  });

  it('is not fooled by case, comments, strings or function bodies', () => {
    expect(rules('ALTER TABLE public.notes DROP COLUMN body;')).toEqual(['drop-column']);
    expect(rules(`
      -- we used to drop table here
      /* truncate public.notes */
      comment on table public.notes is 'never drop column body';
      create function public.prune() returns void language plpgsql as $fn$
      begin delete from public.notes where false; end $fn$;
    `)).toEqual([]);
  });

  it('a function dropped and created again in the same migration is a replacement', () => {
    expect(rules(`
      drop function public.begin_sync(text);
      create function public.begin_sync(p_trigger text, p_portfolio uuid) returns jsonb language sql as $$ select '{}'::jsonb $$;
    `)).toEqual([]);
  });

  it('an override needs the rule name and a reason, and excuses only that rule', () => {
    const sql = `
      -- migration-safety: allow drop-column: nothing has read notes.body since #123
      alter table public.notes drop column body;
      truncate public.scratch;
    `;
    expect(overrides(sql).get('drop-column')).toBe('nothing has read notes.body since #123');
    expect(rules(sql)).toEqual(['truncate']);
    expect(rules('-- migration-safety: allow drop-column:\nalter table t drop column c;')).toEqual(['drop-column']);
    expect(rules('-- migration-safety: allow drop-column\nalter table t drop column c;')).toEqual(['drop-column']);
  });

  it('strip removes what must not be matched', () => {
    expect(strip("select 'drop table x'; -- rename to y")).not.toMatch(/drop table|rename/);
  });

  it('every rule says why', () => {
    for (const [rule, pattern, why] of RULES) {
      expect(rule).toMatch(/^[a-z-]+$/);
      expect(pattern).toBeInstanceOf(RegExp);
      expect(why.length).toBeGreaterThan(10);
    }
  });
});

describe("this repo's migrations", () => {
  const DIR = 'supabase/migrations';

  it('the baseline is a real migration, and every file has a timestamp', () => {
    const files = readdirSync(DIR).filter(f => f.endsWith('.sql'));
    expect(files.map(stamp)).not.toContain(null);
    expect(files.map(stamp)).toContain(BASELINE);
  });

  it('none newer than the baseline is destructive or tightening without a stated reason', () => {
    expect(checkDir(DIR)).toEqual([]);
  });

  it('would have asked about the one-alert-per-portfolio index', () => {
    // The baseline itself: a unique index. Safe then only because no released code wrote alerts.
    expect(checkDir(DIR, '20261210120000').map((f: { rule: string }) => f.rule)).toEqual(['unique']);
  });
});
