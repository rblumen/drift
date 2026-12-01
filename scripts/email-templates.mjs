// Push the auth email templates in supabase/templates/ to a Supabase project
// through the Management API (`PATCH /v1/projects/{ref}/config/auth`).
// Run by .github/workflows/email-templates.yml; see supabase/templates/README.md.
//
// Env:
//   SUPABASE_ACCESS_TOKEN  personal access token (never printed)
//   SUPABASE_PROJECT_REF   the project's ID
//   TARGET                 staging | production (staging subjects get "[staging] ")
//   DRY_RUN                "true" to report what would change and write nothing
//
// Output names templates and says whether each changed. It never prints the
// token, and it doesn't print template HTML (that's in the repo already).

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const API = 'https://api.supabase.com/v1';
export const TEMPLATE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'supabase', 'templates');

/** Supabase template key → file and production subject. The source of truth
 *  for subjects; the README's table mirrors it. */
export const TEMPLATES = [
  { key: 'confirmation',     file: 'confirm-signup.html',   subject: 'Confirm your Drift email' },
  { key: 'invite',           file: 'invite.html',           subject: "You're invited to Drift" },
  { key: 'magic_link',       file: 'magic-link.html',       subject: 'Your Drift sign-in link' },
  { key: 'email_change',     file: 'change-email.html',     subject: 'Confirm your new Drift email' },
  { key: 'recovery',         file: 'reset-password.html',   subject: 'Reset your Drift password' },
  { key: 'reauthentication', file: 'reauthentication.html', subject: 'Your Drift confirmation code' },
];

export const subjectField = (key) => `mailer_subjects_${key}`;
export const contentField = (key) => `mailer_templates_${key}_content`;

/** Every field this script owns, for the given target, read from `dir`.
 *  Throws if a template isn't plain ASCII (non-ASCII text gets garbled when
 *  copied; write punctuation as HTML entities). */
export function desiredConfig(target, readFile = (f) => readFileSync(join(TEMPLATE_DIR, f), 'utf8')) {
  if (target !== 'staging' && target !== 'production') throw new Error(`Unknown target: ${target}`);
  const prefix = target === 'staging' ? '[staging] ' : '';
  const out = {};
  for (const t of TEMPLATES) {
    const html = readFile(t.file);
    const bad = [...html].find((c) => c.charCodeAt(0) > 127);
    if (bad) throw new Error(`${t.file} has a non-ASCII character (U+${bad.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}); use an HTML entity`);
    out[subjectField(t.key)] = prefix + t.subject;
    out[contentField(t.key)] = html;
  }
  return out;
}

/** The fields whose live value differs from `desired`. Line endings are
 *  ignored (a Windows checkout has CRLF; what's live may not). */
export function changedFields(desired, live) {
  const norm = (v) => (typeof v === 'string' ? v.replace(/\r\n/g, '\n') : v);
  return Object.keys(desired).filter((k) => norm(desired[k]) !== norm(live?.[k]));
}

/** One line per template: which of its subject/body change. */
export function describe(changed) {
  return TEMPLATES.map((t) => {
    const parts = [];
    if (changed.includes(subjectField(t.key))) parts.push('subject');
    if (changed.includes(contentField(t.key))) parts.push('body');
    return `${t.file.padEnd(22)} ${parts.length ? `changes: ${parts.join(' + ')}` : 'up to date'}`;
  });
}

async function call(method, ref, token, body) {
  const res = await fetch(`${API}/projects/${encodeURIComponent(ref)}/config/auth`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  // Status only: an error body could echo config values.
  if (!res.ok) throw new Error(`${method} config/auth failed: HTTP ${res.status}`);
  return res.json();
}

async function main() {
  const { SUPABASE_ACCESS_TOKEN: token, SUPABASE_PROJECT_REF: ref, TARGET: target } = process.env;
  const dryRun = process.env.DRY_RUN !== 'false';
  if (!token) throw new Error('SUPABASE_ACCESS_TOKEN is not set');
  if (!ref) throw new Error('SUPABASE_PROJECT_REF is not set');

  const desired = desiredConfig(target);
  const changed = changedFields(desired, await call('GET', ref, token));
  const lines = describe(changed);
  console.log(`${target}${dryRun ? ' (dry run)' : ''}`);
  for (const l of lines) console.log(`  ${l}`);

  if (changed.length && !dryRun) {
    await call('PATCH', ref, token, Object.fromEntries(changed.map((k) => [k, desired[k]])));
    const left = changedFields(desired, await call('GET', ref, token));
    if (left.length) throw new Error(`Still different after the update: ${left.join(', ')}`);
    console.log(`Updated ${changed.length} field(s); read back and confirmed.`);
  } else if (!changed.length) {
    console.log('Nothing to change.');
  } else {
    console.log(`Dry run: ${changed.length} field(s) would change. Nothing was written.`);
  }
  return lines;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then(
    (lines) => {
      // GitHub run summary, when there is one.
      if (process.env.GITHUB_STEP_SUMMARY) {
        const s = [`### ${process.env.TARGET}${process.env.DRY_RUN !== 'false' ? ' (dry run)' : ''}`, '```', ...lines, '```', ''].join('\n');
        import('node:fs').then((fs) => fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, s));
      }
    },
    (err) => {
      console.error(`::error::${err.message}`);
      process.exitCode = 1;
    },
  );
}
