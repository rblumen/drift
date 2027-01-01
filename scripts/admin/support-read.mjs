// Logged maintainer read of one user's stored data (spec-account-linking D22;
// runbook-m3-setup.md "Maintainer access").
//
// Calls one of the support.* database functions, each of which writes a
// support_access_log row (who, whose data, what, why) in the same call that
// returns the data. This script adds no access of its own: it is a thin,
// careful wrapper around psql.
//
//   npm run admin:read -- overview  <user-id>      --reason "<why>"
//   npm run admin:read -- portfolio <portfolio-id> --reason "<why>"
//   npm run admin:read -- holdings  <user-id>      --reason "<why>" [--tickers]
//   npm run admin:read -- activity  <user-id>      --reason "<why>" [--limit N]
//   npm run admin:read -- report    <report-id>    --reason "<why>"
//   npm run admin:read -- snapshot  <report-id>    --reason "<why>" --out private/report-<id>.json
//
// Env (never printed):
//   DRIFT_SUPPORT_DB_URL  postgres://<your-maintainer-login>.<project-ref>:<password>@<pooler-host>:5432/postgres
//                         Your own login role, never `postgres` (runbook).
//   DRIFT_SUPPORT_PSQL    optional path to psql, if it isn't on PATH
//   TOKEN_ENC_KEYS        snapshot only: the keyring, from the password manager
//
// Output goes to stdout only, except `snapshot`: the report's portfolio snapshot
// arrives encrypted (D10), is decrypted here with TOKEN_ENC_KEYS, and is written
// to the --out file (a new file; keep it under /private/, which git ignores),
// never to stdout. It is a fixture for the app's ↑ Load button. Tickers and other
// security identifiers are fetched only with --tickers. Never paste the output
// into an issue, PR, chat, or AI tool (CLAUDE.md, D22).

import { spawn } from 'node:child_process';
import { createDecipheriv } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REPORT_ID = /^[1-9][0-9]{0,18}$/;

/** command → database function, its subject argument, and the flags it takes. */
export const COMMANDS = {
  overview:  { fn: 'support.user_overview',   subject: 'uuid',   flags: [] },
  portfolio: { fn: 'support.portfolio_state', subject: 'uuid',   flags: [] },
  holdings:  { fn: 'support.linked_holdings', subject: 'uuid',   flags: ['tickers'] },
  activity:  { fn: 'support.sync_activity',   subject: 'uuid',   flags: ['limit'] },
  report:    { fn: 'support.problem_report',  subject: 'bigint', flags: [] },
  snapshot:  { fn: 'support.problem_report_snapshot', subject: 'bigint', flags: ['out'] },
};

export const USAGE = `Usage: npm run admin:read -- <command> <id> --reason "<why>" [options]

Commands:
  overview  <user-id>       profile, households, counts (no holdings)
  portfolio <portfolio-id>  one portfolio's stored state
  holdings  <user-id>       linked accounts and holdings; add --tickers for security identifiers
  activity  <user-id>       recent sync runs and events; --limit N (default 20, max 200)
  report    <report-id>     one problem report (not the encrypted snapshot)
  snapshot  <report-id>     the report's portfolio snapshot, decrypted locally into --out <file>
                            (needs TOKEN_ENC_KEYS; never printed)

--reason is required (at least 10 characters, no financial data) and is logged.
Every call writes a support_access_log row. Connection: DRIFT_SUPPORT_DB_URL.`;

