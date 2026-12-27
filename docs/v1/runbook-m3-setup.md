# Runbook: M3 vendor setup

**For:** you (👤), the setup tasks in
[build plan](build-plan-account-linking.md) §3, rows 5–10 and 16a–16b ·
**Implements:** spec D11–D13, D17–D19, D21, D22 (§9), §7, §8 · **Cost:** $0 (every vendor
here is on a free tier)

Work top to bottom: later steps need values from earlier ones. Each step ends
with a **Check** you can confirm on your own.

Ground rules for the whole runbook:
- **Log in as the project Gmail** for every vendor. Turn on 2FA wherever it's
  offered and save recovery codes in the Drift vault in Bitwarden.
- **Secrets go only to Bitwarden and the vendor or Vercel dashboard.** They
  never go into the repo, an issue, a PR, a terminal transcript you share, or chat (with
  Claude included). The key-generation commands below copy to the clipboard
  instead of printing.
- **Staging and production never share a secret.** Each gets its own value.
- Dashboard menus move around. If a setting isn't where it says, search the
  vendor's docs for the setting name in **bold**.

Env var names here are the plan of record. The M3 scaffolding PR reads exactly
these names; if it needs to change one, it updates this file.

---

## 0. Before you start

| Need | Notes |
|---|---|
| Bitwarden Drift vault | One folder per vendor: Supabase, Resend, Sentry, Vercel, GitHub, Keys. In each: **one login item** for the vendor account (sign-in, 2FA recovery codes), plus **one Secure Note per environment** (for example "Supabase: drift-staging") holding that environment's values as custom fields **named after the env var they fill** (`SUPABASE_SECRET_KEY`, …), with secrets as Hidden fields |
| Cloudflare | `bayleaflabs.com` already registered, DNS on Cloudflare (M0a) |
| Vercel | The existing Drift project, still on Hobby. Pro comes at M7 (checklist 13) |
| Node 20+ | To run the key-generation commands in §6 |

---

## 1. Supabase: two projects (checklist 5)

### 1.1 Organization and projects
1. Create (or reuse) a Supabase organization on the **Free** plan, owned by the
   project Gmail. Turn on **MFA** for your Supabase user.
2. Create two projects in that org:

   | Setting | `drift-staging` | `drift-prod` |
   |---|---|---|
   | Region | **East US (North Virginia)** | **East US (North Virginia)** |
   | Database password | Generate it, save it in Bitwarden | Generate it, save it in Bitwarden |
   | Data API | On | On |
   | **Automatically grant API access to new tables** | **Off** | **Off** |
   | **Automatically enable RLS on new tables** | **On** | **On** |

   The region must match the Vercel function region (`iad1`, §5.3), per spec §6.2.
   With automatic grants off, a table is unreachable through the Data API until
   a migration grants access, so the M3 migrations grant explicitly (only to
   `authenticated`, only on user-readable tables; server-only tables get none).
   Automatic RLS is a backstop; the migrations enable RLS on every table anyway.
3. Note each project's **Project URL** (`https://<project-id>.supabase.co`) and
   **Project ID** in Bitwarden. These aren't secrets, but keep them together.
   The Project ID is fixed (the Supabase CLI calls it the "project ref"); only
   the display name can change. A branded API domain is a paid add-on and
   isn't needed: auth emails link to `drift.bayleaflabs.com`.
   Use **two projects, not Supabase branching**: branching needs Pro, and
   separate projects keep production's keys, users, and settings fully apart (D19).

> The free plan allows two active projects (exactly these two) and **pauses a
> project after 7 days with no activity**. The **Keep databases awake** GitHub
> workflow calls `health_ping()` on both projects daily (Vercel's `/health`
> cron runs only on production deployments, never on previews). If a project
> pauses anyway, restore it from the dashboard.

### 1.2 API keys (D17), in each project
**Project Settings → API Keys:**
1. Create a **publishable key** (`sb_publishable_…`), for the browser.
2. Create a **secret key** (`sb_secret_…`) named `vercel-functions`, for the server.
3. Leave the legacy `anon` / `service_role` keys alone for now. After M4 ships
   and nothing uses them, **disable the legacy keys**. Drift never uses them.

