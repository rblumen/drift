// Postgres / PostgREST errors as HttpErrors with fixed codes (no database text).

import { HttpError } from './errors.js';

export function dbError(error: { code?: string; message?: string } | null): HttpError {
  if (error?.code === '42501') {
    return new HttpError(403, error.message === 'mfa_required' ? 'mfa_required' : 'forbidden');
  }
  // Bad input: our own validation (22023) or a value Postgres can't read.
  if (error?.code === '22023' || error?.code === '22007' || error?.code === '22008') {
    return new HttpError(400, 'invalid_request');
  }
  return new HttpError(503, 'db_unavailable');
}
