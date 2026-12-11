// CI: fail when a new migration could break the code that is already live.
//
// Production deploys from main, and rolling a deployment back does not roll
// the database back (CLAUDE.md, "Migration safety"). So every migration must
// work with the code deployed before it: add freely; drop, rename, retype or
// tighten only in a later change, once no live code depends on the old shape.
//
// This reads every migration newer than BASELINE (the last one applied before
// the rule existed) and reports statements that are destructive or tightening.
// It is a text check, not a SQL parser: it can miss things, and it cannot know
// whether live code depends on what a statement removes. A finding means
// "a person must decide", which they record in the file itself:
//
//   -- migration-safety: allow drop-column: no code has read it since #123
//
// The override names the rule and gives a reason, so it is reviewed in the PR
// with the SQL it excuses.
//
// Usage: node scripts/ci/migration-safety.mjs [dir]   (default: supabase/migrations)

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Migrations up to and including this one predate the rule and are not checked. */
export const BASELINE = '20261210130000';

const NAME = String.raw`(?:"[^"]+"|[a-z_][a-z0-9_$]*)(?:\.(?:"[^"]+"|[a-z_][a-z0-9_$]*))?`;

/** [rule, pattern, why it can break live code]. Patterns run on comment-free, lower-cased SQL. */
export const RULES = [
  ['drop-table', /\bdrop\s+table\b/, 'live code may still read or write the table'],
  ['drop-column', /\bdrop\s+column\b/, 'live code may still read or write the column'],
  ['drop-schema', /\bdrop\s+schema\b/, 'everything in the schema goes with it'],
  ['drop-view', /\bdrop\s+(?:materialized\s+)?view\b/, 'live code may still read the view'],
  ['drop-type', /\bdrop\s+type\b/, 'columns and functions may still use the type'],
  ['rename', /\brename\s+(?:to|column|constraint)\b/, 'live code still uses the old name'],
  ['alter-type', /\balter\s+column\s+\S+\s+(?:set\s+data\s+)?type\b/, 'live code may send or expect the old type'],
  ['set-not-null', /\bset\s+not\s+null\b/, "live code's writes may leave the column empty"],
  ['add-not-null-column', /\badd\s+column\s+(?:if\s+not\s+exists\s+)?\S+\s+[^,;]*\bnot\s+null\b(?![^,;]*\bdefault\b)/, "live code's inserts don't set the column"],
  ['unique', /\bcreate\s+unique\s+index\b|\badd\s+(?:constraint\s+\S+\s+)?unique\b/, "live code's writes may now collide"],
  ['add-check', /\badd\s+(?:constraint\s+\S+\s+)?check\b/, "live code's writes may fail the check"],
  ['truncate', /\btruncate\b/, 'removes data'],
  ['delete-rows', /\bdelete\s+from\b/, 'removes data'],
  ['revoke', /\brevoke\b/, 'live code may rely on the privilege'],
];

/** SQL without comments, string bodies or dollar-quoted bodies, lower-cased.
 *  Function bodies are skipped on purpose: a `delete from` inside a function
 *  runs when the function is called, not when the migration is applied. */
export function strip(sql) {
  return sql
    .replace(/\$([a-z_]*)\$[\s\S]*?\$\1\$/gi, "''")
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .toLowerCase();
}

/** Rules the file itself allows, each with its reason. A bare allow (no reason) doesn't count. */
export function overrides(sql) {
  const out = new Map();
  for (const m of sql.matchAll(/^[ \t]*--[ \t]*migration-safety:[ \t]*allow[ \t]+([a-z-]+)[ \t]*:[ \t]*(\S.*)$/gim)) {
    out.set(m[1].toLowerCase(), m[2].trim());
  }
  return out;
}

/** Functions dropped and not created again in the same migration. */
function droppedFunctions(code) {
  const created = new Set([...code.matchAll(new RegExp(String.raw`\bcreate\s+(?:or\s+replace\s+)?function\s+(${NAME})`, 'g'))].map(m => m[1]));
  return [...code.matchAll(new RegExp(String.raw`\bdrop\s+function\s+(?:if\s+exists\s+)?(${NAME})`, 'g'))]
    .map(m => m[1]).filter(name => !created.has(name));
}

/** The findings for one migration: `{ rule, why }`, minus the ones it overrides. */
export function findRisks(sql) {
  const code = strip(sql);
  const allowed = overrides(sql);
  const found = [];
  for (const [rule, pattern, why] of RULES) {
    if (pattern.test(code)) found.push({ rule, why });
  }
  if (droppedFunctions(code).length > 0) {
    found.push({ rule: 'drop-function', why: 'live code may still call the function' });
  }
  return found.filter(f => !allowed.has(f.rule));
}

/** Timestamp prefix of a migration file name, or null. */
export const stamp = file => /^(\d{14})_.+\.sql$/.exec(file)?.[1] ?? null;

/** Every finding in `dir` for migrations newer than the baseline. */
export function checkDir(dir, baseline = BASELINE) {
  const out = [];
  for (const file of readdirSync(dir).sort()) {
    const s = stamp(file);
    if (s === null || s <= baseline) continue;
    for (const risk of findRisks(readFileSync(join(dir, file), 'utf8'))) out.push({ file, ...risk });
  }
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = process.argv[2] ?? 'supabase/migrations';
  const findings = checkDir(dir);
  if (findings.length === 0) {
    console.log('migration-safety: no destructive or tightening statements in new migrations.');
  } else {
    for (const f of findings) console.error(`::error file=${dir}/${f.file}::${f.rule}: ${f.why}.`);
    console.error(
      '\nA migration must work with the code that is already live (CLAUDE.md, "Migration safety").\n' +
      'Split the change so the destructive part ships after no live code needs the old shape,\n' +
      'or, if it is safe now, say why in the file:\n' +
      '  -- migration-safety: allow <rule>: <reason>',
    );
    process.exit(1);
  }
}
