import { describe, expect, it, vi } from 'vitest';
import { scrubAuthParams } from './urlScrub';

const run = (pathname: string, search = '', hash = '') => {
  const history = { replaceState: vi.fn() };
  const found = scrubAuthParams({ pathname, search, hash }, history);
  return { found, history, url: history.replaceState.mock.calls[0]?.[2] as string | undefined };
};

describe('scrubAuthParams', () => {
  it('captures and removes an email-link token (the M3 templates’ shape)', () => {
    const { found, url } = run('/auth/confirm', '?token_hash=pkce_abc&type=email');
    expect(found).toEqual({ token_hash: 'pkce_abc', type: 'email' });
    expect(url).toBe('/auth/confirm');
  });

  it('keeps unrelated parameters, including ?demo', () => {
    const { found, url } = run('/', '?demo&code=xyz&utm=1');
    expect(found).toEqual({ code: 'xyz' });
    expect(url).toBe('/?demo=&utm=1');
  });

  it('removes tokens and errors from the hash too', () => {
    const { found, url } = run('/auth/confirm', '', '#access_token=a&refresh_token=r&error=x&keep=1');
    expect(found).toMatchObject({ access_token: 'a', refresh_token: 'r', error: 'x' });
    expect(url).toBe('/auth/confirm#keep=1');
  });

  it('captures next and ref', () => {
    expect(run('/sign-in', '?next=%2Fprofile&ref=abc').found).toEqual({ next: '/profile', ref: 'abc' });
  });

  it('leaves the address alone when there is nothing to remove', () => {
    const { found, history } = run('/', '?demo');
    expect(found).toEqual({});
    expect(history.replaceState).not.toHaveBeenCalled();
  });
});
