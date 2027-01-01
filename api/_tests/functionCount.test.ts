// Vercel's Hobby plan deploys at most 12 functions (each api/ file outside a
// "_" folder is one). Over the limit, the deployment fails, so production
// would stop updating. Cron jobs share api/v1/cron/[job].ts for this reason.

import { readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CRON_JOBS, cronRoute } from '../v1/cron/[job].js';

const API = join(__dirname, '..');
export const HOBBY_FUNCTION_LIMIT = 12;

function functions(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    if (name.startsWith('_') || name.startsWith('.')) return [];
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return functions(p);
    return /\.(ts|js|mjs)$/.test(name) && !/\.test\./.test(name) ? [relative(API, p).split(sep).join('/')] : [];
  });
}

describe('function count', () => {
  it(`stays within the Hobby plan's ${HOBBY_FUNCTION_LIMIT} functions`, () => {
    expect(functions(API).length).toBeLessThanOrEqual(HOBBY_FUNCTION_LIMIT);
  });
});

describe('cron dispatcher', () => {
  it('serves each scheduled job and nothing else', async () => {
    expect(Object.keys(CRON_JOBS).sort()).toEqual(['alerts', 'deletions']);
    const res = await cronRoute(new Request('https://drift.test/api/v1/cron/nope'));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_found' });
    expect((await cronRoute(new Request('https://drift.test/api/v1/cron/constructor'))).status).toBe(404);
  });

  it('passes a job through to its route (which checks CRON_SECRET)', async () => {
    for (const job of ['alerts', 'deletions']) {
      const res = await cronRoute(new Request(`https://drift.test/api/v1/cron/${job}`));
      expect(res.status, job).toBe(401);
    }
  });
});
