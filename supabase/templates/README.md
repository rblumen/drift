# Auth email templates

Custom HTML for Supabase Auth's emails (spec §7, D11), sent through Resend from
`mail.bayleaflabs.com`. They carry no portfolio data, load no images or remote
resources, and have no tracking.

## Pushing them to Supabase

The **Push email templates** workflow (`.github/workflows/email-templates.yml`)
sets every subject and body through Supabase's Management API. Run it from
GitHub → Actions, pick the environment, and leave **dry_run** on first: it
lists which templates would change and writes nothing. Then run it again with
dry_run off. Production needs your approval and runs from `main` only, like
migrations. After writing, it reads the config back and fails if anything
didn't stick.

Subjects live in `scripts/email-templates.mjs`; staging subjects get
`[staging] ` in front, so test mail can't be mistaken for production:

| Supabase template | Subject | File |
|---|---|---|
| Confirm signup | Confirm your Drift email | `confirm-signup.html` |
| Invite user | You're invited to Drift | `invite.html` |
| Magic link | Your Drift sign-in link | `magic-link.html` |
| Change email address | Confirm your new Drift email | `change-email.html` |
| Reset password | Reset your Drift password | `reset-password.html` |
| Reauthentication | Your Drift confirmation code | `reauthentication.html` |

The files must be plain ASCII: write punctuation as HTML entities (`&rsquo;`,
`&middot;`). The script refuses a file that isn't, because non-ASCII text gets
garbled on the way in.

### One-time setup (👤)

1. **Supabase → Account → Access Tokens:** create a token named
   `drift-email-templates`. If Supabase offers scoped permissions, give it
   only auth config read and write. Save it in the password manager.
2. **GitHub → Settings → Environments**, in both `staging` and `Production`:
   - secret `SUPABASE_ACCESS_TOKEN`: the token;
   - variable `SUPABASE_PROJECT_REF`: that environment's project ID
     (Supabase → Project Settings → General).

A personal access token reaches every project in the Supabase account, so it
goes only in GitHub's environment secrets and the password manager, never in
the repo, an issue, or chat. Revoke it in Supabase if it may have leaked.

To set a template by hand instead (Authentication → Emails → Templates), copy
from VS Code or GitHub's Raw view, not through Windows PowerShell 5.1.

After saving, send yourself a magic link from the dashboard (Authentication →
Users → your user → Send magic link, or invite yourself) and check in Gmail
under **Show original** that SPF, DKIM, and DMARC all say **PASS**. That's an
M3 exit check.

## How the links work

Every link goes to the app, not to `supabase.co`:

```
{{ $base }}/auth/confirm?token_hash={{ .TokenHash }}&type=<type>
```

`<type>` is `email` (signup and magic link), `invite`, `recovery`, or
`email_change`. The app's `/auth/confirm` page exchanges the token hash for a
session with `verifyOtp`, then goes on to set a password, Profile, or home.

`$base` is set at the top of each linking template:

```
{{- $base := .SiteURL -}}{{- if .RedirectTo -}}{{- $base = .RedirectTo -}}{{- end -}}
```

- **`{{ .RedirectTo }}`** is the `redirectTo` / `emailRedirectTo` the app
  passed when it asked for the email. The sign-in page passes its own origin
  with no path (`https://drift.bayleaflabs.com`, or a preview's
  `https://drift-git-<branch>-<team-slug>.vercel.app`), so a link requested on
  a preview opens that preview. Supabase only keeps a `redirectTo` that's on
  the project's **Redirect URLs** list (or on the Site URL's host); anything
  else falls back to the Site URL, so a link can't be sent to a stray host.
- **`{{ .SiteURL }}`** is the fallback (dashboard invites, or a template
  rendered without a redirect): `https://drift.bayleaflabs.com` in production,
  `http://localhost:5173` in staging. Keep the Site URL **without** a trailing
  slash, or links would open `…//auth/confirm`.

Production accepts only its own host, so production links always open
`https://drift.bayleaflabs.com/auth/confirm?…`. Preview hosts are allowed in
**staging only** (runbook §1.4, D19). Because the app passes a bare origin (no
path), staging's Redirect URLs need the host pattern both with and without
`/**`:

```
http://localhost:5173/**
https://*-<team-slug>.vercel.app
https://*-<team-slug>.vercel.app/**
```

The reauthentication email carries a 6-digit code (`{{ .Token }}`), not a
link: the app asks for it when a password change needs a fresh confirmation
("Secure password change").

## Expiry, fonts, and colors

The emails say every link and code expires in **1 hour**. That's Supabase's
**Email OTP Expiration** (3600 seconds, the default), one setting for all auth
emails. Keep it at 3600 in both projects, or update the wording here.

Colors are the app's brand tokens (`tailwind.config.js`): brand blue `#0d3e7a`,
ink `#2a3441`, muted `#4a5769`/`#6b7685`, hairline `#e5e8ee`. Fonts are
Schibsted Grotesk and IBM Plex Mono, named first in each font stack. The emails
can't load web fonts (no remote resources), so most readers see the system
fallback; the colors carry the brand.

## Changing them

Edit the files here, review the change in a PR, merge it, then run the
workflow for staging and then production. What's live is whatever the
dashboard holds; the workflow makes it match this folder.
