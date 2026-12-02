// fetch with a deadline, for the Supabase clients: without one, a stalled database
// call could outlast a sync's lease (spec §6.2).

export const DB_TIMEOUT_MS = 15_000;

export const timeoutFetch: typeof fetch = (input, init) =>
  fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(DB_TIMEOUT_MS) });
