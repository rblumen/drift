# Drift Privacy Notice

Version: beta-2026-12-26-draft

> **Draft for review. Not in effect.** Drafted from the v1 spec's data inventory (§4, §5.9, §7, §8, D10, D22). The owner must approve it, and a lawyer review is recommended before the open beta (Gate 2). Square brackets mark details the owner fills in.

This notice explains what Drift (drift.bayleaflabs.com, run by [OPERATOR LEGAL NAME], "we") collects, where it is kept, who can see it, and how to delete it.

## Two ways to use Drift

**Guest mode (no sign-in).** Your holdings, accounts, targets and reminders stay in your browser's storage. Drift doesn't receive them and has no copy. Clearing your browser data deletes them. The only things that leave your browser are:

- anonymous page-view counts (see Analytics below);
- anything you choose to send us yourself, such as a waitlist signup or feedback. Each form says what it sends, and it sends only what you typed.

**Signed in.** **Drift stores your personal financial data on its servers** so you can use it on any device, share it with your household, and link brokerage accounts. The rest of this notice is mostly about signed-in use.

## What we store when you sign in

| What | Why |
|---|---|
| Email address, display name, sign-in records, and two-factor settings if you turn them on | To sign you in and contact you about your account |
| Portfolios: accounts, account names, holdings, amounts, targets and strategy | To run Drift for you on any device |
| Linked brokerage data: accounts, holdings, market values and balances read through SnapTrade | To keep your portfolio current without manual entry |
| Households: who belongs, their roles, and invitations | To share portfolios with the people you choose |
| Drift history: daily asset-class weights, targets and bands, with no dollar amounts or tickers | For drift charts and drift alerts |
| Drift alert settings and the dates alerts were sent | To send the alerts you set up |
| Sync records: when a sync ran, how long it took, and error codes | To find and fix sync problems |
| Problem reports you send: your description, diagnostics, and a portfolio snapshot only if you tick the box | To fix the problem you reported |
| The terms version you accepted, and when | To record your agreement |
| Waitlist entries: email address and the price shown to you | To tell you about Premium |

We never see or store your brokerage passwords. SnapTrade's own connection page handles brokerage sign-in, and Drift's access is read-only: it can't place trades or move money.

## Who can see it

- **You**, and the **members of any household** you share a portfolio with. They see what is assigned to that household and nothing else. Database access rules keep other users out.
- **The people who maintain Drift.** We can read stored data, including your financial data, for debugging, support, security and data repair, without asking you each time. We read only what the task needs. We read production data only through admin tools that record each read: who, whose data, what, and why. The record can't be edited or deleted. We have no "view as user" or impersonation feature. Direct database access (for example, the hosting dashboard) is not recorded by those tools, and our rules forbid using it to read user data. We never copy your data into code, test files, bug trackers or AI coding tools.
- **Service providers** who run parts of Drift for us (below). They process data only to provide their service.
- **Others only when required by law,** or to protect Drift's users or the service. We don't sell your data and don't share it for advertising.

## Service providers

| Provider | What it does | What it handles |
|---|---|---|
| Supabase | Database and sign-in | Everything stored for signed-in use |
| Vercel | Hosting and server functions; anonymous page analytics | Requests to Drift; page-view counts (no personal data) |
| SnapTrade | Read-only brokerage linking | Your brokerage connection and the holdings it reads |
| Resend | Sending email | Your email address and the email's text. Emails never contain amounts, tickers or account names. |
| Sentry | Server error reports | Error codes, request IDs, user IDs and coded security references, with no amounts, tickers or account names |
| Cloudflare | DNS and forwarding mail sent to support@ | Emails you send to support |

## How we protect it

- Encrypted connections everywhere. Brokerage connection secrets are also encrypted in the database with keys kept outside it.
- Database rules so each person sees only their own data and their households' data.
- Optional two-factor sign-in. Signing out, or "Sign out everywhere", ends access at once.
- Logs, error reports and emails carry IDs, codes and timings only, never amounts, tickers or account names.

No system is perfectly secure. If a breach affects your data, we will tell you without undue delay, as the law requires.

## Analytics

We use a cookieless analytics tool that counts page views and product events (for example, which features are used). It never receives holdings, amounts, tickers, account names or numbers, or personal information. Every page is reported as the home page.

## How long we keep it

- Your data stays until you delete it or delete your Drift user profile.
- **Deleting your profile** (Profile → Delete my Drift user profile) removes your sign-in, your brokerage connections at SnapTrade, your household memberships, households where you were the only member, your waitlist entries, and the rest of your stored data. Other members keep households you shared.
- Our providers' backups may hold deleted data for up to [BACKUP RETENTION, e.g. 7 days] before they are overwritten.
- Records of maintainer access are kept for [RETENTION] to show the rules were followed.

## Your choices

- Use guest mode to keep everything in your browser.
- See and change your data in Drift; unlink brokerage accounts at any time.
- Delete your Drift user profile from Profile.
- Ask us for a copy of your data, or ask a question: support@bayleaflabs.com.

Drift is offered in the United States only and is not meant for children under 13.

## Changes

When this notice changes, we update the version above. Signed-in users accept the new version before continuing.

## Contact

support@bayleaflabs.com · [POSTAL ADDRESS]
