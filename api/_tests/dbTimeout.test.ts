// A database call that times out is not retried: postgrest-js retries a failed GET
// up to three times, which would turn the 15 s limit into about a minute (§6.2).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { anonClient, userClient } from '../_lib/supabase.js';

describe('database timeouts', () => {
  beforeEach(() => {
    vi.stubEnv('SUPABASE_URL', 'https://exampleproject.supabase.co');
    vi.stubEnv('VITE_SUPABASE_PUBLISHABLE_KEY', 'sb_publishable_test_only');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it.each([
    ['user', () => userClient('token')], ['anon', anonClient],
  ] as const)('%s client: one attempt, with a deadline', async (_n, client) => {
    const fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) => { throw new DOMException('timed out', 'TimeoutError'); });
    vi.stubGlobal('fetch', fetchMock);
    const { error } = await client().from('linked_accounts').select('id');
    expect(error).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
  });
});
