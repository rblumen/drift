// Postgres / PostgREST errors as HttpErrors with fixed codes (no database text).

import { HttpError } from './errors.js';

export function dbError(error: { code?: string; message?: string } | null): HttpError {
  // begin_sync: the caller's previous sync started too recently (20261207121100).
  if (error?.code === 'P0001' && error.message === 'sync_cooldown') return new HttpError(429, 'sync_cooldown');
  if (error?.code === '42501') {
    if (error.message === 'mfa_required') return new HttpError(403, 'mfa_required');
    // The token verified, but the database found no live session for it: signed
    // out (here or with "Sign out everywhere") or revoked
    // (20261207121000_require_live_session.sql). Sign in again; retrying won't help.
    if (error.message === 'not_authenticated') return new HttpError(401, 'session_ended');
    // Our own checks and RLS. Anything else is a missing grant: our fault, not theirs.
    const denied = error.message === 'forbidden' || error.message?.includes('row-level security');
    return denied ? new HttpError(403, 'forbidden') : new HttpError(503, 'db_unavailable');
  }
  // Bad input: our own validation (22023) or a value Postgres can't read.
  if (error?.code === '22023' || error?.code === '22007' || error?.code === '22008') {
    return new HttpError(400, 'invalid_request');
  }
  return new HttpError(503, 'db_unavailable');
}