### 1.3 JWT signing keys (D17), in each project
API keys say *which app* is calling. JWT signing keys sign each signed-in
user's session token, which RLS and `api/` trust. Asymmetric keys mean only
Supabase can sign, anyone can verify, and the key can rotate.

**Project Settings → JWT Keys:**
1. Look at the **current key**. New projects start on **ECC (P-256)**. If so,
   there's nothing to change, and **don't** create a standby key (that's only
   for a later rotation).
2. Only if the current key is the **legacy HS256 shared secret**: click
   **Migrate JWT secret**, then **Rotate keys** so the ECC key becomes current.
3. Leave any legacy secret in place for now. Revoking it also breaks the
   legacy `anon`/`service_role` API keys, so do both together, after M4 (§1.2).
4. **Check:** `https://<project-id>.supabase.co/auth/v1/.well-known/jwks.json`
   lists a key with `"kty":"EC"` and `"crv":"P-256"`. If a browser shows 404,
   try PowerShell (`Invoke-RestMethod "<url>"`); if that asks for an API key,
   add `-Headers @{ apikey = "<publishable key>" }`. The endpoint is cached for
   up to about 20 minutes, so a brand-new project may need a short wait.
   Nothing from this step goes into Bitwarden or Vercel.

### 1.4 Auth settings, in each project
**Authentication → Sign In / Providers:**

| Setting | Value | Why |
|---|---|---|
| **Allow new users to sign up** | **Off** | Invite-only until Gate 2 (D6) |
| **Email** provider | On | Password + magic link (D5) |
| **Confirm email** | On | |
| **Secure email change** | On | Confirms both the old and the new address |
| **Secure password change** | On | |
| Minimum password length | 10 | |
| **Leaked password protection** | On if your plan offers it (it's a Pro feature); skip otherwise | |
| Phone, OAuth, anonymous sign-ins | Off | |
| **Email OTP Expiration** (Email provider settings) | **3600** seconds (the default) | Every auth email says links and codes expire in 1 hour. If you change this, change the templates too |

**Authentication → Multi-Factor:** **TOTP** enabled (opt-in, D5). Other factors off.

**Authentication → URL Configuration:**

| Setting | `drift-staging` | `drift-prod` |
|---|---|---|
| **Site URL** | `http://localhost:5173` | `https://drift.bayleaflabs.com` |
| **Redirect URLs** | `http://localhost:5173/**`, `https://*-<your-vercel-team-slug>.vercel.app`, and `https://*-<your-vercel-team-slug>.vercel.app/**` | `https://drift.bayleaflabs.com/**` only |

Preview URLs are allowed in staging only (D19). Production never accepts a
`vercel.app` or `localhost` redirect.
The sign-in page asks for emailed links to come back to its own origin, with
no path, which is why the preview pattern appears both bare and with `/**`
(M4, `supabase/templates/README.md`).

**Authentication → Sessions:** leave the defaults. Auth cookies and storage are
scoped to `drift.bayleaflabs.com` by the client code, not here (D13).

### 1.5 Data API exposure, in each project
**Project Settings → Data API → Exposed schemas:** `public` only. Remove
`graphql_public` (Drift doesn't use GraphQL; optionally disable the `pg_graphql`
extension under Database → Extensions). The `private` schema (where
`private.household_role` lives) must **not** be exposed.

### 1.6 Database connection string (for the migration workflow, §7)
The **Connect** button is in the project's **top bar**, not the sidebar.
Choose **Connection String**, then Method **Session pooler**: the free plan's
direct connection is IPv6-only, which GitHub Actions runners can't reach, and
the transaction pooler doesn't suit migrations. Copy the URI, replace
`[YOUR-PASSWORD]`, and save it as `SUPABASE_DB_URL` in the project's Bitwarden
note. If the password contains `@ : / # ? %`, the URI breaks: reset the
password to letters and digits (**Database → Settings → Reset database
password** in the sidebar, or **Reset database password** in the Connect
dialog). Pooler logins can fail for a few minutes after a reset. It goes into GitHub in §7 and nowhere else.

**Check (Supabase):** both projects exist in East US, signups are off, the JWKS URL
returns an EC key, and production's redirect list has only the `drift.` URL.

---

## 2. Resend: transactional email (checklist 6)

1. Create a Resend account with the project Gmail and turn on 2FA.
2. **Domains → Add domain:** `mail.bayleaflabs.com`, region **us-east-1**.
   The domain is created right away as *pending*, and its page **already lists
   every record, DKIM key included** (a DKIM TXT at `resend._domainkey.mail`
   and two CNAMEs, `send.mail` and `rsend.mail`, for sending). Verification only
   checks that they're published, so the order is: add the domain → copy the
   records into Cloudflare (§4.1) → **Verify DNS records** in Resend (the ▶
   button) → custom SMTP (step 5). Don't skip the verify click: until it runs
   the domain says *Not started*, and every email fails with `550 The
   mail.bayleaflabs.com domain is not verified`.
   One domain serves both environments: Resend has no staging/production
   split, so the DNS is set up once. Adding the records by hand is preferred
   over Resend's automatic Cloudflare setup, which needs access to your
   Cloudflare account.
3. On the domain's settings: **Click tracking off, Open tracking off** (D11).
4. **API Keys → Create:** two keys, each **Sending access**, restricted to
   `mail.bayleaflabs.com`:
   - `drift-staging-smtp-and-api`
   - `drift-prod-smtp-and-api`

   Save both in Bitwarden. Each serves as both the SMTP password (§2.5) and
   `RESEND_API_KEY` (§6) for its environment.
5. Once the domain verifies (after §4), in **each Supabase project →
   Authentication → Emails → SMTP Settings → Enable custom SMTP**:

   | Field | Value |
   |---|---|
   | Sender email | `no-reply@mail.bayleaflabs.com` |
   | Sender name | `Drift` in production; `Drift (staging)` in staging |
   | Host | `smtp.resend.com` |
   | Port | `465` |
   | Username | `resend` |
   | Password | that environment's Resend key |

6. **Authentication → Rate Limits:** after custom SMTP is on, set **emails sent
   per hour** to `30`, or leave it if it already shows 30. The cap covers every
   auth email (magic links, invites, resets, confirmations); past it, requests
   fail instead of sending. It protects Resend's free tier (100/day,
   3,000/month) from a flood of "forgot password" requests. Spec §7 asks you to
   confirm this in M3; revisit at Gate 2, when public signup opens.

