// Vercel Cron authenticates with `Authorization: Bearer <CRON_SECRET>`.

import { createHash, timingSafeEqual } from 'node:crypto';

/** Constant-time comparison (hashing first equalises lengths). */
export function sameSecret(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb);
}

/** True when the request carries the cron secret. False when the secret isn't
 *  configured: an unset secret must never match an empty token. */
export function isCronRequest(token: string | null, secret: string | undefined): boolean {
  return token !== null && token !== '' && secret !== undefined && sameSecret(token, secret);
}
