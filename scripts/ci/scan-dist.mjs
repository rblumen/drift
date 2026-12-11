// CI: fail if the browser bundle (dist/) carries anything server-side
// (spec-account-linking §8: "Secrets never reach the browser").
//
// Fails on:
//   - Supabase secret keys (`sb_secret_` followed by key material; the bare prefix
//     appears in supabase-js's own key-type check, which is fine);
//   - the name of any server-only env var (only the two VITE_ names may ship);
//   - the host's build variables (`VERCEL_*`, `VITE_VERCEL_*`), which mean the
//     whole environment object was inlined;
//   - key-shaped values: JWTs (legacy service_role keys), PEM private keys,
//     TOKEN_ENC_KEYS entries, Resend keys, Sentry DSNs, long hex/base64 secrets.
//
// Usage: node scripts/ci/scan-dist.mjs [dir]   (default: dist)
// Prints file + rule only, never the matched text.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';

const dir = process.argv[2] ?? 'dist';

// Keep in sync with SERVER_ONLY_ENV_NAMES in api/_lib/env.ts, plus the M5 names.
const SERVER_ENV_NAMES = [
  'SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'DRIFT_ENV', 'RESEND_API_KEY', 'SENTRY_DSN',
  'TICKER_REF_KEY', 'TOKEN_ENC_KEYS', 'CRON_SECRET',
  'SNAPTRADE_MODE', 'SNAPTRADE_CLIENT_ID', 'SNAPTRADE_CONSUMER_KEY', 'SNAPTRADE_PERSONAL_OWNER',
];

const RULES = [
  ['supabase secret key', /sb_secret_[A-Za-z0-9_-]{16,}/],
  // Lookbehind so VITE_SUPABASE_URL doesn't match SUPABASE_URL.
  ['server env var name', new RegExp(`(?<![A-Za-z0-9_])(?:${SERVER_ENV_NAMES.join('|')})(?![A-Za-z0-9_])`)],
  // The host's build details (commit message, deployment ID, author). They get
  // in when code uses `import.meta.env` as a whole object instead of reading
  // one named value: the bundler then inlines every exposed variable.
  ['host build variable', /(?<![A-Za-z0-9_])(?:VITE_)?VERCEL_[A-Z][A-Z0-9_]*/],
  ['JWT', /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
  ['PEM private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['versioned encryption key', /\bv\d+:[A-Za-z0-9+/]{43}=/],
  ['Resend API key', /\bre_[A-Za-z0-9]{8,}_[A-Za-z0-9]{16,}/],
  ['Sentry DSN', /https:\/\/[0-9a-f]{32}@[a-z0-9.-]*sentry\.io/],
  ['64-hex secret', /(?<![0-9a-fA-F])[0-9a-f]{64}(?![0-9a-fA-F])/],
  ['32-byte base64 secret', /(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{43}=(?![A-Za-z0-9+/=])/],
];

const TEXT_EXTENSIONS = new Set(['.html', '.js', '.mjs', '.css', '.json', '.map', '.txt', '.svg', '.webmanifest', '.xml']);

function walk(d, out = []) {
  for (const name of readdirSync(d)) {
    const full = join(d, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

let files;
try {
  files = walk(dir);
} catch {
  console.error(`scan-dist: ${dir}/ not found; run the build first.`);
  process.exit(2);
}

const findings = [];
for (const file of files) {
  if (!TEXT_EXTENSIONS.has(extname(file).toLowerCase())) continue;
  const text = readFileSync(file, 'utf8');
  for (const [rule, re] of RULES) {
    if (re.test(text)) findings.push(`${relative('.', file)}: ${rule}`);
  }
}

if (findings.length > 0) {
  console.error('scan-dist: server-side material found in the browser bundle:');
  for (const f of findings) console.error(`  ${f}`);
  process.exit(1);
}
console.log(`scan-dist: ${files.length} files in ${dir}/ clean.`);