`news.bayleaflabs.com` (announcements) waits until M7 (checklist 15).

**Check (Resend):** after §4, the domain shows **Verified** and both Supabase projects
show custom SMTP enabled.

---

## 3. Sentry: server errors (checklist 8)

1. Create a Sentry account (Developer plan, free) with the project Gmail; turn
   on 2FA. Organization data region: **US**.
2. **Create project:** platform **Node.js**, name `drift-api`. One project for both
   environments; events carry an `environment` tag (`staging` / `production`).
3. **Project Settings → Security & Privacy:**

   | Setting | Value |
   |---|---|
   | **Data Scrubber** | On |
   | **Use Default Scrubbers** | On |
   | **Prevent Storing of IP Addresses** | On |
   | **Additional sensitive fields** | `ticker`, `symbol`, `market_value`, `units`, `balance`, `cost_basis`, `account_name`, `email` |

   This backs up the code-side `beforeSend` (D21). It doesn't replace it.
4. **Alerts:** keep the default "new issue" email alert to the project Gmail.
5. Copy the **DSN** (Project Settings → Client Keys). It's low-sensitivity, but
   it still goes in env vars, not the repo.
6. **Skip Sentry's "agent handoff" / CLI setup prompt.** It pipes an install
   script into your shell, then runs setup that would likely add Sentry's
   browser SDK, which guest mode and D21 forbid. The server SDK arrives as an
   npm dependency in the M3 `api/` PR. Leave the **GitHub integration** off for
   now. After M3, connect it for the `drift` repo only, for stack-trace links and
   suspect commits, with automatic issue creation and AI-fix PRs off (issues
   in a public repo must never carry event data).

**Check (Sentry):** the project exists and the scrubbing settings are saved. The first real
event arrives when the M3 `/health` scaffolding deploys.

---

## 4. Cloudflare: DNS and Email Routing (checklist 7)

