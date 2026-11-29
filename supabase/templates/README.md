# Auth email templates

Custom HTML for Supabase Auth's emails (spec §7, D11), sent through Resend from
`mail.bayleaflabs.com`. They carry no portfolio data, load no images or remote
resources, and have no tracking.

## Pasting them in (👤, both projects)

**Supabase → Authentication → Emails → Templates.** For each row, set the
subject and paste the whole file into the message body (Source / HTML view).

| Supabase template | Subject | File |
|---|---|---|
| Confirm signup | Confirm your Drift email | `confirm-signup.html` |
| Invite user | You're invited to Drift | `invite.html` |
| Magic link | Your Drift sign-in link | `magic-link.html` |
| Change email address | Confirm your new Drift email | `change-email.html` |
| Reset password | Reset your Drift password | `reset-password.html` |
| Reauthentication | Your Drift confirmation code | `reauthentication.html` |

In staging, put `[staging] ` in front of each subject, so test mail can't be
mistaken for production.

After saving, send yourself a magic link from the dashboard (Authentication →
Users → your user → Send magic link, or invite yourself) and check in Gmail
under **Show original** that SPF, DKIM, and DMARC all say **PASS**. That's an
M3 exit check.

## How the links work

Every link goes to the app, not to `supabase.co`:

```
{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=<type>
```

`<type>` is `email` (signup and magic link), `invite`, `recovery`, or
`email_change`. The app's `/auth/confirm` page (M4) exchanges the token hash
for a session with `verifyOtp`. Until M4 ships that page, the links lead
nowhere useful. That's expected.

`{{ .SiteURL }}` is the project's Site URL: `https://drift.bayleaflabs.com` in
production, `http://localhost:5173` in staging. So staging links open local
dev; preview-deploy sign-in is an M4 detail (it can pass a `next` parameter
from `{{ .RedirectTo }}`).

## Changing them

Edit the files here, review the change in a PR, then paste again into both
projects. The dashboard copy is the one that's live; this folder is the
reviewed source.
