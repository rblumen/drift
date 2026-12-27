// The server's own emails, sent through Resend's API (spec-account-linking §7).
//
// Content rule: fixed text only. Never dollar amounts, tickers, account names,
// asset classes or suggested trades; the analysis appears only in the app
// (§5.13, SnapTrade's pull-based rule, #259). Nothing here takes text from a
// caller, so nothing about a portfolio can reach an email.

import { env } from './env.js';

export type AlertEmailKind = 'drift' | 'failure';

const APP_URL = 'https://drift.bayleaflabs.com';
const FROM = 'Drift <no-reply@mail.bayleaflabs.com>';
const FOOTER = 'You set up this check in Drift, under Drift alerts in the account menu. You can pause or delete it there.';

export const ALERT_EMAILS: Record<AlertEmailKind, { subject: string; text: string }> = {
  drift: {
    subject: 'Your scheduled check found drift',
    text: `Your scheduled check found drift beyond your bands. Open Drift to review.\n\n${APP_URL}\n\n${FOOTER}\n`,
  },
  failure: {
    subject: "Your scheduled check couldn't finish",
    text: `Your scheduled check couldn't finish. Open Drift to see why.\n\n${APP_URL}\n\n${FOOTER}\n`,
  },
};

const SEND_TIMEOUT_MS = 10_000;

/** Sends one of the fixed alert emails. True when Resend accepted it; false on
 *  any failure (no key, network, a refusal), so the caller tries again later. */
export async function sendAlertEmail(
  to: string,
  kind: AlertEmailKind,
  fetchImpl: typeof fetch = fetch,
  apiKey: string | undefined = env.resendApiKey(),
): Promise<boolean> {
  if (apiKey === undefined) return false;
  const { subject, text } = ALERT_EMAILS[kind];
  try {
    const res = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: FROM, to: [to], subject, text }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Where report notices go: support@, which forwards to the maintainer (D12). */
export const SUPPORT_ADDRESS = 'support@bayleaflabs.com';

/** The maintainer's notice of a new problem report (§5.9): its number only,
 *  never its contents. True when Resend accepted it. */
export async function sendReportNotice(
  reportId: number,
  kind: 'problem' | 'feedback',
  fetchImpl: typeof fetch = fetch,
  apiKey: string | undefined = env.resendApiKey(),
): Promise<boolean> {
  if (apiKey === undefined || !Number.isSafeInteger(reportId) || reportId <= 0) return false;
  const label = kind === 'feedback' ? 'feedback' : 'report';
  const subject = `New ${label} #${reportId}`;
  const text = `New ${label} #${reportId}. Read it with the admin script:\n\n  npm run admin:read -- report ${reportId} --reason "<why>"\n`;
  try {
    const res = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: FROM, to: [SUPPORT_ADDRESS], subject, text }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}