### 4.1 Records
**Cloudflare → bayleaflabs.com → DNS → Records.** Every record is **DNS only**
(grey cloud). Copy exact values from the vendor dashboards where noted.

| Type | Name | Value | Source |
|---|---|---|---|
| CNAME | `drift` | Target shown by Vercel **after** you add the domain there (do §5.2 first), e.g. `….vercel-dns-0xx.com` | Vercel |
| TXT | `resend._domainkey.mail` | `p=MIGf…` (long DKIM key) | Resend |
| CNAME | `send.mail` | `send.forge.rmta.net` | Resend |
| CNAME | `rsend.mail` | `rsend.forge.rmta.net` | Resend |
| TXT | `_dmarc` | From **Cloudflare → Email → DMARC Management** (see below) | Cloudflare |
| MX / TXT | `@` | Added automatically by Email Routing (§4.2) | Cloudflare |

If Resend's dashboard shows different values from this table, **use Resend's**.
The table shows the expected shape, not the authority. Resend used to ask for
an MX and an SPF TXT at `send.mail` instead of the CNAMEs (changed by
2026-11-30); a CNAME can't share a name with other records, so delete those
two before adding the `send.mail` CNAME. The CNAMEs must stay **DNS only**: a
proxied (orange-cloud) record fails verification. Enter names relative to
the domain (`send.mail`, not `send.mail.bayleaflabs.com`); Cloudflare adds the
rest.

**DMARC:** enable **DMARC Management** (free; find it with the dashboard's
search bar, "DMARC"). It creates the `_dmarc` record
with a Cloudflare reporting address. Make sure the policy reads
`v=DMARC1; p=none; rua=mailto:<cloudflare address>` (spec §7: start at `p=none`
with reports). It applies to `mail.` and `news.` as subdomains. Tighten to
`p=quarantine` after a few weeks of clean reports (a later task, not M3).

### 4.2 Email Routing: `support@` (D12)
Cloudflare moved Email Routing under **Email Service** in late 2026:
1. Account sidebar: **Compute → Email Service → Email Routing → Onboard
   Domain**, choose `bayleaflabs.com`, review, **Done**. Cloudflare adds its own
   MX, SPF, and DKIM records at the apex (they don't clash with Resend's under
   `mail.`).
2. **Destination Addresses:** add the project Gmail, then click **Verify email
   address** in the message it receives. Rules stay inactive until then.
3. Domain → **Routing Rules → Create routing rule:** address `support`, action
   **Send to an email**, destination the project Gmail, **Save**.
4. Leave the **Catch-all rule** off.
5. Wait for the domain's status to change from **Syncing** to active. While it
   says Syncing, every address bounces with `550 5.1.1 Address does not exist`.
   That's expected, not a misconfiguration. If it's stuck for a day, turn
   Email Routing off and on again.

**Check (Cloudflare):**
- Resend's domain page turns **Verified** (allow up to an hour);
- `support@bayleaflabs.com` mail from a different account lands in the project
  Gmail (M3 exit criterion).

---

## 5. Vercel (checklists 9 and 16b)

### 5.1 Account security
Turn on 2FA for the Vercel account if it isn't already on, and save the recovery codes in Bitwarden.

### 5.2 Domain
**Project → Settings → Domains → Add** `drift.bayleaflabs.com` (production).
Vercel shows it as *Invalid Configuration*, with the CNAME target it wants. Add
that in Cloudflare (§4.1, **DNS only**; keep Cloudflare as the DNS host, don't
switch nameservers), then wait for **Valid Configuration** and the certificate.
Leave the existing `*.vercel.app` production URL as is.

If the site loads on mobile data but your computer says "can't be reached",
your router cached a "doesn't exist" answer from before the record existed.
The domain's negative-cache time is 30 minutes; restarting the router (then
`ipconfig /flushdns`) clears it sooner.

### 5.3 Functions region
**Project → Settings → Functions → Function Region:** **Washington, D.C., USA
(iad1)**, matching Supabase East US. The M3 PR may also pin it in
`vercel.json` (it does: `"regions": ["iad1"]`). Either place is fine, as long as they agree.

