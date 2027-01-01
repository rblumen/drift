// GET or POST /api/v1/cron/<job>: every Vercel Cron job in one function.
//
// The Hobby plan allows at most 12 functions per deployment, so the cron jobs
// share this one instead of a file each. The jobs live in api/_lib/cron/ and keep
// their own route names, auth (CRON_SECRET) and responses:
//   alerts     the weekday drift check (spec §5.13, §5.14), api/_lib/cron/alerts.ts
//   deletions  the daily profile-deletion retry (spec §5.8), api/_lib/cron/deletions.ts
// Any other job name answers 404 not_found.

import { alertCronRoute } from '../../_lib/cron/alerts.js';
import { deletionCronRoute } from '../../_lib/cron/deletions.js';

export const CRON_JOBS: Record<string, (request: Request) => Promise<Response>> = {
  alerts: alertCronRoute,
  deletions: deletionCronRoute,
};

export async function cronRoute(request: Request): Promise<Response> {
  const job = new URL(request.url).pathname.replace(/\/+$/, '').split('/').pop() ?? '';
  const route = Object.hasOwn(CRON_JOBS, job) ? CRON_JOBS[job] : undefined;
  if (!route) {
    return new Response(JSON.stringify({ error: 'not_found' }), {
      status: 404, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  }
  return route(request);
}

export default { fetch: cronRoute };
