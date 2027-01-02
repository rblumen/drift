# Spec: Account Linking

**Status:** Draft for review · **Scope:** an internal **alpha** (the
developer, web-hosted), then an **open beta** with hosted free accounts and
account linking offered as a Premium waitlist; whether Premium opens is gated
on demand (D24) ·
**Background and rationale:**
[`study-account-linking.md`](study-account-linking.md) · **Household
requirements:** [`spec-households.md`](spec-households.md) · **How it gets
built:** [`build-plan-account-linking.md`](build-plan-account-linking.md).

This document specifies what Drift becomes: decisions, data model, behavior,
API, and security requirements. Sequencing and ownership live in the build
plan. Milestone IDs mentioned here (M0a–M9) and gates (Gate 1–3) refer to it. The app is served at
`drift.bayleaflabs.com`; email and support use the publisher's apex domain,
`bayleaflabs.com` (D13).

**Vocabulary.** These terms are defined in
[`spec-households.md`](spec-households.md) §2 and mean the same thing in the
docs, the UI, and the schema:

| Term | Meaning |
|---|---|
| Drift user | A person who signs in to Drift |
| Profile | Drift's record of a Drift user: sign-in identity, settings, preferences, and info. What gets deleted when someone leaves Drift. Never "account" |
| Household | A group of Drift users that share access to portfolios |
| Portfolio | Accounts plus one strategy (today's `AppState`) |
| Account | A brokerage account as it appears in a portfolio (`Account` in `AppState`), e.g. "Schwab Roth IRA" |
| Linked account | An account whose holdings sync from a brokerage login (table `linked_accounts`). Otherwise the account is *manual* (CSV or hand entry) |
| Brokerage login | One SnapTrade connection to an institution; can contain several linked accounts |

---

## 1. Goals and non-goals

### Goals
1. A signed-in user can link brokerage logins through SnapTrade and have
   holdings sync into Drift **without CSV export/import**. In alpha and beta
   that is the developer (and logins linked for their household, §6.4);
   Premium users get it only if Gate 3 opens Premium (D24).
2. A portfolio syncs across devices, including phones.
3. Multi-user from day one: real auth (invite-only in alpha, open signup in
   the beta), and **household** isolation enforced in the database. Several Drift users can jointly
   manage one household's portfolios.
4. The server owns synced brokerage data, so later features (scheduled syncs,
   drift alerts, LLM access) can work without a browser open.
5. Rollout in order, with no re-architecture between steps (D24):
   **alpha** (the developer alone) → **Gate 1** → the developer's household →
   **open beta** at Gate 2 (hosted free accounts; linking as a Premium
   waitlist) → **Premium linking only if demand justifies it** at Gate 3.
   The beta's purpose is to validate demand and gather feedback.
6. **Guest mode (no signup) keeps working** exactly as today for anyone who doesn't
   sign in.

### Non-goals (this spec)
- Trading or any write action against a brokerage. Holdings are **read-only**.
- Billing or charging money. These are post-beta (§10). Public signup is in
  scope from Gate 2 (D6).
- Email reminders, general scheduled syncs, and the MCP server. These are
  planned follow-ups (§10); the design must keep them easy. **Drift alerts**
  (with the scheduled sync they need) are in scope for the alpha owner only
  (§5.13); offering them to other users is a Gate 3 decision.
- The read-only viewer/adviser role in the UI (the schema supports it; see
  `spec-households.md` R7).
- A native mobile app **in alpha**. It is a secondary priority after Gate 1
  (M8), for the developer's household first. Until then, "mobile" means the
  web app working well in a phone browser (§5.10).
- Users outside the US (no GDPR program yet).

---

## 2. Decisions

| # | Decision | Choice |
|---|---|---|
| D1 | Data + auth | **Supabase**: Postgres, Supabase Auth, Row-Level Security (RLS). Auth and the database are one system, so RLS enforces household isolation in the database itself. Standard Postgres keeps data portable. Open source and self-hostable |
| D2 | Server code | **Vercel Functions** in `api/`: same project, repo, CI, and preview deploys as today. Vercel Cron available for later scheduled jobs. Function region co-located with the Supabase region |
| D3 | Aggregator | **SnapTrade** for alpha and beta, on the free **Personal** key: the key belongs to the developer, so only the developer's Drift user can link, and the household's logins are linked through it (§6.4). Accepted limitation: beta users import or enter holdings by hand; linking is a Premium waitlist (D24). The data model keeps the Commercial design (one SnapTrade user per Drift user, `snaptrade_users`, D10); the code for it is built in M9 (#286). M0 confirmed coverage, workplace 401(k)s included (§6.3). Opening linking to anyone else needs a paid plan; which aggregator to use is decided at Gate 3 (D24, §10) |
| D4 | Brokerage access | Read-only holdings, balances, and positions. No trading endpoints are called, and the code must not include them |
| D5 | Login | **Email + password, plus magic link** (Supabase Auth). Password reset by email. **TOTP MFA available as an opt-in during the beta** (free in Supabase, and expected by the FTC Safeguards Rule; exploration §8). Required MFA is a public-launch decision |
| D6 | Signup | **Alpha:** public signups disabled in Supabase; you invite yourself, and a **household owner** invites members into their own household (`spec-households.md` R2). The invite link lets them set a password. **Open beta (Gate 2):** public signup on, with email confirmation and Cloudflare Turnstile on the signup form, plus the per-IP rate limit. Household invites work the same way in both. Before Gate 2, visitors can leave their email to hear when the beta opens (§5.2) |
| D7 | Who writes what | **One writer per column.** The server alone writes synced brokerage data (`brokerage_logins`, `linked_accounts`, `holdings`, `sync_runs`). Users write their decisions (portfolio state, account assignments, owner labels), always through the database functions in §4.3 that check household role. No table row has two writers |
| D8 | Composing positions | A shared **pure** function combines a portfolio's `AppState` with its assigned holdings into the engine's `Position[]`. Runs in the browser now; importable by server code for later features |
| D9 | Engine location | **One engine, one implementation, run in the browser.** `src/engine/` is pure TypeScript with no DOM or Node APIs. The browser bundles it; server code imports **the same module from the same commit** only when a §10 feature needs it, never a copy or a port. Browser because: guest mode needs it; interactive edits recompute in milliseconds, where a server round-trip would add ~100–500 ms per edit (more on cold starts); and it works offline. Guards against the two runtimes diverging: (1) CI fails if `src/engine/` imports anything environment-specific; (2) the scenario suite already runs in Node via Vitest, which is the server runtime; (3) browser bundle and functions deploy atomically from one commit, and server-computed results record the engine's git SHA; (4) an open tab on an older bundle gets a "new version — reload" prompt |
| D10 | Secrets at rest | SnapTrade `userSecret` encrypted at the application level (AES-256-GCM) with a **versioned keyring** (`TOKEN_ENC_KEYS`), so the key can be rotated. Holdings stay plain rows, protected by RLS and Supabase's disk encryption, so they remain queryable. Threat model in §8 |
| D11 | Outgoing email | **Resend** as Supabase Auth's custom SMTP and for app email. SPF, DKIM, and DMARC on `bayleaflabs.com`. **No portfolio data in any email**; open/click tracking off |
| D12 | Incoming email | **Cloudflare Email Routing** forwards `support@bayleaflabs.com` to your inbox (free). Upgrade to a real mailbox if replying as support becomes awkward |
| D13 | Domain & DNS | Publisher domain **`bayleaflabs.com`** (Bay Leaf Labs), registered at Cloudflare Registrar with DNS on Cloudflare. The app is served by Vercel at **`drift.bayleaflabs.com`**; the apex hosts a publisher page or redirects to the app. Email uses the apex: `mail.` and `news.` sending subdomains (§7) and `support@`. Records pointing at Vercel are **DNS-only** (Cloudflare proxy off). Auth emails link to `drift.bayleaflabs.com`, not `supabase.co`. Auth sessions are scoped to the `drift.` host, never the parent domain, so other `*.bayleaflabs.com` sites can't read them |
| D14 | LLM readiness | No MCP in the beta. Versioned server API (`/api/v1/…`), server-owned holdings, and server-importable compose/engine make a read-only MCP server a thin layer later. A client-side "Copy summary for AI" ships in the beta |
| D15 | Budget ceiling | **Alpha:** up to **$20/mo** (domain, plus room for a paid tier if a free one pauses or limits). **Beta:** confirmed at Gate 2; expect about **$50–65/mo** (Supabase Pro $25, Vercel Pro $20 because Hobby is for non-commercial use, postal address $5–15), with no aggregator cost because linking stays on the Personal key. **Premium:** set at Gate 3, where the paid aggregator plan (SnapTrade from $100/mo, or Plaid usage) is the main line item |
| D16 | Households | Access is granted per **household** (owner / editor / viewer). A Drift user can belong to several households. A hard privacy boundary means a separate household under the same Drift user. Mine/hers/joint is a label, never an access boundary. Requirements: `spec-households.md` |
| D17 | Supabase keys & tokens | Use the **new API keys** (`sb_publishable_…` in the browser, `sb_secret_…` on the server) and **asymmetric JWT signing keys** from day one. The legacy `anon`/`service_role` keys are being retired and can't be rotated. Functions verify access tokens locally against the project's JWKS (`jose`) |
| D18 | Least privilege on the server | Functions act **as the user** (a Supabase client carrying the caller's token, so RLS applies). The secret key is used only for **writing synced brokerage rows** (D7), `snaptrade_users`, `waitlist`, rate limits, profile deletion, the alert cron (§5.13), which has no user token, and the drift snapshot a manual sync writes (§5.14). Synced rows come from a third party, so users can read theirs but never write them. That use is kept narrow: one server file may use the key for it, only to call four functions that check row ownership themselves (the three brokerage writes, and `finish_sync`, which ends the user's sync run), with the user ID from the verified token and never from a request body |
| D19 | Environments | Two Supabase projects: **staging** (local dev and Vercel preview deploys) and **production** (production deploys only). Preview URLs are allowed as auth redirects in staging only. Real brokerage data only in production |
| D20 | Second aggregator | **Plaid Investments** is the named alternative adapter. M0 removed the coverage trigger, but Plaid's pay-as-you-go pricing (no monthly minimum, billed per linked login; unverified until a spike) may beat SnapTrade's $100/mo floor at small scale; compared at Gate 3 (D24, §10). The pure-adapter design (§6.1) keeps a switch, or running both, to a new adapter plus server routes. Accounts no aggregator covers stay on CSV. A Dec 2026 review (§10) ruled out going without an aggregator (only Schwab offers a direct API to third-party apps) and the other aggregators (sales-led or dearer), so the choice stays SnapTrade or Plaid |
| D21 | Error monitoring | **Sentry for `api/` only**, with `sendDefaultPii: false`, no request or response bodies, and a `beforeSend` that keeps only route, status, error type, and stack. No client-side SDK in the beta |
| D22 | Maintainer access | **Drift stores users' personal financial data on its servers** (portfolios, holdings, balances, account names), and the people who maintain Drift **can access it** for debugging, support, security, and data repair, **without asking each time**. Rules: try logs, `sync_runs` (IDs, codes, timings only) and **user-initiated problem reports** (§5.9) first; read only what the task needs; read production data only through the admin script (`npm run admin:read`), whose `support.*` database functions write a `support_access_log` row (who, whose data, what, why) in the same call that returns the data. Who is the database login (`session_user`): each maintainer has a personal login role in `drift_support`, registered in `support.maintainers`; a reason is required; the log rejects updates, deletes and truncation. **Not logged:** the dashboard SQL editor, the shared `postgres` login, and the secret key can still read tables directly, so the runbook (§9) forbids using them to read user data; the owner can also drop the log's trigger. The log covers the sanctioned path, not every possible read; never copy real data into a PR, fixture, issue, or AI coding tool (reproduce with synthetic fixtures instead). The Privacy Notice says all of this plainly. No impersonation or "view as user" feature |
| D23 | Mobile | **Mobile web first:** every beta flow works in a phone browser and the app is installable as a PWA (§5.10). A **native app** is in beta scope as a secondary priority (M8). Default approach: wrap the same React app with Capacitor for iOS and Android, so there is one UI codebase; confirmed at the start of M8 |
| D24 | Stages, testing periods, tiers, and gates | Build stages are named for what they deliver; **alpha** and **beta** name testing periods only. The **alpha test** (internal, the developer only, after M6c) ends at **Gate 1**. The **open beta** starts at **Gate 2**, to validate demand and gather feedback, with three tiers: **Guest** (today's app, no signup, data stays in the browser), **Free account** (sign-in, sync across devices, households, CSV import and manual entry; no linking), and **Premium** (linking), offered only as a **waitlist behind a priced fake door** (§5.12). **Gate 3** decides whether demand justifies paying for an aggregator and opening Premium (M9). The developer's household keeps Personal-key linking throughout (§6.4) |
| D25 | Session length | Signed-in sessions end in two ways (decided 2026-12-09, #392). **An idle timer in the app signs out after 30 minutes with no input**, after a warning, saving waiting edits first (§5.4); activity is shared across tabs. 30 rather than 20 because rebalancing means switching to brokerage tabs to place trades. **Supabase session limits are a looser server-side backstop: 8 hours inactivity, 30 days time-box** (both need the Pro plan), for a closed tab and anything the timer misses. The Supabase inactivity setting can't replace the timer: it measures time since the last token refresh, and an open tab keeps refreshing with nobody at the keyboard. Reasoning: Drift is read-only, so the harm is someone seeing balances and holdings, but a financial tool that never signs out looks careless about security. Single session per user stays off. Guest mode has no session and no timer |

---

## 3. Architecture

```
Browser (existing SPA)
 ├─ Guest mode: unchanged, localStorage only
 └─ Signed-in mode:
     ├─ Supabase JS client (publishable key + user session)
     │    ├─ read households, portfolios, assigned holdings (RLS by membership)
     │    ├─ write decisions via RPC: save_portfolio, assign_account, …
     │    └─ Realtime: subscribe to portfolio revisions
     ├─ fetch /api/v1/* with the Supabase access token
     └─ composePositions(AppState, linked) → rebalance(), locally
            │
Vercel Functions (api/v1/)
 ├─ verify the JWT locally (JWKS); act as the user (RLS applies)
 ├─ SnapTrade calls with the server-only consumer key
 ├─ write brokerage data via server-only RPCs (replace_holdings, …)
 ├─ invites, membership, waitlist
 └─ Sentry (scrubbed)
            │
Supabase Postgres + Auth            SnapTrade API           Resend
 ├─ households, members, invites     ├─ register/delete user  └─ auth + app email
 ├─ portfolios                       ├─ connection portal
 ├─ brokerage_logins / _accounts     ├─ accounts, holdings     Cloudflare
 ├─ account_assignments              └─ authorizations          ├─ DNS
 ├─ holdings, sync_runs                                         └─ support@ forwarding
 ├─ snaptrade_users (server-only)
 └─ waitlist, rate_limits (server-only)
```

**Who talks to what:**
- The browser reads through Supabase directly; RLS limits it to households the
  user belongs to. Writes go through database functions (§4.3) that check the
  caller's household role and keep related changes in one transaction.
- Everything involving SnapTrade, invites, or other secrets goes through
  `api/v1/`.

### 3.1 Why this shape, and when to revisit it

Recorded 2027-01-01. This collects the reasoning behind D1, D2, D7, D9 and D18
in one place. It changes no decision.

**In one line:** serverless, but not backend-free. Vercel serves the static app
and runs short-lived functions; no always-on server exists, and Vercel keeps no
user session. Supabase Auth issues the session, the browser stores it, and each
signed-in call to `api/v1/` carries the access token, which the function verifies.

**Why it fits a small product with one maintainer:**
- **Guest mode's promise is structural.** The engine runs in the browser (D9), so
  guest mode needs no server to compute anything.
- **Each path does what it is good at.** Ordinary reads and writes go straight to
  Supabase. Functions handle what the browser can't: using secrets, calling
  third parties, and running on a schedule when no one has Drift open.
- **Little to operate.** There are no servers to patch or scale, and usage is
  light and bursty.
- **It can be moved.** The engine and ingest code don't import React, Supabase
  or `api/`, and the data is standard Postgres.

**What it costs, and what contains the cost:**

| Cost | Containment |
|---|---|
| The browser talks to the database, so RLS and the checks inside the §4.3 functions are the security boundary. A mistake there can expose a household's data | pgTAP tests in `supabase/tests/`, run in CI. Any policy, grant or function change needs tests for who is refused as well as who is allowed |
| There are two access models: code using the secret key bypasses RLS and must check ownership itself | The D18 list, enforced by `api/_tests/guards.test.ts`. Treat each addition to its allowlist as a security decision |
| The browser depends on table and function shapes, and an open tab can be running an older bundle | Migrations must work with the code already live (`CLAUDE.md`, "Deploys and migration safety") |
| Functions are time-limited and hold no state between requests | Time budgets and the sync lease (§6.2) |

**What would change this.** Revisit when one of these happens, or is about to be
built. Growth in users alone is not a reason.

| Trigger | Why it strains the design | Likely move |
|---|---|---|
| **Scheduled work outgrows one function run.** The likeliest: alerts or scheduled syncs for more than the owner (§10, Gate 3), or the daily run nearing its time limit | The daily check handles one owner in one run. With more users, run time grows with each one, and one slow brokerage can delay everyone after it | A job queue: one job per user, with retries, safe to run twice. Settle this before opening alerts to others. Still no dedicated server; consider one only if a queue isn't enough |
| **Trading** (a non-goal today, D4) | Orders need durable multi-step workflows, protection against duplicate submission, an audit trail and reconciliation with the broker. A request that times out midway is not acceptable | Design the order backend first, as its own decision with its own security review |
| **A public API, or a native app with its own client code** | Clients that can't be updated at once would pin the table and function shapes | Put those clients behind the versioned `/api/v1/` (D14) instead of direct database access. M8's Capacitor app reuses the web code, so it needs no redesign, but if it ships its own bundle, installed copies can lag: decide at the start of M8 how long old versions are supported before a table or function shape is removed |

Not triggers for a redesign: paid plans and the backup-restore drill. Both are
already scheduled for M7 (build plan), before the open beta.

The study (§3) suggested moving to a dedicated service if jobs and queues grow.
This section replaces that: try a queue first.

---

## 4. Data model

SQL lives in `supabase/migrations/` and is applied with the Supabase CLI to
staging, then production. Every table has RLS enabled.

**Membership check.** `private.household_role(household_id uuid) → text | null`
is a `security definer` function in a schema not exposed to the API. It
returns the caller's role from `household_members`. Policies call it as
`(select private.household_role(…))`, so it runs once per query, not once
per row. This also avoids recursive policies on `household_members`. Roles
are never stored in JWT claims, since claims go stale.

### 4.1 Households and access

#### `households`
| Column | Type | Notes |
|---|---|---|
| `id` | `uuid` PK | |
| `name` | `text` not null | e.g. "Alex & Sam", "Alex (private)" |
| `created_by` | `uuid` → `auth.users(id)` on delete set null | |
| `created_at` | `timestamptz` not null default `now()` | |

RLS: select if any role. Rename by owner (through an RPC). Created through
`create_household` RPC, which also inserts the caller as owner.

#### `household_members`
| Column | Type | Notes |
|---|---|---|
| `household_id` | `uuid` → `households(id)` on delete cascade | PK part |
| `user_id` | `uuid` → `auth.users(id)` on delete cascade | PK part; indexed |
| `role` | `text` not null | `owner`, `editor`, `viewer` (viewer not offered in the beta UI) |
| `display_name` | `text` not null | Shown to other members |
| `invited_by` | `uuid` null | |
| `created_at` | `timestamptz` not null default `now()` | |

RLS: members can select all rows of their households. Writes only through
`api/v1/` membership endpoints. A trigger blocks removing the last owner.

#### `profiles`
| Column | Type | Notes |
|---|---|---|
| `user_id` | `uuid` PK → `auth.users(id)` on delete cascade | |
| `display_name` | `text` not null | Shown to household members |
| `announcements_opt_in` | `boolean` not null default false | Beta news email (§7.1) |
| `terms_version` / `terms_accepted_at` | `text` / `timestamptz` null | Last accepted beta terms and privacy notice (§5.11) |
| `created_at` | `timestamptz` not null default `now()` | |

The Drift user's own settings and info (the **profile**). RLS: own row for
select and update; household members can select `display_name`.

#### `household_invites` (server-only)
`id`, `household_id`, `email` citext, `role`, `token_hash` (SHA-256),
`expires_at` (default 7 days), `invited_by`, `accepted_at`, `revoked_at`.
RLS with no policies. Owners list pending invites through `api/v1/`.

#### `household_people`
| Column | Type | Notes |
|---|---|---|
| `id` | `uuid` PK | |
| `household_id` | `uuid` → `households(id)` on delete cascade | |
| `name` | `text` not null | "Alex", "Sam", "Kid" |
| `user_id` | `uuid` null | When the person is a member |

Owner labels for accounts. RLS: select if any role; writes by editor or above.

#### `household_events`
Append-only audit log: `id`, `household_id`, `actor_id`, `kind` (`member_*`,
`invite_*`, `account_assigned`, `account_moved`, `duplicate_decided`, …),
`subject_id`, `created_at`. No amounts or tickers. RLS: select if any role;
inserts only from RPCs and `api/v1/`.

### 4.2 Portfolios and brokerage data

#### `portfolios` — a portfolio's decisions (`AppState`)
| Column | Type | Notes |
|---|---|---|
| `id` | `uuid` PK | |
| `household_id` | `uuid` not null → `households(id)` on delete cascade | Indexed. `unique (id, household_id)` backs the composite FK from `account_assignments` |
| `name` | `text` not null | "Ours", "Mine" |
| `state` | `jsonb` not null | The `AppState` that `appStateSchema` validates today |
| `schema_version` | `int` not null | Mirrors `AppState.version` (currently `1`) |
| `revision` | `bigint` not null default 0 | Incremented on every save; conflict detection |
| `created_by` / `updated_by` | `uuid` null | |
| `updated_at` | `timestamptz` not null default `now()` | |

RLS: select if any role. All writes through `save_portfolio` and
`create_portfolio` / `delete_portfolio` RPCs (editor or above).

#### `brokerage_logins` — one row per SnapTrade connection (server-written)
| Column | Type | Notes |
|---|---|---|
| `id` | `text` PK | SnapTrade authorization ID |
| `user_id` | `uuid` not null → `auth.users(id)` on delete cascade | The linker |
| `institution` | `text` not null | e.g. "Schwab" |
| `status` | `text` not null | `ok`, `needs_reauth`, `error` |
| `created_at` | `timestamptz` not null default `now()` | |

RLS: the linker can select. Household members can select logins that have an
account assigned in their household, so they can show "needs reconnection by
<name>". Writes server-only.

#### `linked_accounts` — one row per real account (server-written)
| Column | Type | Notes |
|---|---|---|
| `id` | `text` PK | SnapTrade account ID |
| `login_id` | `text` not null → `brokerage_logins(id)` on delete cascade | |
| `user_id` | `uuid` not null | The linker (denormalized for RLS) |
| `institution` | `text` not null | |
| `name` | `text` | Account name from the brokerage |
| `account_type` | `text` | SnapTrade's `raw_type`. Helps dedupe, and seeds the suggested account type (§5.5) |
| `mask` | `text` | Last 4 of SnapTrade's `number`. M0 saw `number` lengths from 9 to 30 characters, so at some institutions it may not be the plain account number; confirm before relying on it for dedupe |
| `last_synced_at` | `timestamptz` | SnapTrade's holdings timestamp from the last successful sync, never our fetch time |
| `holdings_complete` | `boolean` not null default true | False when something in the account isn't supported and was left out, or SnapTrade reports it closed (§6.1). The UI must show it |

RLS: same visibility as `brokerage_logins`. Writes server-only.

#### `account_assignments` — which portfolio a linked account feeds (user-written)
| Column | Type | Notes |
|---|---|---|
| `linked_account_id` | `text` → `linked_accounts(id)` on delete cascade | PK part |
| `household_id` | `uuid` → `households(id)` on delete cascade | PK part. PK `(linked_account_id, household_id)` enforces **at most one portfolio per household**; the same account may be in several households |
| `portfolio_id` | `uuid` not null | Composite FK `(portfolio_id, household_id)` → `portfolios(id, household_id)`, so the portfolio must belong to that household |
| `account_id` | `text` null | The `Account.id` inside that portfolio's `AppState` that this feeds; null until mapped |
| `owner_person_ids` | `uuid[]` not null default `{}` | Owner labels (`household_people`); several ids means joint |
| `assigned_by` / `assigned_at` | | |

RLS: select if any role in the portfolio's household. Writes only through
`assign_account`, `move_account`, `unassign_account`, `map_account`, and
`save_portfolio`.
- Only the linker can add an account to a household or remove it from one.
  The linker can add it to every household they edit, one portfolio in each.
- Any editor can move an account between portfolios of the same household,
  map it, or change its owner labels.
- A move clears `account_id`.
- Assignments in different households are independent rows. Nothing in one
  household's rows reveals the account's other households to its members.

Several linked accounts may map to one account: they are combined, with
same-ticker holdings summed (§4.5). CSV import does the same when several
accounts in one file map to one account
([#234](https://github.com/rblumen/drift/issues/234)).

#### `account_duplicates`
| Column | Type | Notes |
|---|---|---|
| `household_id` | `uuid` → `households(id)` on delete cascade | PK part. Detection and decisions are per household |
| `linked_account_id` | `text` → `linked_accounts(id)` on delete cascade | PK part |
| `other_linked_account_id` | `text` → `linked_accounts(id)` on delete cascade | PK part |
| `status` | `text` not null | `suggested` or `rejected` ("not the same account") |
| `decided_by` / `decided_at` | | |

Detection rules are in `spec-households.md` R5:
- **Scoped to one household.** Both accounts must be assigned in that
  household, and they must come from **different brokerage logins**. A
  trigger enforces both. Unassigned accounts, and accounts in other
  households, are never compared.
- A match needs the same institution and the same mask.
- **Confirming removes the duplicate.** The user picks which copy to keep
  (default: the one already mapped). The other copy's assignment in that
  household is deleted in the same transaction, and the suggestion row goes
  with it. A `household_events` row records the decision. The removed copy's
  assignments in other households, and the linker's own record, are
  unaffected. No backup copy is kept.

RLS: select by members of that household. Decisions go through `api/v1/`.

#### `holdings` — current positions per linked account (server-written)
| Column | Type | Notes |
|---|---|---|
| `linked_account_id` | `text` not null → `linked_accounts(id)` on delete cascade | PK part |
| `security_id` | `text` not null | PK part. SnapTrade's `instrument.id`, or `CASH:<currency>` for cash balances |
| `ticker` | `text` **null** | `instrument.symbol`. M0 found a ticker on every holding, 401(k) core funds included, but other plans' collective trusts may have none |
| `figi` | `text` null | `instrument.figi_instrument.figi_code`. Present on every M0 holding; a stable ID across providers |
| `kind` | `text` | `instrument.kind`: `stock`, `etf`, `mutualfund`, `cef`, `bond`, `other`, … |
| `cusip` | `text` null | SnapTrade has no CUSIP field. Kept for the Plaid adapter (D20) |
| `description` | `text` | |
| `units` | `numeric` | Summed across lots |
| `market_value` | `numeric` not null | Units × price at sync time. **Price itself is not stored** (§11 Q6) |
| `cost_basis` | `numeric` | The position's total, when available: SnapTrade reports it **per share**, so units × its value (checked on real accounts, M5). M0: present for brokerage accounts, absent for 401(k)s |
| `as_of` | `timestamptz` not null | |

RLS: select if you're the linker, or the account is assigned to a portfolio in
a household you belong to. Writes only through `replace_holdings` (§4.3).
This table holds only the latest positions. Drift over time lives in
`portfolio_snapshots` (class level, §5.14); per-holding history is later (§10).

A holding with no ticker gets a synthetic key `SEC:<security_id>` in
composition, so it can still be classified through `tickerOverrides` /
`decompositions` and the Classify tab. The description is shown so the user
can recognize the fund.

#### `sync_runs` — sync log for monitoring (server-written)
| Column | Type | Notes |
|---|---|---|
| `id` | `bigint` identity PK | |
| `user_id` | `uuid` not null | Whose logins were synced |
| `portfolio_id` | `uuid` null | Portfolio that triggered it, if any |
| `trigger` | `text` not null | `manual`, `auto_on_open`, `cron` (alert checks, §5.13) |
| `started_at` / `finished_at` | `timestamptz` | |
| `lease_expires_at` | `timestamptz` not null | `started_at` + 2 min; an expired lease no longer blocks a new run |
| `status` | `text` not null | `running`, `ok`, `partial`, `error` |
| `accounts_synced` | `int` | |
| `snaptrade_calls` | `int` | |
| `error_code` | `text` | No messages that could contain holdings |

RLS: own rows for select. No dollar amounts or tickers.

#### `portfolio_snapshots` — daily drift history (server-written, §5.14)
| Column | Type | Notes |
|---|---|---|
| `portfolio_id` | `uuid` not null → `portfolios` on delete cascade | PK part |
| `snapshot_date` | `date` not null | PK part. One row per portfolio per day; a later run the same day replaces it |
| `taken_at` | `timestamptz` not null | |
| `source` | `text` not null | `cron` or `sync` |
| `classes` | `jsonb` not null | Per asset class: `weight`, `target`, `tolerance` (the effective band half-width), `drift` (= weight − target), `state` (`under`, `in`, `over`) |
| `in_band` | `boolean` not null | Every class in band |
| `engine_sha` | `text` not null | Engine version that computed it |

**Weights only:** no dollar values, prices, or tickers, so history adds no
stored Market Data (§11 Q6) and stays small (about 1 KB per portfolio-day,
kept indefinitely). RLS: members of the portfolio's household can select;
writes only by the server. Deleted with the portfolio or the profile (§5.8).

#### `alert_checks` — drift alert settings (§5.13)
One row per user per portfolio (unique on `user_id`, `portfolio_id`).

| Column | Type | Notes |
|---|---|---|
| `id` | `uuid` PK | |
| `user_id` | `uuid` not null → `auth.users` on delete cascade | Who gets the email |
| `portfolio_id` | `uuid` not null → `portfolios` on delete cascade | Checked against this portfolio's own tolerance bands |
| `schedule` | `text` not null | When it may email: `daily` (as soon as a new episode starts), `weekly`, or `monthly` (on `day`, if any episode is active) |
| `day` | `smallint` null | Weekday 0–6 (weekly) or day of month 1–28 (monthly) |
| `rule` | `text` not null default `persistence` | `instant`, `persistence`, or `average` (§5.13) |
| `window_days` / `min_days` | `smallint` not null default 5 / 3 | The rule's N and M |
| `class_overrides` | `jsonb` null | Per-class `rule` / `window_days` / `min_days`, e.g. a longer window for a volatile class. Schema now, UI later |
| `enabled` | `boolean` not null default true | Pausing keeps the row |
| `episodes` | `jsonb` not null default `{}` | Episodes keyed `<class>:<direction>`: `since` (the date it started), `emailed`, and `closedOn` once closed. A closed episode is kept until its close leaves the rule's window, then dropped |
| `last_run_at` / `last_notified_at` | `timestamptz` null | |
| `last_failure_notified_at` | `timestamptz` null | When the "couldn't finish" email last went out (at most weekly, §5.13). Server-written |
| `last_result` | `text` null | `in_band`, `drift`, `waiting` (out of band, rule not met yet), or `error`. No amounts or tickers |
| `created_at` | `timestamptz` not null | |

RLS: own rows for select, insert, update, delete, and only for a portfolio in
a household you belong to. The cron writes `episodes` and `last_*` with the
secret key.

#### Server-only tables
- `snaptrade_users`:
  - `user_id` PK → `auth.users` on delete cascade;
  - `snaptrade_user_id` (random, never the email);
  - `user_secret_enc` (`v<n>:` + base64 of iv + ciphertext + tag);
  - `created_at`, `last_active_at`.
- `removed_logins`: (`user_id`, `login_id`) PK, `removed_at`. Connections the user
  removed. SnapTrade deletes asynchronously and de-dupes, so a sync may still see
  one, and linking the same brokerage again before the deletion finishes returns
  the old ID. It is skipped, and reported, until SnapTrade stops listing it;
  then the record is dropped. After a day the sync asks SnapTrade to delete it
  again. The UI asks the user to wait before re-linking.
- `waitlist`: `id` PK, `email` citext, `interest` (`beta` | `premium`),
  unique (`email`, `interest`), `user_id` null → `auth.users` on delete set
  null, `price_variant` null, `note`, `heard_from`, `heard_from_detail`,
  `referral_code`, `updates_opt_in` (default false), `created_at`,
  `invited_at`.
- `support_reports` (§5.9): `id`, `user_id`, `created_at`, `description`,
  `diagnostics` jsonb (no amounts or names), `portfolio_snapshot_enc` null
  (encrypted with the D10 keyring; present only if the user opted in),
  `status`, `closed_at`. Deleted 30 days after closing, or on request.
- `support_access_log`: `id`, `accessed_by` (the maintainer's database
  login, `session_user`), `subject_user_id` null, `subject_portfolio_id` null,
  `report_id` null, `scope` (what was read, set by the function), `reason`,
  `accessed_at`. Written only by the `support.*` read functions, in the same
  call as each read (D22); append-only for every role by trigger. Decrypting a
  problem-report snapshot is not built yet and must get its own logged path.
- `referral_codes` (M7): `code` PK, `user_id` unique, `created_at`. Owners can
  select their own.
- `rate_limits`: `key` (route + hashed IP), `window_start`, `count`. Updated by
  an RPC with the secret key. Old rows pruned daily.

These have RLS with no policies, except `referral_codes`.

### 4.3 Database functions (RPC)

Every multi-row or permission-sensitive write is a `security definer` function
that:
- takes the caller from `auth.uid()`, never from arguments;
- checks `private.household_role`;
- runs in one transaction.

This replaces the multi-statement writes the Supabase JS client can't make
atomically.

| Function | Caller | Does |
|---|---|---|
| `create_household(name)` | user | Household + owner membership + a "Me" person |
| `create_portfolio(household_id, name, state)` | editor+ | |
| `save_portfolio(portfolio_id, seen_revision, state, mappings jsonb)` | editor+ | Updates `state` only if `revision = seen_revision`, applies mapping changes (`account_id` per linked account), sets `updated_by`, increments revision. Returns the new revision, or a conflict carrying the current row. Creating an account and mapping to it are one call, so no mapping is orphaned |
| `assign_account(linked_account_id, portfolio_id, owner_person_ids)` | linker, editor+ in target | |
| `unassign_account(linked_account_id, household_id)` | linker, any role in the household | A linker made a viewer can still withdraw their own account (R4.3) |
| `set_member_role(household_id, user_id, role)` / `delete_household(household_id)` | owner | Role change (never the last owner away) / delete for all members (households R8.4) |
| `deletion_blockers()` | user | Households the caller alone owns that have other members, with those members; the delete-profile flow's warning (households R8.4) |
| `move_account(linked_account_id, portfolio_id)` | editor+ (same household) or linker | |
| `upsert_brokerage_data(user_id, logins jsonb, accounts jsonb, listed_at)` | server (secret key) | Inserts or updates the user's logins and accounts. Another user's row fails the call; logins being removed are skipped. With a complete list (`listed_at`), removals SnapTrade no longer lists settle, and stored logins it no longer lists become `error` (holdings kept). Returns the IDs written, and what is missing, being removed or overdue |
| `replace_holdings(user_id, linked_account_id, rows jsonb, as_of, complete)` | server (secret key) | Checks the user is the linker. Deletes the account's holdings, inserts the new set and sets `last_synced_at` and `holdings_complete`, in one transaction. Data older than what is stored is ignored and reported (`stale_data`); on its own that makes a run `partial`, not `error` |
| `delete_brokerage_login(user_id, login_id)` | server (secret key) | Records the removal in `removed_logins` and deletes the login (cascades) |
| `require_session()` | user | The caller's ID, if the session satisfies MFA. Linking routes call it before any SnapTrade call, which RLS can't protect |
| `begin_sync(trigger, portfolio_id)` | server (user's token) | Returns an existing unexpired `running` run instead of starting another. Refuses a new run (`sync_cooldown`, 429) while the user's previous run started under 60 s ago, or under 15 minutes ago for `auto_on_open` (each run costs 2 + 2 × accounts SnapTrade calls) |
| `finish_sync(user_id, run_id, …)` | server (secret key) | Finishes the user's own running run. Server-only, so a user can't end their own lease and start again at once |
| `begin_cron_sync(user_id)` | server (secret key) | The alert cron's `begin_sync` (§5.13): starts a `cron` run for the personal key's owner, or returns that user's unexpired running run. Same per-user lock as `begin_sync`; no cooldown (it runs once a day). The user ID comes from server configuration, never a request |

`composePositions` treats a `account_id` that no longer exists in
`AppState` as unmapped. The account reappears in the mapping UI and isn't
dropped silently.

### 4.4 `AppState` changes
None to the schema version. All of these are optional with defaults:

```ts
// Per-position overrides on linked accounts (synced positions aren't in AppState.positions).
linkedPositionOverrides: z.record(z.string(), z.object({ locked: z.boolean() }))
  .optional().default({}),
  // key: `${accountId}:${tickerOrSecKey}`
// Owner labels for manual accounts (linked ones use account_assignments).
// On accountSchema:
ownerPersonIds: z.array(z.string()).optional(),
// Guest mode's list of people; signed-in mode uses household_people.
people: z.array(z.object({ id: z.string(), name: z.string() })).optional().default([]),
```

### 4.5 Composing positions: `src/ingest/compose.ts`
```ts
export function composePositions(
  state: AppState,
  linked: LinkedHolding[],   // the portfolio's assigned holdings, joined with account_id
  times?: SyncTimes,        // linked Drift account → its synced set's time (null: part never read)
): Position[]
```
- **The newest set wins, per account** (decided 2026-12-03, #286): the synced set
  (`holdings`) or the manual set (`AppState.positions`: CSV or entered by hand).
  Whole sets are compared, never single rows, which would bring back sold
  positions. A manual set is as new as its newest row; a synced set is as new as
  its linked account's `last_synced_at` (the oldest, when several feed one
  account). On a tie, or when manual rows have no date, the synced set wins. While
  one of several linked accounts has never been read, manual rows win. An account
  whose linked accounts were never read isn't linked yet. An empty synced set
  counts.
- **Replaced manual rows are removed** after a browser backup, so they can't come
  back. That backup goes in a pinned slot the 5-minute backup ring can't rotate out
  (#313). Their locks move to `linkedPositionOverrides`. Not while a sync choice is
  open, and not when the synced set is incomplete or empty (the UI asks, §5.5): an
  empty set still replaces the rows on screen, but a sync that came back empty by
  mistake must not delete them (#335).
- **Changing a synced account** (edit, add, delete, CSV import) asks first, then
  stores a full copy of what is shown, with the change, as the manual set, every row
  dated just after the synced data it replaces, and never later than just after the
  newest server time this device has seen (sync times and synced rows' dates), so a
  device clock that is behind or ahead can't misorder it (#327). It wins until every
  source is newer; the account stays linked. The plan is
  worked out again on confirm, for the changed accounts only; if their rows changed
  meanwhile, nothing is applied. A full copy needs no grouping of
  rows entered at different times. Locking doesn't ask. Clearing a synced account
  is refused: unlink instead. Clearing a manual set in a linked account asks, then shows
  the synced set again. Until linked
  data loads for this version of the portfolio, positions can't be edited, since any
  account may be linked; offline before the portfolio is found, only accounts this
  browser knows are linked.
- **Locks carry over by ticker** (whatever its case) to imported or added rows; rows
  kept or edited in place keep their own. A stored
  manual row is its lock's record; otherwise `linkedPositionOverrides` is.
- Several linked accounts mapped to one account are **combined, not
  dropped** (#234): holdings with the same ticker are summed into one
  position, with the oldest `as_of`.
- Accounts that aren't linked use `AppState.positions` (CSV/manual), as today.
- Synced holdings are stored in the database and held in memory in the browser.
  They enter `AppState` (and so `localStorage`, exported files and the portfolio)
  only as a copy the user confirmed.
- `lastUpdatedAt` = the holding's `as_of`, so the existing freshness indicator
  (`src/ingest/freshness.ts`) shows real sync times.
- Ticker-less holdings use `SEC:<security_id>` (§4.2).
- `linkedPositionOverrides` applies `locked`.
- Pure, no React or Supabase imports, unit-tested; importable by server code.

---

## 5. Client behavior

### 5.1 Landing page and sign-in
- The landing page (`src/ui/LandingPage.tsx`) replaces "Use Drift without an
  account" with **"Continue as guest — no signup, your data stays in this
  browser"** (guest mode), and adds **Sign in**.
- The sign-in page:
  - states the phase: invite-only during alpha; **open beta** from Gate 2,
    with "Create an account" (email confirmation, Turnstile; D6);
  - offers email + password, "Email me a sign-in link," and "Forgot password";
  - asks for the TOTP code when the user has enabled MFA;
  - before Gate 2, links new visitors to **Tell me when the beta opens**
    (§5.2).
- Invited users get an email; the link lands on a "Set your password" page.
  Household invites then land in that household.
- All auth links use the PKCE flow and land on `drift.bayleaflabs.com`. The app exchanges
  the code and **strips it from the URL**, as it does with `?demo` today.
- Profile → Security: enable/disable an authenticator app (TOTP).

### 5.2 Waitlist
One `waitlist` table serves two lists, told apart by `interest`:
- **`beta`** (alpha only): "Tell me when the beta opens." Email, plus
  optional "Which brokerages do you use?" and "How did you hear about Drift?"
  Gate 2's announcement goes to this list.
- **`premium`** (beta): the Premium fake door (§5.12). Records the
  `price_variant` the visitor saw. Signed-in users join in one click (their
  email is known, and `user_id` is set); guests enter an email.
- `POST /api/v1/waitlist` stores the entry.
  - Duplicate emails succeed silently (no user-existence leak).
  - Spam protection: a hidden honeypot field and a per-IP rate limit
    (`rate_limits` table), plus Turnstile once signup is open.
- No confirmation email, so nothing to send or track.
- When Premium opens (M9), you invite from the `premium` list in batches
  through an admin script that sets `invited_at`. Referred entries are listed
  first.

### 5.2a Referrals (M7)
- Each signed-in user sees a personal link, `https://drift.bayleaflabs.com/join?ref=<code>`,
  under Profile → "Share Drift."
- The link opens signup (or, before Gate 2, the beta waitlist) with the code
  attached; the new profile or waitlist entry stores `referral_code`. "How did
  you hear" is pre-set to `friend_family`.
- Referral grants nothing by itself: signup is already open in the beta, and
  referred Premium waitlist entries are only sorted first.
- No rewards in the beta.
- The `ref` parameter is stripped from the URL on load (like `?demo` and auth
  codes) so it never reaches analytics.

### 5.3 First sign-in: migrating local data
- A new Drift user gets a personal household with one empty portfolio.
- If this browser has a local portfolio, offer "Upload this browser's
  portfolio," validated with `appStateSchema`. Local `people` become
  `household_people`.
- If the portfolio already has remote data, it wins. If local data differs,
  ask before overwriting, and keep a local backup either way (reuse
  `saveBackup`).

### 5.4 Saving a portfolio
- The existing autosave in `src/App.tsx` keeps writing `localStorage` as an
  offline cache of the selected portfolio. When signed in, it also schedules
  `save_portfolio`, debounced about 1.5 seconds.
- **Conflicts** (another device or another member saved first):
  - Merge by top-level section: `strategy`, `accounts`, `positions`,
    `tickerOverrides`, `decompositions`, `linkedPositionOverrides`, and the
    cash/withdrawal fields.
  - Sections only one side changed merge automatically, and the save is
    retried.
  - If both sides changed the same section, show "<Name> updated this
    portfolio" and let the user pick theirs or the other version for that
    section. Never discard edits silently.
  - The merge is a pure function in `src/sync/merge.ts`, unit-tested.
- **Realtime:** subscribe to the selected portfolio's row. When another member
  saves, the app loads the new revision if there are no local unsaved edits,
  or merges if there are.
- "Last edited by <name>, <time>" from `updated_by`.
- Offline saves queue and retry through the same merge path; a "Not synced"
  badge shows until they succeed.
- **The cache leaves with the session** (#318). Signing out saves waiting edits,
  then removes the cache (portfolio, backups, sync sidecar, linking keys). A
  session that ends any other way (expired or revoked, signed out in another tab
  or everywhere, another user signed in) removes it too and reloads "/", so no
  later user sees it, in guest mode or in their own account; a page that opens
  with no session left removes it before the app reads it. A session still
  stored (offline with an expired token) keeps it. A guest's own portfolio that
  never became an account's (an upload offer not answered) is kept. When a
  different user's cache is found at sign-in, it is dropped, never backed up.
- Network code lives in a new `src/sync/` (`supabaseClient.ts`,
  `remoteStore.ts`, `merge.ts`, `api.ts`). `src/store.ts` stays network-free.

### 5.5 Linked accounts (Accounts screen)
Accounts and their positions are one screen (#355). Linking is one of the
sources under its "Add holdings" menu, next to file import, class totals and
manual entry (#378); the connection list is a card below the accounts
(`src/ui/linked/LinkedAccountsCard.tsx`):
1. **Connect a brokerage:** call `POST /api/v1/snaptrade/connect`, open the
   returned SnapTrade portal URL. On return, call sync.
2. **Assign:** each new linked account starts unassigned and is visible only
   to the linker. For each one, the user picks at most one portfolio in each
   household they edit, sets owner labels (default: themselves), or leaves it
   unassigned. The linker sees everywhere an account is assigned; other
   members see only their own household.
3. **Sync now:** call `POST /api/v1/snaptrade/sync`. The server stores holdings
   and returns the updated accounts and holdings, so the panel updates without
   a second request.
4. **Mapping:** any assigned account with no `account_id` goes
   through the same account picker as a file import. Options are an existing account
   in the portfolio, or "Create a new account", pre-filled with institution, name,
   and a **suggested account type** when SnapTrade's data identifies one: `raw_type`
   `401K` suggests 401(k); otherwise the account's name is read the same way as an
   imported file's ("Roth IRA", "Rollover IRA", "Individual", "HSA", ...). A Roth
   account inside an employer plan gets no suggestion. The user confirms or changes it. The suggestion is often blank, because some institutions
   return a generic `raw_type` (`investmentAccount`) for every account, so the type
   is never set without the user's confirmation. Saved through `save_portfolio`, so
   creating and mapping are atomic. Later syncs need no mapping.
5. **Duplicates:** when a suggested duplicate exists, show "Schwab ••1234
   linked by <name> looks like this one. Same account?" Yes asks which copy to
   keep and removes the other from this household (`spec-households.md` R5).
6. **Auto-sync on open:** if signed in and the oldest `last_synced_at` among
   the user's own logins is over 12 hours old, sync once in the background.
7. **Connection list:** the user's brokerage logins with status ("needs
   re-authentication" with a Reconnect action) and Remove. Other members'
   broken logins show "needs reconnection by <name>" with no actions.
   Remove unlinks the accounts the login feeds first (deleting it deletes the
   synced holdings "keep last snapshot" needs), then deletes it. If the delete
   fails, it says the accounts were unlinked and the connection is still active;
   removing again finishes it (#314).

8. **First mapping to an account that has manual rows** asks before replacing
   them. Confirmed, the synced set replaces them whatever the dates say: one
   recently typed row must not make an old set look newer. The rows are removed in
   the same `save_portfolio` call as the mapping.
9. **Incomplete or empty syncs:** before removing manual rows the sync may have left
   out, or that a synced set with no holdings replaces, ask (#335).
10. **Unlinking** asks for intent: "Unlink, keep last snapshot" (the last synced
    set becomes manual rows) or "Unlink and remove account". Unlinking a Drift
    account unlinks every linked account feeding it, and the prompt names each one
    when there is more than one (#317).
11. **Sync setting:** scheduled, or on demand only. On demand turns off auto-sync on
    open (6) and the daily job (§5.13).
12. **Results pauses** while linked accounts are loading, or failed to load before
    any were read, with a notice and "Try again". Offline before the portfolio is
    found, it pauses if this browser knows one of the accounts is linked (account
    IDs only, cleared on sign-out). A failed refresh keeps what was loaded, unless another device's
    version of the portfolio has arrived since (Results pauses until a load succeeds)
    or the portfolio itself can't be read (access lost, or MFA now required). Account
    times are read again after holdings, so a load never mixes two syncs.

CSV import stays available everywhere. Accounts showing a synced set are labeled
"Synced"; importing into one asks first (§4.5).

### 5.6 Households and portfolios
Portfolio switcher, household settings (members, invite form with role
dropdown defaulting to owner, leave/remove, copy portfolio), and owner
filters. Full requirements: `spec-households.md` R1–R8. Built in M5b.

### 5.7 "Copy summary for AI"
A Results-tab button that copies a plain-text summary (allocation vs targets,
drift, suggested trades) to the clipboard. Built next to
`src/ui/exportReport.ts`. Works in guest and signed-in modes; nothing is
sent anywhere by Drift.

### 5.8 Deleting a Drift user profile
Profile gets "Delete my Drift user profile and all my data." This deletes
Drift's record of the person, not the person. `DELETE /api/v1/me`:
1. deletes the SnapTrade user, which removes all brokerage connections and
   stops billing;
2. removes the user's memberships, so their linked accounts leave every
   portfolio;
3. deletes households where they were the only member;
4. deletes the Supabase auth user, which cascades their remaining rows.

**Idempotent and retried.**
- If the SnapTrade call fails, the request fails and nothing else is deleted,
  so the user can retry.
- A pending-deletion flag records the attempt. A daily job retries flagged
  deletions, so no profile stays half-deleted and SnapTrade doesn't keep
  billing.

`localStorage` is untouched.

### 5.9 Reporting a problem
- **Help → Report a problem**, in both modes.
- Signed in, it builds a report in the browser and **shows it to the user
  before sending**:
  - **Always included:** app and engine git SHA, browser/OS, current tab,
    recent client errors (messages and stacks, no values), request IDs of
    recent failed API calls, and the user's recent `sync_runs`.
  - **Optional, unchecked by default:** "Include my portfolio data so you can
    reproduce the problem." This adds the selected portfolio's `AppState` and
    linked holdings. Account names become "Account 1…", masks and household
    names are dropped, and amounts are kept, since results depend on them.
  - A free-text description.
- Sent to `POST /api/v1/support/reports` and stored in `support_reports`. You
  get an email ("New report #123", no contents) and read it with an admin
  script.
- The snapshot is a valid fixture for the app's **↑ Load** button. The
  engine is deterministic, so the problem reproduces locally.
- **Guest mode sends nothing.** There the report is a downloadable file
  the user can email to support@ if they choose.
- Every API error shown in the UI carries a short reference ("Error ref
  7F3K"). That is the request ID in server logs and Sentry, so a user's
  screenshot is enough to find the failing request.

### 5.10 Mobile web
- Target iPhone Safari and Android Chrome, from 375 px wide.
- Every beta flow works at phone width: sign-in, the household and portfolio
  switcher, Results (allocation and trades), Accounts (holdings, linked
  accounts, mapping, CSV import), Strategy, household settings, Profile.
- Tables either reflow into cards or scroll inside their own container. The
  page itself never scrolls sideways.
- Touch targets are at least 44 px. Nothing depends on hover.
- The SnapTrade portal opens as a full-page navigation and returns to the
  app, with no pop-ups (mobile browsers block them).
- **Installable PWA:** web manifest and icons. The service worker caches only
  static assets, never API or Supabase responses, so portfolio data stays out
  of the cache. CSP gains `manifest-src 'self'` and `worker-src 'self'`.
- New screens (M4–M6) are built mobile-first. M6b brings the existing screens
  up to the same bar.
- CI runs a Playwright smoke test of the key flows at a phone viewport.

### 5.11 Terms and consent
- A web service doesn't need a separate EULA. Its **Terms of Service** do
  that job. The beta has short **Beta Terms** plus a **Privacy Notice**, both
  linked from the landing page, sign-in, and Profile.
- **Signed in:** on first sign-in, and whenever either document's version
  changes, the user must accept before continuing. `profiles.terms_version`
  and `terms_accepted_at` record it.
- **Guest mode:** a footer link ("By using Drift you agree to the Terms").
  Nothing is recorded, since nothing is sent.
- **Clauses the Beta Terms must cover:**
  - **Not investment, tax, or legal advice.** Drift is a calculator, and the
    user decides and places every trade. This also supports the publisher
    framing in the study's regulatory section.
  - Provided **as is**, with no warranty.
  - Beta software: features may change, break, or end, with notice where
    practical.
  - **Limitation of liability**, especially for trading decisions.
  - The user verifies all numbers before acting.
  - The beta is free and may become paid, with notice. A Premium waitlist is
    not an offer or a promise that Premium will launch, or at the price shown.
  - Acceptable use: one person per Drift user; no scraping; no reverse
    engineering of the service.
  - Data handling by reference to the Privacy Notice: what's stored
    (personal financial data on Drift's servers), household sharing,
    SnapTrade, Resend, problem reports, maintainer access for debugging and
    support (D22), deletion.
  - US-only; governing law of your state.
  - Feedback may be used to improve Drift.
- **Native app (M8):** the App Store's standard EULA plus a link to the same
  terms. No custom EULA unless review requires one.
- Drafted from a reputable template. A lawyer review is recommended before a
  public launch, and worth deciding before Gate 2, since the open beta admits
  strangers. This spec is not legal advice.

### 5.12 Premium fake door and feedback (beta)
The beta exists to answer two questions: will people pay for linking, and
what do they want changed?
- **Fake door.** Where linking would appear (Positions → "Link accounts
  automatically"), Free-account users and guests see Premium with a **shown
  price** and a "Join the waitlist" button. The page says plainly that
  Premium isn't available yet and that joining is no commitment.
- **Price test.** Each visitor gets a price variant at random, kept in
  `localStorage` so it stays stable. The server counts fake-door views and
  waitlist joins per variant. Only the variant ID is recorded with the count,
  never PII, and none of it goes to the analytics tool (this needs the M1
  analytics-guardrail amendment). Small samples make A/B results noisy, so
  testing one price at a time in sequence may be the realistic first step.
- **Feedback.** A "Send feedback" entry (Profile and the app footer) reuses
  the problem-report path (§5.9) with `kind = feedback`: free text, reviewed
  by the user before sending, no portfolio snapshot unless they attach one.
  Plus `support@`.
- **Gate 3 inputs:** Premium waitlist joins per price, the share of
  fake-door viewers who join, and feedback themes, read against the
  aggregator cost (§10).

### 5.13 Drift alerts (alpha: the owner only)
Email when a portfolio has **stayed** outside its bands, not on every
short-lived swing (#259). Volatile classes can cross a band for a day or two
and come back; the right response then is to wait. So alerts read the daily
drift history (§5.14), not just today's state.
- **User-created and opt-in.** Under **Drift alerts** in the account menu (a dialog; moved out of the Strategy tab, which was already full: decided 2026-12-10, #431; Results → Next steps links to it), per portfolio: turn
  an alert on, pick when it may email (`daily`, `weekly`, or `monthly`), and
  pick a rule. Off by default; pause or delete at any time. A new alert starts as a weekly email on Monday, 3 of the last 5 days (decided 2026-12-10, #431: look on a schedule, act only when drift has lasted). The rule is still checked every trading day; the email goes on the scheduled day only if the class is still outside its band that day. It uses that
  portfolio's own tolerance bands.
- **Rules,** evaluated per asset class and direction (over or under), always
  requiring the **latest** snapshot to be out of band in that direction:
  - **`persistence` (default, 3 of 5):** out of band in the same direction on
    at least `min_days` of the last `window_days` daily snapshots.
  - **`average`:** the mean drift over the last `window_days` snapshots is
    beyond the band in that direction.
  - **`instant`:** the latest snapshot alone (today's behavior).

  Days are snapshot days: US market trading days. Weekends and NYSE
  holidays get no snapshot, because one would repeat the day before and count
  twice (decided 2026-12-22, #448; `src/alerts/marketCalendar.ts`). A missing
  day (failed sync) doesn't count either way. If fewer than `min_days` snapshots exist in the window,
  the rule waits. `class_overrides` can give a volatile class a longer window.
- **Episodes, not repeats:** when a rule first fires for a class and
  direction, an episode opens and is emailed once (at once for `daily`, on
  the next scheduled day otherwise; a scheduled day the run missed, such as a
  market holiday, is caught by the next run). It closes when that class's latest
  snapshot is back in band; only then can the same class and direction alert
  again. The next episode counts only the snapshots **after** that close, so a
  class that dips into band for a day and comes back doesn't email again on
  the strength of days already reported (decided 2026-12-10, #431).
- **Who:** in alpha and beta, only the Personal-key owner
  (`SNAPTRADE_PERSONAL_OWNER`, §6.4); everyone else gets
  `403 alerts_unavailable` and no Alerts UI. Opening history and alerts to
  free accounts (manual holdings are stored server-side too) or Premium is a
  Gate 3 decision.
- **Run:** a weekday Vercel Cron calls `/api/v1/cron/alerts`, which does nothing on a market holiday
  (protected by `CRON_SECRET`; Vercel Cron sends a GET, and POST is accepted
  for a run by hand). The day is the US Eastern calendar date. For each of the owner's portfolios it syncs
  linked logins (`sync_runs.trigger = 'cron'`, same lease as manual syncs;
  manual accounts use their last saved holdings), composes positions, runs
  `rebalance()` server-side (D14), writes today's snapshot (§5.14), then
  evaluates each enabled alert.
- **The rule is a pure function,** `src/alerts/evaluate.ts`
  (`evaluateAlert(snapshots, settings, episodes)` → updated episodes and
  whether to email; the caller marks episodes as emailed only after the send
  succeeds, so a failed send is retried). No I/O, unit-tested with synthetic
  sequences:
  - a one-day spike doesn't fire;
  - 3 of 5 fires;
  - alternating directions don't fire;
  - gaps are skipped;
  - an episode emails once, then re-arms after a return to band.
- **Email:** from `mail.bayleaflabs.com`: "Your scheduled check found drift
  beyond your bands. Open Drift to review." No amounts, tickers, account
  names, or suggested trades; the analysis appears only in the app.
- **Failures** (a sync error, a login that needs re-authentication, or an
  account that couldn't be read) send "Your scheduled check couldn't finish.
  Open Drift to see why," at most once a week per alert. On such a day a
  portfolio with linked accounts gets **no snapshot**, so stale holdings never
  count as a day in or out of band; portfolios with only manual holdings still
  get theirs. A sync whose only shortfall is an unsupported position left out
  still counts. The sync is skipped when every portfolio has automatic syncs
  turned off, and when another sync holds the lease; the stored holdings are
  used then.
- **Pull-based rule:** SnapTrade's Compliance Policy wants analysis in
  read-enabled apps to be "pull-based." An alert you set up on your own
  portfolio, under your own Personal key, is your own automation. Confirm
  with SnapTrade before offering alerts to anyone else (#259).

### 5.14 Drift history (alpha: the owner only)
- **What's recorded:** one `portfolio_snapshots` row per portfolio per
  trading day, written by the daily cron (§5.13). A manual sync also writes the
  day's row, and the later run that day wins. Class weights, targets, bands,
  and drift only; no dollar values.
- **View:** Results → **History**. For each asset class, a line of drift
  (weight − target) over time, with its band shaded. The range is 30 days,
  90 days, 1 year, or all. Phone-friendly (§5.10). One small panel per class,
  all on one vertical scale; a table view shows the same numbers.
  A mark shows the day a drift began when an alert email went out for it.
  Only episodes the alert still remembers are marked (open ones, and closed
  ones still inside the rule's window): no log of past emails is kept
  (decided 2026-12-10, #431).
- **Manual sync:** a sync the user starts (not the automatic one on open)
  writes the day's row for each of their portfolios, source `sync`, when it
  left the stored holdings current: the same test the cron uses. Not on
  weekends. It is best effort: a failure never changes the sync's answer.
  The row is server-written, for the verified caller's user ID (D18).
- **Use:** see which classes keep drifting and in which direction, and tune
  bands or alert rules against real history. The alert rules read the same
  rows.
- **Who:** the owner's portfolios in alpha and beta, like alerts; opening it
  wider is a Gate 3 decision (with #15).
- History starts when the cron first runs; there is no backfill.

---

## 6. Server API (`api/v1/`)

All endpoints except waitlist:
- require `Authorization: Bearer <Supabase access token>`. The token is
  verified locally against the project's JWKS (`jose`), checking issuer,
  audience, and expiry. The user ID comes from the token, never the body;
- create a per-request Supabase client **carrying the caller's token**, so RLS
  and the RPC role checks apply (D18);
- never return SnapTrade secrets, consumer keys, or tokens;
- never log bodies. Logs carry route, status, duration, and internal user ID.

| Endpoint | Behavior |
|---|---|
| `POST /snaptrade/connect` | Check the session (`require_session`). Commercial mode (M9): ensure a `snaptrade_users` row (register + store encrypted secret if missing). Return `{ url }` for the SnapTrade portal, read-only connection. Body `{ reconnect? }` re-authenticates one of the caller's logins (404 if it isn't theirs) |
| `POST /snaptrade/sync` | `begin_sync`; list the caller's logins and accounts; fetch positions (`getAllAccountPositions`) and balances (`getUserAccountBalance`) per account (accounts in parallel, max 4 at a time; never the deprecated `getUserHoldings`, §6.3); normalize (§6.1); upsert `brokerage_logins`/`linked_accounts` (server-written columns only); `replace_holdings` per account, **skipping any account the normalizer returned with `last_synced_at: null`** (positions or balances missing), so a partial fetch never empties an account; a malformed reply, or an account SnapTrade marks `holdings_unavailable` or whose first sync isn't finished, or with anything unreadable in it, counts as unread; logins come from the connection list alone, and if the two lists disagree nothing is marked missing; a run that stored an incomplete account is `partial`, never `ok`; accounts that drop off the list are reported and kept; accounts longest without a sync go first, and a rate limit stops the run; `finish_sync`. Duplicate suggestions are M5b's (#286). Return `{ accounts, holdings, run }`. If the time budget (§6.2) runs out, finish as `partial`; the next run picks up the rest |
| `GET /snaptrade/connections` | The caller's brokerage logins with status |
| `DELETE /snaptrade/connections/:id` | Remove a login at SnapTrade, then record the removal and delete its rows (cascades accounts, assignments, holdings) |
| `POST /households/:id/invites` | Owner only. Create invite (hashed token), send email. Body: `email`, `role` |
| `DELETE /households/:id/invites/:inviteId` | Owner only. Revoke |
| `POST /invites/accept` | Body: token. Validates, adds membership, admits to the beta if the user is new |
| `PATCH /households/:id/members/:userId` | Owner only. Change role (not the last owner) |
| `DELETE /households/:id/members/:userId` | Owner, or self (leave). Unassigns the member's linked accounts |
| `POST /portfolios/:id/copy` | Copy a portfolio's state into a household the caller edits |
| `POST /duplicates/decide` | Confirm (body names the copy to keep; the other is removed from the household) or reject a suggestion |
| `POST /support/reports` | Store a problem report (§5.9); rate-limited |
| `DELETE /me` | Delete the caller's Drift user profile and all their data (§5.8) |
| `GET /alerts`, `PUT /alerts/:portfolioId`, `DELETE /alerts/:portfolioId` | The caller's alert settings (§5.13), read and written as the caller (D18). One alert per user per portfolio, so the path names the portfolio: `PUT` creates it or replaces its settings (`enabled: false` pauses it), `DELETE` removes it with its episodes. Alpha: owner only, else `403 alerts_unavailable` |
| `GET /portfolios/:id/history?from=&to=` | Drift snapshots for the history view (§5.14), oldest first, read as the caller; `404` for a portfolio the caller can't see; at most 1,100 days a request. Alpha: owner only |
| `GET` or `POST /cron/alerts` | Vercel Cron only (`CRON_SECRET`); syncs, writes daily snapshots and evaluates alerts (§5.13, §5.14). Answers with counts only |
| `POST /waitlist` | Unauthenticated; honeypot + rate limit; insert into `waitlist` |
| `GET /health` | Verifies the token; also the target of a daily Vercel Cron ping |

Helpers in `api/_lib/`: `auth.ts` (JWKS verification), `supabase.ts` (user-scoped
client; separate `supabaseAdmin.ts` for the secret key, imported only by the
brokerage writer, waitlist, rate-limit, deletion and alert-cron code), `brokerageWriter.ts`,
`alertStore.ts` (the cron's reads and writes, bound to the personal key's owner), `email.ts`
(fixed-text emails through Resend), `snaptrade.ts`,
`crypto.ts`, `rateLimit.ts`, `sentry.ts`.

### 6.1 Normalization: `src/ingest/adapters/snaptrade.ts`
Pure function, the first real aggregator adapter (the `plaid.ts` stub stays
until a Plaid adapter is needed, D20). Imported by `api/`.

```ts
export function normalizeSnapTrade(
  accounts: SnapTradeAccountData[],
): { logins: BrokerageLoginRow[]; accounts: LinkedAccountRow[];
     holdings: HoldingRow[]; errors: string[]; incomplete: string[]; excluded: string[] }
```

- `SnapTradeAccountData` is one account plus its positions and balances
  responses. It is a **minimal local type** with only the fields used, so
  `src/` doesn't depend on the SnapTrade SDK. It must tolerate extra fields
  and nulls: real responses include fields the SDK omits, and `status` can be
  null.
- Positions are `results[]` with an `instrument.kind` discriminator.
  Supported kinds: `stock`, `etf`, `mutualfund`, `cef`, `adr`,
  `preferred_stock`, `bond`, `other`. Derivatives (`option`, `future`,
  `future_option`, `cfd`), `tokenized_asset`, crypto and any other kind are
  unsupported in v1, as are short positions, margin debt
  (including a negative dollar balance another covers), and anything not in
  dollars (a blank position currency falls back to the security's listing
  currency; a currency sent as an object is read by its `code`; blank in both
  counts as dollars): left out, reported, and the account marked incomplete. A
  currency present but unreadable makes the account unread (next point, #316). Practice
  accounts and lines of credit are ignored.
- **One unreadable part makes the whole account unread** (a missing or
  unparseable quantity, price, currency or dollar cash amount, or no usable SnapTrade timestamp):
  its stored holdings stay, since a dropped position would look like a sale. One
  blank dollar cash balance is fine when a `kind: cash` position gives the amount.
- `units`, `price` and `cost_basis` arrive as **decimal strings**. Parse them.
  `market_value` = units × price. `cost_basis` is per share: store units × it. An
  unreadable cost basis is dropped and the position kept. Tax
  lots appear only when SnapTrade enables lot data for an account, and v1
  doesn't use them.
- Cash comes from the balances response: each currency's `cash` becomes a
  `CASH:<currency>` holding that classifies as CASH, the same approach the
  CSV adapters' `cashRow` option uses (#54). A `kind: cash` position, if one
  appears, is treated the same way. Money-market funds that SnapTrade also
  counts in cash (`cash_equivalent: true`, or unflagged $1 funds equal to the
  cash to the cent) are taken out of the cash balance, so they count once. The
  account is marked incomplete when the cash may still include something: it
  covers only part of the flagged funds, is large enough to hold an unflagged $1
  fund (allowing for rounding) without matching, sits beside a flagged position that isn't a fund (which
  may count only towards buying power, so isn't taken out), or came as a
  `kind: cash` position and was reduced. They are ordinary
  `mutualfund` positions, sometimes flagged `cash_equivalent: true`; the flag
  is sometimes missing, so treat missing as `false`, and classify them by
  ticker like any fund.
- Identifiers: ticker = `instrument.symbol`, `security_id` =
  `instrument.id`, plus `figi_code` and `description` (`raw_symbol` isn't
  stored).
  SnapTrade has **no CUSIP field**. A holding with no ticker falls back to
  `SEC:<security_id>` (§4.2); M0 found none, but other 401(k) plans may.
- Rows that would fail `positionSchema` go into `errors`.
- Asset classification is unchanged: unknown tickers flow through
  `tickerOverrides` / `decompositions` and the Classify tab.
- A Plaid adapter (D20), if needed, has the same output type.

Field names were confirmed in M0 against `snaptrade-typescript-sdk` 13.2.2
and real responses (§6.3).

### 6.2 Runtime limits
- Function region = Supabase region (both US East unless M3 finds a reason
  otherwise).
- Sync time budget 45 s, checked between accounts; no write starts after 80 s, and
  database calls time out at 15 s and aren't retried, so every write is over inside
  the 2-minute lease. Vercel functions run up
  to 300 s on Hobby and Pro (checked in M3, runbook §5.6), so the budget fits.
- Vercel Cron on Hobby runs at most daily and fires anywhere within the
  scheduled hour; Pro (from M7) is per minute.
- `vercel.json`'s SPA rewrite must exclude `api/`:
  `"source": "/((?!api/).*)"`.

### 6.3 SnapTrade coverage (M0 results)

Probe run on 2026-11-20 with a Personal key: 3 brokerage logins, 7 accounts,
34 holdings. Institutions are recorded only in the developer's private
coverage list (the repo is public).

| Criterion | Result |
|---|---|
| Taxable brokerage and IRA accounts | **Pass.** Positions with units, price and cost basis; cash through balances |
| Workplace 401(k)s | **Pass at both recordkeepers tested**, including a self-directed brokerage window inside one plan. Positions, not just a plan balance. No cost basis |
| Funds without a ticker | **None.** Every holding had a ticker and a FIGI code, 401(k) core funds included |
| Per-developer enablement | **None needed.** Every institution linked on the first try |

Findings that shape the build:
- **`getUserHoldings` is deprecated** and returns HTTP 410 for SnapTrade
  customers who signed up after 2026-05-11. Use `getAllAccountPositions` and
  `getUserAccountBalance`: two calls per account. `getAccountBalancesV2` is a
  beta that SnapTrade must enable.
- Account types are uneven: some institutions label 401(k)s (`401K`), and one
  returned `investmentAccount` for every account, IRAs included. Hence
  suggested-not-assumed types (§5.5).
- Empty accounts (no positions, cash only) come through correctly.
- Personal-key data is cached and refreshed daily. Check the Commercial
  plan's freshness at M5.

Caveats: one plan per recordkeeper; Personal key only. Commercial-key
coverage is assumed to match. Check that again at M5 with the first real
Commercial link.

---

### 6.4 Personal-key mode (alpha and beta)

D3 starts on SnapTrade's free Personal key, where the key itself is the
SnapTrade user: calls take no `userId`/`userSecret`, and there is no
register or delete-user call. The server supports this as a mode, set by
`SNAPTRADE_MODE=personal`, without changing the data model (the only mode built
in M5; any other value is a configuration error):
- **One linking user.** Only the Drift user named by
  `SNAPTRADE_PERSONAL_OWNER` (the developer's internal user ID) may call
  `/snaptrade/*`. Everyone else gets `403 linking_unavailable`, and the UI hides
  "Linked accounts" for them.
- **No `snaptrade_users` row** is needed in this mode; connect skips
  registration and the secret.
- **Household logins** (for example a partner's 401(k)) are linked from the
  developer's session, with the account holder entering their own
  credentials in SnapTrade's portal, then assigned to the shared household
  (`spec-households.md`). Household members see and edit them through
  household roles, not through their own link. This counts as personal
  use (§11 Q6). The Personal plan allows **20 accounts** in total.
- **Deletion:** `DELETE /me` for the owner deletes their connections at
  SnapTrade (there is no SnapTrade user to delete).
- **Switch to Commercial (M9, if Gate 3 opens Premium):** build the mode, set `SNAPTRADE_MODE=commercial` and the Commercial
  keys, register a SnapTrade user per linking Drift user, and have each re-link.
  Logins linked under the Personal key don't carry over.

## 7. Email

| Email | Sender | Content rule |
|---|---|---|
| Invite (beta or household), magic link, password reset, email change | Supabase Auth via Resend SMTP; household invites via Resend API | Custom templates, sent from `mail.bayleaflabs.com`. Auth links use `{{ .TokenHash }}` to `drift.bayleaflabs.com/auth/confirm`. Household invites name the inviter and household only |
| Membership changes (join, leave, role) | Server via Resend API | Names and household name only |
| Drift alerts (§5.13); reminders later (§10) | Server via Resend API | "Open Drift to review." Never dollar amounts, tickers, or account names |
| Announcements (beta news, waitlist updates) | Resend Broadcasts to an Audience, from `news.bayleaflabs.com` | Product news only. Unsubscribe link and postal address (CAN-SPAM). Never portfolio data |
| Support | Inbound to `support@bayleaflabs.com` | Cloudflare Email Routing → your inbox. Replies go out as support@ (§7.1) |

DNS (Cloudflare):
- DKIM and Resend's sending CNAMEs (which carry SPF) for Resend.
- DMARC starting at `p=none` with reports.
- MX for Cloudflare Email Routing.
- Separate sending subdomains: `mail.bayleaflabs.com` for transactional email and
  `news.bayleaflabs.com` for announcements. A spam complaint about news then can't
  hurt sign-in email.

Supabase Auth's email rate limit is set to 30 per hour with custom SMTP (M3,
runbook §2); revisit it at Gate 2, when public signup opens.

### 7.1 Sending email yourself
- **Transactional email** (auth, invites, membership changes) is automatic.
  Users can't unsubscribe from it, because the service needs it.
- **Announcements** to the waitlist or beta users:
  - You write and send them in the Resend dashboard (Broadcasts).
  - An admin script, `scripts/admin/sync-audiences.ts`, keeps two Resend
    Audiences current: **Waitlist** (entries with `updates_opt_in`) and
    **Beta users** (profiles with `announcements_opt_in`).
  - Only the email address and display name go to Resend.
  - Before each sync, the script pulls Resend's unsubscribes and writes them
    back to the database, so an opt-out sticks.
  - Opt-in points: an unchecked "Email me Drift news" box on the waitlist
    form, and Profile → Email.
  - Waitlist sign-up alone covers only the one email it asked for (the beta
    opening, or Premium opening).
- **CAN-SPAM** for announcements:
  - a physical postal address (a PO box or virtual mailbox is fine);
  - a working unsubscribe, honored within 10 business days;
  - honest From and subject lines.
- **One-to-one email** (support replies, a note to one user): from your own
  inbox, **as support@**. Add support@ in Gmail as a "Send mail as" address,
  using Resend's SMTP. Same vendor, nothing new to run.
- Resend is a processor of email addresses and names. The privacy notice
  says so.

---

## 8. Security and privacy requirements

| Requirement | How |
|---|---|
| Household isolation | RLS on every table via `private.household_role`; writes through role-checking RPCs; CI role matrix (§9) |
| Least privilege | Functions act as the user (D18). The secret key is imported only by the brokerage writer, waitlist, rate-limit, deletion, and alert-cron code, and a CI test enforces it |
| Secrets never reach the browser | Only `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` are `VITE_`-prefixed. CI fails if `dist/` contains `sb_secret_`, a server env var name, or a key-shaped value |
| Token verification | Local JWKS verification (D17); asymmetric signing keys, so the signing key can be rotated |
| Ended sessions | A verified token still needs a live session: `private.require_uid()` (every user RPC, and `require_session()` for the linking routes) and a restrictive policy on every user-facing table require the token's `session_id` to name the caller's row in `auth.sessions` (migration `20261207121000_require_live_session`). Signing out, "Sign out everywhere", or revoking a session cuts its access at once instead of when the token expires; the API answers 401 `session_ended` |
| `userSecret` at rest | AES-256-GCM, random IV each time, versioned keyring `TOKEN_ENC_KEYS` (`v1:…,v2:…`). A re-encryption script runs on rotation. **Threat model:** this protects against a database-only leak (backups, dashboard access, SQL injection). It does **not** protect against a compromised Vercel project, which holds both the database secret and the encryption key |
| No trading | Read-only portal; no trade endpoints imported; a test greps `api/` for trading calls |
| MFA | TOTP opt-in (D5) |
| CSP | `connect-src 'self' https://<project>.supabase.co wss://<project>.supabase.co`. SnapTrade portal opens as top-level navigation. `form-action 'none'` and `frame-ancestors 'none'` stay |
| Analytics stays page-only | URL scrubbed after auth callbacks and invite links; `<Analytics beforeSend>` drops query strings and hashes; reported path stays `/`. Fake-door counts (§5.12) are server-side, variant ID only, never sent to the analytics tool |
| Email | No portfolio data; tracking off (§7) |
| Logs and errors | Structured JSON logs per request: request ID, route, status, duration, user ID, error code. No bodies, emails, amounts, or raw tickers; a ticker appears only as a **ticker ref** (below). Sentry on `api/` only, scrubbed (D21). Vercel's built-in log retention is short (1 hour on Hobby, 1 day on Pro; runbook §5.6), so `sync_runs`, Sentry, and problem reports are the durable record; add a log drain only if needed |
| Maintainer access | D22: personal financial data is stored server-side and maintainers may read it for debugging and support; reads through the admin script are logged in `support_access_log`, and direct database access (dashboard, `postgres` login, secret key) is not logged and not used to read user data; disclosed in the Privacy Notice; no impersonation; real data never reaches PRs, fixtures, or AI coding tools |
| Environments | Real data only in the production Supabase project; previews use staging (D19) |
| Cost hygiene | Commercial mode only (M9): `snaptrade_users.last_active_at`. An admin script lists or deletes SnapTrade users inactive for 60+ days (with notice), since each connected user is billed until deleted; run it before month-end |
| Light beta posture | Beta Terms accepted at sign-in (§5.11); Privacy notice (accounts, the personal financial data stored on Drift's servers, households and sharing with members, waitlist, SnapTrade, email and Resend, problem reports, logged maintainer access (D22)) and short ToS (the beta is free and may become paid, with notice); US-only; free; breach-response note in `docs/` |

**Ticker refs (debugging without tickers).** Server logs and Sentry events
refer to a security by
`tk_` + the first 10 hex characters of HMAC-SHA256(`TICKER_REF_KEY`, ticker),
or of `SEC:<security_id>` for a ticker-less holding. The key is a server-only
secret (Vercel env var), so the log and error vendors can't reverse a ref,
while a maintainer can: `scripts/admin/ticker-ref.ts VTI BND …` prints the
refs for candidate tickers locally (with the key from the password
manager), without touching user data. The same
ticker gives the same ref for everyone, so refs show "this fund fails to
classify for several users" without saying which fund to anyone outside the
team. Refs never go to the analytics tool: analytics runs in the browser,
where a secret key can't live, and an unkeyed hash of a public ticker can be
reversed by trying every ticker. Raw tickers for a specific user come only
through logged maintainer access (D22).

---

## 9. Testing

- **Unit (Vitest):**
  - `normalizeSnapTrade` with synthetic fixtures: several logins and accounts,
    cash in two currencies, multiple lots, ticker-less fund, missing cost
    basis, bad rows. Fixtures are synthetic only.
  - `composePositions`: linked vs CSV accounts, overrides, `SEC:` keys,
    stale `account_id`, freshness timestamps.
  - `src/sync/merge.ts`: disjoint sections merge, same-section conflict
    surfaces, offline queue replay.
  - `remoteStore` save/conflict/retry with a mocked Supabase client.
  - URL scrubbing and the analytics `beforeSend` filter.
  - `api/_lib/crypto.ts`: round-trip, tamper detection, decrypt with an older
    key version.
  - `api/_lib/auth.ts`: valid, expired, wrong issuer, wrong audience.
- **Database + API (new CI job):** local Supabase, apply migrations, run the
  `api/v1/` handlers against it with SnapTrade mocked.
  - **Role matrix:** for every table and RPC, actors non-member, viewer,
    editor, owner, and former member get exactly the access in
    `spec-households.md` R1.
  - Nobody reads `snaptrade_users`, `waitlist`, `household_invites`,
    `removed_logins`, or `rate_limits`.
  - A linked account can't be assigned to two portfolios in one household,
    but can be assigned in two households.
  - Duplicates from the same login, or spanning households, are rejected.
  - A member of one household can't detect another household's assignment of
    the same account (no rows, counts, or duplicate suggestions).
  - Concurrent `save_portfolio` with the same revision: one wins, one gets a
    conflict.
  - `replace_holdings` is atomic, only the server may call it, and only for the
    linker's accounts.
  - An expired sync lease doesn't block a new run.
  - Deletion is idempotent and unassigns the user's accounts from shared
    households.
- **Engine:** no engine changes; the scenario suite should pass untouched.
- **Manual before each gate:**
  - Sign up from an invite (alpha) or through open signup (from Gate 2), set
    password, magic link, password reset, TOTP.
  - Link → assign → sync → map → rebalance on desktop and phone.
  - Check the network tab and `localStorage` for secrets.
  - Check that auth emails pass SPF, DKIM, and DMARC.
  - Delete a Drift user profile and confirm its rows are gone (and, in
    Commercial mode, its SnapTrade user).
  - Before M7: the household flow in M5b's exit criteria.
  - Before Gate 2: signup, the fake door, the Premium waitlist, and feedback
    as a stranger would see them.

---

## 10. Designed for later (out of scope here)

- **Drift alerts for other users** (Gate 3, #259): extend §5.13 beyond the
  owner, to free accounts and/or Premium. Confirm the pull-based question
  with SnapTrade first.
- **General scheduled syncs** (beyond alert checks), reusing the §5.13 cron.
- **Email reminders:** server-side version of the existing reminder settings.
- **MCP server (read-only):** a remote MCP endpoint whose tools
  (`get_portfolio`, `get_drift`, `get_rebalance_plan`) call the same
  server-side compose + engine. Needs:
  - OAuth for MCP clients (check Supabase's OAuth-server support at the time);
  - an explicit user opt-in;
  - a privacy rule update, because portfolio data then goes to an AI provider.
- **Viewer/adviser role** in the UI (`spec-households.md` R7).
- **Per-holding history** (values and units over time, for performance).
  Class-level drift history is already in alpha (§5.14). Storing past values
  raises the Market Data question again (§11 Q6).
- **Premium launch (Gate 3, M9).** If demand justifies it:
  - **Aggregator choice:** compare SnapTrade and Plaid on real prices and
    coverage. SnapTrade costs about `$100 + $1 × users` per month (Launch
    plan, Daily refresh). Plaid's pay-as-you-go costs about `r × logins` per
    month, where `r` is its per-login Investments rate and each user has `k`
    logins (often 2–4). The break-even is `users = 100 / (r × k − 1)`; if
    `r × k ≤ 1`, Plaid is cheaper at every size. Starting on Plaid and moving
    to SnapTrade past break-even is viable, but each move asks every user to
    re-link. Run a short Plaid spike (coverage, production-access review, and
    the real rate) before choosing.
  - **What a Dec 2026 review of the alternatives found** (public pages only;
    recheck before choosing):
    - *SnapTrade* bills per connected user, however many brokerages that
      user links. The $1 Daily rate is read-only; a manual sync on it costs
      $0.05. Custom plans can change the platform fee but may add a monthly
      minimum, so ask for a quote. Personal-key users cost $0 per user "for a
      limited time"; the $100 fee still applies to a commercial app.
    - *Plaid* pay-as-you-go has no minimum and includes Investments. It
      bills each login every calendar month the link exists, with no
      proration, even when the link is in an error state; only removing the
      login stops it. The rate `r` isn't published: it is shown in the
      Production access request, before submitting. A free Trial allows 10
      production logins, enough for the spike. Holdings refresh at least
      daily. On pay-as-you-go, Fidelity access must be requested by hand;
      Schwab access is automatic within about 5 business days. **Empower
      401(k) coverage is unverified** and is the spike's main question.
    - *No aggregator* isn't an option. Schwab has a commercial API with no
      stated fee, behind a review and a data access agreement. Fidelity
      allows third-party access only through Akoya (sales-led, billed per
      connection, possible setup fee). Empower has no public API. The CFPB
      open-banking rule is enjoined and doesn't name brokerage accounts.
    - *Other aggregators* don't beat the $100 floor: Yodlee, MX, Finicity
      and Akoya sell through sales with unpublished prices; Quiltt starts at
      $100/mo and sits on top of another aggregator; Vezgo is for crypto.
    - *Risk:* banks began charging aggregators for data in 2025. Plaid says
      it won't pass that on, but any rate seen today may rise.
  - SnapTrade's end-user consent step (an unchecked checkbox plus "Agree and
    Continue", with stored evidence; §11 Q6) before the connection portal.
  - Whether Premium is paid from day one (needs billing, below) or starts
    free for early waitlist members.
- **Public launch (leaving beta):** required MFA, broader abuse protection,
  legal review (exploration doc Phase 3).
- **Billing (post-beta).** Deferred. Expect an **additive** migration, with
  nothing to build now.
  - Billing attaches to a household or a Drift user (decide then; both work)
    through new tables: `billing_customers` (payer, Stripe customer ID) and
    `subscriptions` (mirrored from Stripe webhooks). Entitlements derive from
    the plan.
  - Today's schema already holds what pricing is likely to depend on:
    connected Drift users per household (`brokerage_logins`) and sync volume
    (`sync_runs`).
  - Beta grandfathering can key off `profiles.created_at`.
  - The only thing needed now is the ToS line that the beta is free and may
    become paid with notice (M6).

---

## 11. Open questions

1. ~~Which domain?~~ **Resolved:** `bayleaflabs.com`, under the publisher name Bay Leaf
   Labs, with the app at `drift.bayleaflabs.com` (D13).
2. ~~Invite quotas for beta users?~~ **Resolved:** the open beta has public
   signup (D6); users invite only household members.
3. ~~Does SnapTrade cover workplace 401(k)s?~~ **Resolved:** yes, at every
   recordkeeper tested in M0 (§6.3). No Plaid spike; D20 stays a named fallback.
4. Household open questions: `spec-households.md` §7.
5. ~~Label for signed-out mode~~ **Resolved:** **guest mode**. The landing
   page says "Continue as guest — no signup, your data stays in this
   browser." ("Incognito" was rejected: in browsers it means nothing is kept
   after you close the window, which is the opposite of guest mode.)
6. **SnapTrade questions** (from the terms review, #248):
   - ~~Household logins under the Personal key?~~ **Resolved:** linking a
     household member's logins under the developer's Personal key is
     qualifying personal use (§6.4). The Personal plan allows **20
     accounts**; M0 used 7. M5b stays free.
   - ~~Storing prices?~~ **Decided:** store each holding's `market_value`
     (plus units and cost basis), not `price` (§4.2). Note that Developer
     Terms 2.f's "Market Data" definition also names market value, so this
     narrows exposure rather than settling it. Acceptable for the
     developer's own data under a Personal key; re-ask SnapTrade before M9
     serves other users.
   - End-user consent (an unchecked checkbox plus "Agree and Continue", with
     stored evidence; Terms 7.f) applies to the Commercial plan: M9, §10.
