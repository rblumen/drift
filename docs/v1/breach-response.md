# Breach response (draft)

> **Draft for the owner's review** (M6, #462). This is an operating checklist, not legal advice. US breach-notification rules vary by state; confirm the obligations that apply with a lawyer before Gate 2.

What to do if user data may have been exposed: a leaked secret, a database or backup in the wrong hands, a household-isolation (RLS) bug, a compromised vendor account, or a report from a user or researcher.

## 0. Rules while you work

- **Contain first, investigate second.** Rotating a key or pausing the site is cheap; a leak that keeps going is not.
- **Don't spread the data further.** Never paste user data, logs that might hold it, or secrets into an issue, PR, chat or AI tool, including while asking for help. Keep notes in `/private/` or the password manager.
- **Write a timeline as you go** in `/private/incident-YYYY-MM-DD.md`: when it was found, by whom, what you did and when. Notification deadlines run from discovery.

## 1. Triage (first hour)

1. What may be exposed? Match it to the Privacy Notice table (email, portfolios, linked holdings, household membership, problem-report snapshots, SnapTrade connection secrets, drift history).
2. How? Pick one:
   - leaked secret (see §2 for which);
   - database access;
   - application bug (another user's data visible);
   - vendor incident (Supabase, Vercel, SnapTrade, Resend, Sentry, Cloudflare);
   - account takeover of one user.
3. Is it still happening? If an application bug exposes other users' data, take the affected route down now (§2).
4. Who is affected: everyone, one household, or one user?

## 2. Contain

| Exposure | Do now |
|---|---|
| App bug exposing other users' data | Revert the deploy in Vercel (Deployments → Promote the previous one). Rolling back code doesn't roll back the database. If a migration caused it, write a fixing migration. As a last resort, turn off signed-in mode by unsetting `SNAPTRADE_MODE` and pausing the Vercel project. |
| `SUPABASE_SECRET_KEY` | Supabase → Settings → API keys: create a new secret key, put it in Vercel (Production), redeploy, then delete the old key. |
| Database password, or a pooler URI | Supabase → Database → reset the password; update the GitHub `production` environment's `SUPABASE_DB_URL` and Bitwarden. Reset any maintainer login (`maint_<name>`) that may be exposed. |
| `TOKEN_ENC_KEYS` | Follow [runbook-key-rotation.md](runbook-key-rotation.md) §1. Assume stored SnapTrade secrets are readable if the database also leaked. Reset the SnapTrade connections too (next row). |
| SnapTrade keys, or a user's SnapTrade connection | SnapTrade dashboard: rotate the consumer key and update Vercel. Delete the affected connections or SnapTrade users so the user re-links. |
| `RESEND_API_KEY` | Resend: revoke the key and create a new one in Vercel. Check Resend's log for mail you didn't send. |
| `CRON_SECRET`, `TICKER_REF_KEY` | Rotate them (runbook-key-rotation.md §2, §3). They give no data access on their own. |
| Vendor account takeover (GitHub, Vercel, Supabase, Cloudflare, Bitwarden) | Change the password, revoke sessions and tokens, check 2FA, review the audit log, then rotate every secret that account could see. |
| One user's account | Profile → "Sign out everywhere" for them: ask them to do it, or revoke their sessions in Supabase Auth. Reset their password and remove unknown MFA factors. |

## 3. Investigate

- Supabase: database logs and Auth logs for the period; `support_access_log` for maintainer reads (`docs/v1/runbook-m3-setup.md` §9.3).
- Vercel: runtime logs are kept for only 1 hour (Hobby) or 1 day (Pro), so export them early. `sync_runs` and Sentry are the durable record.
- GitHub: secret-scanning alerts, Actions runs, and the audit log.
- Decide which users and which data were affected, and keep the list in `/private/`.

## 4. Notify

- **Users:** if their personal information was, or probably was, acquired by someone unauthorized, tell affected users without undue delay. Most states set an outer limit, often 30 to 60 days. Use plain words:
  - what happened and when;
  - what data was involved;
  - what you've done;
  - what they should do (re-link brokerages, change passwords, watch for phishing);
  - how to contact support@bayleaflabs.com.

  Send from support@, never with financial data in the email.
- **Regulators:** some states require notice to the state attorney general above a number of residents. Check with a lawyer.
- **Vendors:** tell SnapTrade if brokerage connections are involved (their partner terms may require it). Tell Supabase or Vercel if their platform was the cause.
- **Encrypted data:** many state laws exempt encrypted data when the key was not also exposed. Record whether `TOKEN_ENC_KEYS` was exposed.

## 5. Recover and learn

- Confirm every exposed secret is rotated and the old value no longer works.
- Write the fix up as a normal issue and PR using **synthetic** data only. Add a regression test (a pgTAP role-matrix case for an RLS bug).
- Within two weeks, write a short post-incident note in `/private/`: cause, impact, timeline, and what changes. File the follow-up issues.

## Contacts

| Who | How |
|---|---|
| Owner | [phone / email in Bitwarden] |
| Supabase support | Dashboard → Support |
| Vercel support | Dashboard → Help |
| SnapTrade | [partner contact from the SnapTrade dashboard] |
| Lawyer | [to choose before Gate 2] |
