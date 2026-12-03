// fetch with a deadline, for the Supabase clients: without one, a stalled database
// call could outlast a sync's lease (spec §6.2).

export const DB_TIMEOUT_MS = 15_000;

/** No retries: the client would otherwise repeat a timed-out read three times. */
export const DB_OPTIONS = { retry: false };

export const timeoutFetch: typeof fetch = (input, init) =>
  fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(DB_TIMEOUT_MS) });