### 5.4 Deployment Protection (16b)
**Project → Settings → Deployment Protection → Vercel Authentication:** on, for
**Standard Protection** (all previews protected; production stays public).
Preview URLs appear publicly on PRs, so this matters once previews hold a staging
login.

### 5.5 Environment variables
**Project → Settings → Environment Variables.** Mark every non-`VITE_` value
**Sensitive** (Vercel then never shows it again; Bitwarden is the copy).

| Name | Preview (→ staging) | Production (→ prod) | Sent to the browser? | Needed by |
|---|---|---|---|---|
| `VITE_SUPABASE_URL` | staging Project URL | prod Project URL | yes | M3 |
| `VITE_SUPABASE_PUBLISHABLE_KEY` | staging `sb_publishable_…` | prod `sb_publishable_…` | yes | M3 |
| `SUPABASE_URL` | staging Project URL | prod Project URL | no | M3 |
| `SUPABASE_SECRET_KEY` | staging `sb_secret_…` | prod `sb_secret_…` | no | M3 |
| `DRIFT_ENV` | `staging` | `production` | no | M3 (`/health` reports it) |
| `RESEND_API_KEY` | staging Resend key | prod Resend key | no | M3 |
| `SENTRY_DSN` | the DSN | the DSN | no | M3 |
| `TICKER_REF_KEY` | generate (§6) | generate (§6) | no | M3 |
| `TOKEN_ENC_KEYS` | generate (§6) | generate (§6) | no | M3 (used from M5) |
| `CRON_SECRET` | generate (§6) | generate (§6) | no | M3 (`/health` cron), M6c |
| `SNAPTRADE_MODE` | — | `personal` | no | M5 |
| `SNAPTRADE_CLIENT_ID` | — | Personal key client ID | no | M5 |
| `SNAPTRADE_CONSUMER_KEY` | — | Personal key consumer key | no | M5 |
| `SNAPTRADE_PERSONAL_OWNER` | — | your production Drift user ID | no | M5, after M4 creates your user |

Rules:
- **Only the two `VITE_` names may be `VITE_`-prefixed** (spec §8). Vite writes
  any `VITE_` value into the JavaScript bundle at build time, so it ships to
  every browser. `VITE_SUPABASE_URL` and `SUPABASE_URL` hold the same value; the
  pair keeps browser and server names apart, so CI can fail a build whose
  bundle contains a server name.
- **Development** environment: leave it empty. Local dev uses `supabase start`
  and a git-ignored `.env.local` the M3 PR documents.
- SnapTrade stays **production-only**. Previews talk to a mocked SnapTrade, and real
  brokerage data lives only in production (D19). The SnapTrade rows can wait until M5.

### 5.6 Plan limits (M3 🤝 row, checked 2026-11-28 in Vercel's docs)

| Limit | Hobby (alpha) | Pro (from M7) | For Drift |
|---|---|---|---|
| Function duration | 300 s (default = maximum) | 300 s default, up to 800 s | The 45 s sync budget (§6.2) fits |
| Runtime log retention | 1 hour | 1 day | `sync_runs`, Sentry, and problem reports are the durable record (§8) |
| Cron jobs | At most once a day, fired anywhere within the scheduled hour (±59 min); 100 per project | Per minute, on time | Daily `/health` and the weekday alert check (M6c) fit; an alert email may arrive any time in that hour |
| Function regions | One (default `iad1`) | Up to 5 | `iad1` matches Supabase East US |

Hobby is for non-commercial use, which covers the alpha; Pro comes at M7.

**Check (Vercel):** `https://drift.bayleaflabs.com` serves today's app over HTTPS; a
preview URL asks for Vercel login; the env var list matches the table, with
nothing secret in a `VITE_` name.

---

## 6. Generating keys (checklist 9)

Run each command **once per environment** in PowerShell. Each one puts the
value on your clipboard without printing it. Paste it straight into Vercel,
then into Bitwarden (a field named after the variable, in that environment's
note, §0), then clear the clipboard.

`TOKEN_ENC_KEYS` (versioned keyring, starts at `v1`):

```powershell
node -e "process.stdout.write('v1:' + require('crypto').randomBytes(32).toString('base64'))" | Set-Clipboard
```

