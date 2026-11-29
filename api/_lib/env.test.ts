import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, MissingEnvError, optionalEnv, requireEnv } from './env.js';

describe('env', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('names the missing variable and never a value', () => {
    vi.stubEnv('SUPABASE_SECRET_KEY', '   ');
    const err = (() => { try { requireEnv('SUPABASE_SECRET_KEY'); } catch (e) { return e; } })();
    expect(err).toBeInstanceOf(MissingEnvError);
    expect((err as Error).message).toBe('Missing required environment variable SUPABASE_SECRET_KEY');
  });

  it('reads lazily and trims', () => {
    vi.stubEnv('DRIFT_ENV', ' staging ');
    expect(optionalEnv('DRIFT_ENV')).toBe('staging');
    vi.stubEnv('SUPABASE_URL', 'https://exampleproject.supabase.co/');
    expect(env.supabaseUrl()).toBe('https://exampleproject.supabase.co');
  });

  it('shortens the commit SHA', () => {
    vi.stubEnv('VERCEL_GIT_COMMIT_SHA', '0123456789abcdef0123456789abcdef01234567');
    expect(env.gitShaShort()).toBe('0123456');
    vi.stubEnv('VERCEL_GIT_COMMIT_SHA', '');
    expect(env.gitShaShort()).toBe('unknown');
  });
});
