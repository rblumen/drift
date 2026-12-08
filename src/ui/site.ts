/**
 * site.ts — Canonical, deployment-wide constants.
 *
 * `DRIFT_URL` is the single source of truth for the app's public URL. Share
 * links (ResultsPanel) and calendar reminders (ics.ts) both consume it so they
 * can never drift apart or point at an unowned domain (issue #116).
 */

export const DRIFT_URL = 'https://drift-rebalance.vercel.app/';

/** The feedback form, prefilled with the build's commit. One copy for the
 *  header link and the Results feedback section (#343). */
export const FEEDBACK_FORM_URL =
  `https://docs.google.com/forms/d/e/1FAIpQLSdG-V4Zq4X-fwal9ThhM4PQSFSwinrFo8fyWpZLCWu7mGXHlA/viewform?usp=pp_url&entry.715582229=${__COMMIT_SHA__}`;