`TICKER_REF_KEY`:

```powershell
node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64'))" | Set-Clipboard
```

`CRON_SECRET`:

```powershell
node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))" | Set-Clipboard
```

What each key means for you:
- **`TOKEN_ENC_KEYS` (prod):** if this key is lost, every stored SnapTrade
  secret is unreadable and you have to re-link. **Its only backup is in Bitwarden.**
  Rotation adds `v2:…` after `v1:…` (comma-separated) and runs the
  re-encryption script. Never delete a version that is still in use.
- **`TICKER_REF_KEY` (prod):** keep it stable. Changing it changes every ref, so
  old logs and Sentry issues stop matching new ones. `scripts/admin/ticker-ref.ts`
  reads it from your local environment when you run it.
- **`CRON_SECRET`:** Vercel Cron sends it as `Authorization: Bearer …`. Safe to
  rotate any time.

---

## 7. GitHub (checklists 10 and 16a)

**Repo → Settings → Environments:**

| Environment | Protection | Secret |
|---|---|---|
| `staging` | **Deployment branches: `main` only** (the workflows also check this, but a branch can edit a workflow file; only this rule stops it) | `SUPABASE_DB_URL` = staging session-pooler URI (§1.6) |
| `production` (Vercel may already have created it as `Production`; GitHub names are case-insensitive, so configure that one) | **Required reviewers: you**; **Deployment branches: `main` only**; **Prevent self-review** off (you're the only reviewer) | `SUPABASE_DB_URL` = prod session-pooler URI |

- Put these as **environment secrets**, not repository secrets, so the
  production URI is released only after your approval.
- Use database URIs, not a Supabase personal access token. A token reaches every
  project in the account, while a URI reaches one database.
- Secret scanning and push protection are already on (#251). This step
  finishes #251's `production` environment item.

**Repo → Settings → Secrets and variables → Actions → Repository secrets**, for
the keep-alive workflow (`.github/workflows/keepalive.yml`):

| Secret | Value |
|---|---|
| `STAGING_SUPABASE_URL` | staging's `VITE_SUPABASE_URL` |
| `STAGING_SUPABASE_PUBLISHABLE_KEY` | staging's publishable key |
| `PRODUCTION_SUPABASE_URL` | prod's `VITE_SUPABASE_URL` |
| `PRODUCTION_SUPABASE_PUBLISHABLE_KEY` | prod's publishable key |

These are public-safe values (they ship in the browser bundle); they're secrets
only to keep them out of logs. Then run the workflow once by hand (**Actions →
Keep databases awake → Run workflow**): both jobs should print `health_ping = true`.

**Check (GitHub):** both environments exist; `production` shows you as required reviewer.
The migration workflow itself arrives in an M3 PR, and you trigger it for staging,
then production.

---

## 8. Done when

- [ ] Supabase: both projects in East US; signups off; asymmetric JWT keys current; TOTP on; custom SMTP on; email rate limit set
- [ ] Resend: `mail.bayleaflabs.com` verified; tracking off; two sending keys
- [ ] Cloudflare: Vercel CNAME, Resend records, DMARC `p=none`, Email Routing `support@` → project Gmail
- [ ] Sentry: `drift-api` project with scrubbing on
- [ ] Vercel: `drift.bayleaflabs.com` live; region `iad1`; preview protection on; M3 env vars set for Preview and Production
- [ ] Keys generated per environment and backed up in Bitwarden
- [ ] GitHub: `staging` and `production` environments with `SUPABASE_DB_URL`; the four keep-alive repository secrets
- [ ] Bitwarden holds every value from this runbook, and nothing is anywhere else

Then tell the agent "M3 setup done". The M3 PRs (migrations, `api/v1/`
scaffolding, templates, CI) take it from there. The remaining 👤 exit checks
(a test auth email with SPF/DKIM/DMARC passing, and `/health` naming the right
environment) happen once those PRs land.

---

## 9. Maintainer access (D22)

The **only** sanctioned way to read a user's stored data is
`npm run admin:read`, which calls the `support.*` database functions
(migration `20261207121200_maintainer_access.sql`). Each function writes a
`support_access_log` row (who, whose data, what, why) in the same call that
returns the data. Try logs, `sync_runs`, and the user's problem report first,
and read only what the task needs.

**Not logged, so never used to read user data:** the dashboard's SQL editor and
Table Editor, any connection with the shared `postgres` login (including
`SUPABASE_DB_URL`), and the secret key. They can still select from every table
and nothing records it. Use them for schema and admin work (migrations, roles,
reviewing the log), not for looking at users' rows.

### 9.1 Set up a maintainer login (once per maintainer, per project)
Generate a password (letters and digits only, so the pooler URI doesn't
break) and save it in Bitwarden first:

```powershell
node -e "process.stdout.write(require('crypto').randomBytes(24).toString('hex'))" | Set-Clipboard
```

Then, in the dashboard SQL editor, as the owner:

```sql
create role maint_<name> login password '<paste>' in role drift_support;
insert into support.maintainers (login) values ('maint_<name>');
```

The role gets nothing except `drift_support` (execute on the five read
functions). The database records `session_user`, the login you connected as,
so log rows name you without you typing it; `SET ROLE` can't change it. Calls
from a login not in `support.maintainers`, `postgres` included, are refused.
Your URI is the session-pooler URI from §1.6 with the user
`maint_<name>.<project-ref>` and your password; keep it in Bitwarden.

**Check once on staging** with a synthetic user: run `overview`, then confirm
the newest log row's `accessed_by` is `maint_<name>` (this confirms the pooler
passes your login through).

To remove a maintainer: `delete from support.maintainers where login = 'maint_<name>';`
then `drop role maint_<name>;`.

### 9.2 Run it
Needs `psql` (PostgreSQL client tools, 15 or later) on PATH, or its path in
`DRIFT_SUPPORT_PSQL`. In PowerShell, with your URI copied from Bitwarden:

```powershell
$env:DRIFT_SUPPORT_DB_URL = Get-Clipboard
```

```powershell
npm run admin:read -- overview <user-id> --reason "Sync error report 12: check logins"
```

```powershell
Remove-Item Env:DRIFT_SUPPORT_DB_URL
```

Commands: `overview <user-id>` (profile, households, counts; no holdings),
`portfolio <portfolio-id>` (stored state), `holdings <user-id>` (accounts and
holdings without security identifiers; add `--tickers` only if the task needs
them, which is logged as its own scope), `activity <user-id>` (sync runs,
events, alert status; `--limit N`), `report <report-id>` (one problem report,
not its encrypted snapshot), `snapshot <report-id> --out private/report-<id>.json`
(the portfolio snapshot a user chose to attach to a report, decrypted into a
new git-ignored file and never printed; needs `TOKEN_ENC_KEYS` set locally, so
copy it from Bitwarden and remove it afterwards, like the URI; load the file
with **↑ Load** to reproduce the problem, then delete it).

SnapTrade cost hygiene (spec §8): `npm run admin:snaptrade-users -- report
--reason "<why>"` lists SnapTrade users inactive for 60+ days (`--days N` to
change), with IDs and dates only, and logs the read. `prune` lists the same
users but deletes nothing yet: deleting Commercial-mode SnapTrade users, with
notice, comes with Commercial mode (M9, #286). In Personal-key mode both are
always empty.

- `--reason` is required (10 to 500 characters) and stored in the log and
  possibly in Postgres statement logs: describe the task, never amounts,
  tickers, or names.
- Output goes to the terminal only. Don't redirect it to a file, and never
  paste it into an issue, PR, chat, or AI tool; reproduce bugs with synthetic
  fixtures.
- Run the functions only through the script. Each call commits its log row
  with the read; calling them by hand inside `BEGIN … ROLLBACK` would read
  without leaving a row.

### 9.3 Review the log
Reading the log in the SQL editor is fine; it holds no financial data.

```sql
select accessed_at, accessed_by, scope, subject_user_id, subject_portfolio_id, report_id, reason
from public.support_access_log
order by accessed_at desc
limit 50;
```

A trigger rejects `UPDATE`, `DELETE`, and `TRUNCATE` on the log for every role,
the owner included. The owner can still drop or disable that trigger: doing so
is a security event, so don't, and note it if it ever happens.
