// SnapTrade cost hygiene (spec-account-linking §8 "Cost hygiene", §6.4, D22).
//
// In Commercial mode (M9), every registered SnapTrade user is billed until it is
// deleted, so users inactive for 60+ days should be deleted (with notice) before
// month-end. This script reports them, through the logged support function
// support.snaptrade_inactive_users (one support_access_log row per run).
//
//   npm run admin:snaptrade-users -- report [--days 60] --reason "<why>"
//   npm run admin:snaptrade-users -- prune  [--days 60] --reason "<why>"
//
// Personal-key mode (alpha and beta, §6.4): the key itself is the SnapTrade user,
// there are no per-user SnapTrade users and `snaptrade_users` is empty, so the
// report is empty and prune has nothing to do.
//
// prune deletes nothing yet. Deleting a Commercial-mode SnapTrade user needs the
// Commercial keys and the notice email, both built with Commercial mode in M9
// (#286). Until then prune lists what it would delete and exits non-zero if
// that list isn't empty, so a month-end run can't silently skip real users.
//
// Env (never printed): DRIFT_SUPPORT_DB_URL (your own maintainer login, as for
// admin:read), DRIFT_SUPPORT_PSQL (optional). Output: IDs and dates only.

import { fileURLToPath } from 'node:url';
import { explain, pgEnv, redact, runPsql } from './support-read.mjs';

export const USAGE = `Usage: npm run admin:snaptrade-users -- <report|prune> [--days N] --reason "<why>"

  report   SnapTrade users with no activity for N days (default 60). Logged.
  prune    The same list; deleting them is built with Commercial mode (M9, #286).
           In Personal-key mode there is nothing to prune.

--reason is required (10 to 500 characters, no financial data) and is logged.`;

export function parseArgs(argv) {
  const out = { command: undefined, days: 60, reason: undefined, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [flag, inline] = arg.startsWith('--') ? arg.split(/=(.*)/s, 2) : [arg, undefined];
    const value = () => {
      if (inline !== undefined) return inline;
      const next = argv[++i];
      if (next === undefined || next.startsWith('--')) throw new Error(`${flag} needs a value`);
      return next;
    };
    if (flag === '--reason') out.reason = value();
    else if (flag === '--days') {
      const v = value();
      if (!/^[0-9]+$/.test(v) || +v < 1 || +v > 3650) throw new Error('--days must be an integer from 1 to 3650');
      out.days = +v;
    } else if (flag === '--help' || flag === '-h') out.help = true;
    else if (flag.startsWith('-')) throw new Error(`Unknown option ${flag}`);
    else if (out.command === undefined) out.command = arg;
    else throw new Error(`Unexpected argument ${arg}`);
  }
  if (out.help) return { help: true };
  if (out.command !== 'report' && out.command !== 'prune') {
    throw new Error(out.command ? `Unknown command ${out.command}` : 'Missing command');
  }
  const reason = (out.reason ?? '').trim();
  if (!reason) throw new Error('--reason is required: say why you need this data (it is logged)');
  if (reason.length < 10 || reason.length > 500) throw new Error('--reason must be 10 to 500 characters');
  return { help: false, command: out.command, days: out.days, reason };
}

export function buildQuery({ days, reason }) {
  return {
    sql: ['\\set ON_ERROR_STOP on', '\\set AUTOCOMMIT on', `select support.snaptrade_inactive_users(${days}, :'reason');`, ''].join('\n'),
    vars: { reason },
  };
}

/** The report's lines and the exit code: prune fails while anything is listed. */
export function summarize(command, days, users) {
  const lines = users.map(u =>
    `${u.user_id}  snaptrade:${u.snaptrade_user_id}  last active ${u.last_active_at ?? 'never'}  created ${u.created_at}`);
  if (users.length === 0) {
    return {
      lines: [`No SnapTrade users inactive for ${days}+ days. (Personal-key mode always has none: §6.4.)`],
      exitCode: 0,
    };
  }
  if (command === 'report') return { lines: [`${users.length} SnapTrade users inactive for ${days}+ days:`, ...lines], exitCode: 0 };
  return {
    lines: [
      `${users.length} SnapTrade users would be deleted (inactive ${days}+ days):`,
      ...lines,
      'Nothing was deleted: deleting Commercial-mode SnapTrade users, with notice, is built with Commercial mode (M9, #286).',
    ],
    exitCode: 2,
  };
}

async function main(argv, env) {
  const args = parseArgs(argv);
  if (args.help) { console.log(USAGE); return; }
  const childEnv = pgEnv(env);
  const { code, out, err } = await runPsql(buildQuery(args), childEnv);
  if (code !== 0) throw new Error(explain(err) ?? `psql exited with ${code}: ${redact(err, childEnv).trim()}`);
  const users = JSON.parse(out.trim() || '[]');
  const { lines, exitCode } = summarize(args.command, args.days, users);
  console.error('Read logged (snaptrade_inactive_users).');
  for (const l of lines) console.log(l);
  process.exitCode = exitCode;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2), process.env).catch(e => {
    console.error(e.message);
    if (/required|Missing|Unknown|must|needs/.test(e.message)) console.error(`\n${USAGE}`);
    process.exitCode = 1;
  });
}