/** Parse argv (after `node script`). Throws an Error with a user-facing message. */
export function parseArgs(argv) {
  const positional = [];
  const opts = { reason: undefined, tickers: false, limit: undefined, out: undefined, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [flag, inline] = arg.startsWith('--') ? arg.split(/=(.*)/s, 2) : [arg, undefined];
    const value = () => {
      if (inline !== undefined) return inline;
      const next = argv[++i];
      if (next === undefined || next.startsWith('--')) throw new Error(`${flag} needs a value`);
      return next;
    };
    if (flag === '--reason') opts.reason = value();
    else if (flag === '--tickers') opts.tickers = true;
    else if (flag === '--limit') opts.limit = value();
    else if (flag === '--out') opts.out = value();
    else if (flag === '--help' || flag === '-h') opts.help = true;
    else if (flag.startsWith('-')) throw new Error(`Unknown option ${flag}`);
    else positional.push(arg);
  }
  if (opts.help) return { help: true };

  const [command, id, ...extra] = positional;
  const spec = COMMANDS[command];
  if (!spec) throw new Error(command ? `Unknown command ${command}` : 'Missing command');
  if (extra.length) throw new Error(`Unexpected argument ${extra[0]}`);
  if (!id) throw new Error(`Missing ${spec.subject === 'uuid' ? 'ID' : 'report ID'}`);
  if (spec.subject === 'uuid' && !UUID.test(id)) throw new Error('The ID must be a UUID');
  if (spec.subject === 'bigint' && !REPORT_ID.test(id)) throw new Error('The report ID must be a positive integer');

  const reason = (opts.reason ?? '').trim();
  if (!reason) throw new Error('--reason is required: say why you need this data (it is logged)');
  if (reason.length < 10) throw new Error('--reason must be at least 10 characters');
  if (reason.length > 500) throw new Error('--reason must be at most 500 characters');

  if (opts.tickers && !spec.flags.includes('tickers')) throw new Error('--tickers applies only to holdings');
  if (opts.limit !== undefined && !spec.flags.includes('limit')) throw new Error('--limit applies only to activity');
  if (opts.out !== undefined && !spec.flags.includes('out')) throw new Error('--out applies only to snapshot');
  if (spec.flags.includes('out') && !opts.out) throw new Error('--out <file> is required: the snapshot is written to a file, never printed');
  let limit = 20;
  if (opts.limit !== undefined) {
    if (!/^[0-9]+$/.test(opts.limit) || +opts.limit < 1 || +opts.limit > 200) {
      throw new Error('--limit must be an integer from 1 to 200');
    }
    limit = +opts.limit;
  }
  return { help: false, command, id, reason, tickers: opts.tickers, limit, out: opts.out };
}

/** The psql script and its variables. Values reach SQL only as psql
 *  variables (:'name' quotes them as literals), never by string building. */
export function buildQuery({ command, id, reason, tickers, limit }) {
  const spec = COMMANDS[command];
  const args = [`:'subject'::${spec.subject}`, `:'reason'`];
  if (command === 'holdings') args.push(tickers ? 'true' : 'false');
  if (command === 'activity') args.push(`${limit}`);
  const sql = [
    '\\set ON_ERROR_STOP on',
    '\\set AUTOCOMMIT on',
    `select ${spec.fn}(${args.join(', ')});`,
    '',
  ].join('\n');
  return { sql, vars: { subject: id, reason } };
}

/** libpq settings for the psql child, from DRIFT_SUPPORT_DB_URL. */
export function pgEnv(env) {
  const raw = env.DRIFT_SUPPORT_DB_URL;
  if (!raw) throw new Error('DRIFT_SUPPORT_DB_URL is not set (see runbook-m3-setup.md, "Maintainer access")');
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('DRIFT_SUPPORT_DB_URL is not a valid URL');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error('DRIFT_SUPPORT_DB_URL must start with postgres://');
  }
  const user = decodeURIComponent(url.username);
  if (!user) throw new Error('DRIFT_SUPPORT_DB_URL has no user');
  if (/^(postgres|supabase_admin|service_role|authenticator)(\.|$)/.test(user)) {
    throw new Error('Use your own maintainer login, not a shared role (the database refuses it too)');
  }
  const child = Object.fromEntries(
    Object.entries(env).filter(([k]) => !k.startsWith('PG') && k !== 'DRIFT_SUPPORT_DB_URL' && k !== 'TOKEN_ENC_KEYS'),
  );
  Object.assign(child, {
    PGHOST: url.hostname,
    PGPORT: url.port || '5432',
    PGUSER: user,
    PGDATABASE: decodeURIComponent(url.pathname.replace(/^\//, '')) || 'postgres',
    PGSSLMODE: url.searchParams.get('sslmode') || 'require',
    PGCONNECT_TIMEOUT: '15',
    PGAPPNAME: 'drift-support-read',
    PGCLIENTENCODING: 'UTF8',
  });
  if (url.password) child.PGPASSWORD = decodeURIComponent(url.password);
  return child;
}

/** Remove connection settings from text before it is shown (psql errors name
 *  the host and user). */
export function redact(text, childEnv) {
  let out = String(text);
  for (const k of ['PGPASSWORD', 'PGHOST', 'PGUSER']) {
    const v = childEnv[k];
    if (v && v.length >= 3) out = out.split(v).join(`<${k}>`);
  }
  return out.replace(/postgres(?:ql)?:\/\/\S+/g, '<url>');
}

/** Friendly text for the errors the support functions raise. */
export function explain(stderr) {
  if (/reason_required/.test(stderr)) return 'The database refused the call: a reason of 10 to 500 characters is required.';
  if (/not_a_registered_maintainer/.test(stderr)) return 'The database refused the call: this login is not registered in support.maintainers (runbook).';
  if (/permission denied for (schema|function) support/.test(stderr)) return 'The database refused the call: this login is not a member of drift_support (runbook).';
  return null;
}

/** Decrypts a D10 value (`v<n>:` + base64(iv ‖ ciphertext ‖ tag), AES-256-GCM,
 *  AAD = context), as api/_lib/crypto.ts writes it. Errors name no key or data. */
export function decryptValue(payload, context, keyringRaw) {
  if (!keyringRaw) throw new Error('TOKEN_ENC_KEYS is not set (copy it from the password manager for this run)');
  const keys = new Map();
  for (const part of keyringRaw.split(',').map(p => p.trim()).filter(Boolean)) {
    const m = /^v([1-9]\d{0,5}):([A-Za-z0-9+/]+={0,2})$/.exec(part);
    const key = m ? Buffer.from(m[2], 'base64') : null;
    if (!m || key.length !== 32) throw new Error('TOKEN_ENC_KEYS is malformed');
    keys.set(Number(m[1]), key);
  }
  const m = /^v([1-9]\d{0,5}):([A-Za-z0-9+/]+={0,2})$/.exec(String(payload));
  if (!m) throw new Error('The snapshot is not keyring ciphertext');
  const key = keys.get(Number(m[1]));
  if (!key) throw new Error(`TOKEN_ENC_KEYS has no key v${m[1]}`);
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length < 28) throw new Error('The snapshot is too short');
  try {
    const d = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12), { authTagLength: 16 });
    d.setAAD(Buffer.from(context, 'utf8'));
    d.setAuthTag(buf.subarray(buf.length - 16));
    return Buffer.concat([d.update(buf.subarray(12, buf.length - 16)), d.final()]).toString('utf8');
  } catch {
    throw new Error('The snapshot did not decrypt (wrong key or tampered data)');
  }
}

/** Writes the decrypted snapshot to a new file. Returns a summary without contents. */
export function writeSnapshot(result, out, keyringRaw, write = writeFileSync) {
  if (!result || typeof result !== 'object') return 'No such report (the read was still logged).';
  if (!result.snapshot_enc) return `Report #${result.report_id} has no snapshot (the read was still logged).`;
  const plain = decryptValue(result.snapshot_enc, `support_reports:${result.user_id}`, keyringRaw);
  const state = JSON.parse(plain);
  write(out, JSON.stringify(state, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  return `Wrote report #${result.report_id}'s snapshot to ${out} (${state.accounts?.length ?? 0} accounts). Load it with ↑ Load.`;
}

export function runPsql(query, childEnv) {
  const psql = childEnv.DRIFT_SUPPORT_PSQL || 'psql';
  const vars = Object.entries(query.vars).flatMap(([k, v]) => ['-v', `${k}=${v}`]);
  // -X: no psqlrc; -w: never prompt; -A -t -q: the bare result; -f -: script from stdin.
  const args = ['-X', '-w', '-A', '-t', '-q', ...vars, '-f', '-'];
  return new Promise((resolve, reject) => {
    const child = spawn(psql, args, { env: childEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => reject(new Error(
      e.code === 'ENOENT' ? 'psql not found: install the PostgreSQL client or set DRIFT_SUPPORT_PSQL' : `psql failed to start (${e.code})`,
    )));
    child.on('close', (code) => resolve({ code, out, err }));
    child.stdin.end(query.sql);
  });
}

async function main(argv, env) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(USAGE);
    return;
  }
  const childEnv = pgEnv(env);
  const { code, out, err } = await runPsql(buildQuery(args), childEnv);
  if (code !== 0) {
    throw new Error(explain(err) ?? `psql exited with ${code}: ${redact(err, childEnv).trim()}`);
  }
  const text = out.trim();
  if (args.command === 'snapshot') {
    console.error(writeSnapshot(text ? JSON.parse(text) : null, args.out, env.TOKEN_ENC_KEYS));
    console.error('Keep the file under /private/. Never attach it to an issue, PR, chat, or AI tool.');
    return;
  }
  console.error(`Read logged (${args.command}${args.tickers ? ' with tickers' : ''}). ` +
    'Do not paste this output into an issue, PR, chat, or AI tool.');
  console.log(text ? JSON.stringify(JSON.parse(text), null, 2) : 'null (no such record; the read was still logged)');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2), process.env).catch((e) => {
    console.error(e.message);
    if (/required|Missing|Unknown|must|needs|applies/.test(e.message) && !/TOKEN_ENC_KEYS/.test(e.message)) console.error(`\n${USAGE}`);
    process.exitCode = 1;
  });
}
