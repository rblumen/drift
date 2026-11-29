import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CryptoError, decrypt, encrypt, loadKeyring, needsReencryption, parseKeyring } from './crypto.js';

// Test keys are generated per run; nothing here is a real secret.
const k = () => randomBytes(32).toString('base64');

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    return err instanceof CryptoError ? err.code : 'other';
  }
  return undefined;
}

describe('parseKeyring', () => {
  it('parses versions and picks the highest as current, regardless of order', () => {
    const ring = parseKeyring(`v2:${k()}, v1:${k()}`);
    expect(ring.current).toBe(2);
    expect([...ring.keys.keys()].sort()).toEqual([1, 2]);
  });

  it.each([
    ['empty', ''],
    ['no version', k()],
    ['v0', `v0:${k()}`],
    ['short key', `v1:${randomBytes(16).toString('base64')}`],
    ['not base64', `v1:${'!'.repeat(44)}`],
    ['duplicate version', `v1:${k()},v1:${k()}`],
  ])('rejects %s', (_label, raw) => {
    expect(codeOf(() => parseKeyring(raw))).toBe('keyring_invalid');
  });

  it('never puts key material in the error message', () => {
    const secret = randomBytes(16).toString('base64');
    try {
      parseKeyring(`v1:${secret}`);
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).not.toContain(secret);
    }
  });
});

describe('encrypt / decrypt', () => {
  const ring = parseKeyring(`v1:${k()}`);

  it('round-trips, with the version prefix and a fresh IV each time', () => {
    const a = encrypt('synthetic-user-secret', ring);
    const b = encrypt('synthetic-user-secret', ring);
    expect(a).toMatch(/^v1:[A-Za-z0-9+/]+={0,2}$/);
    expect(a).not.toBe(b);
    expect(decrypt(a, ring)).toBe('synthetic-user-secret');
    expect(decrypt(b, ring)).toBe('synthetic-user-secret');
  });

  it('round-trips empty and non-ASCII plaintext', () => {
    expect(decrypt(encrypt('', ring), ring)).toBe('');
    expect(decrypt(encrypt('héllo ✓', ring), ring)).toBe('héllo ✓');
  });

  it('lays out iv(12) ‖ ciphertext ‖ tag(16)', () => {
    const payload = encrypt('abcd', ring);
    expect(Buffer.from(payload.slice(3), 'base64').length).toBe(12 + 4 + 16);
  });

  it('detects tampering with the ciphertext, IV, or tag', () => {
    const payload = encrypt('synthetic-user-secret', ring);
    const raw = Buffer.from(payload.slice(3), 'base64');
    for (const index of [0, 12, raw.length - 1]) {
      const bad = Buffer.from(raw);
      bad[index] ^= 0x01;
      expect(codeOf(() => decrypt(`v1:${bad.toString('base64')}`, ring))).toBe('decrypt_failed');
    }
  });

  it('detects a ciphertext moved to a different context (AAD)', () => {
    const payload = encrypt('synthetic-user-secret', ring, 'user-a');
    expect(decrypt(payload, ring, 'user-a')).toBe('synthetic-user-secret');
    expect(codeOf(() => decrypt(payload, ring, 'user-b'))).toBe('decrypt_failed');
    expect(codeOf(() => decrypt(payload, ring))).toBe('decrypt_failed');
  });

  it('fails with a different key of the same version', () => {
    const other = parseKeyring(`v1:${k()}`);
    expect(codeOf(() => decrypt(encrypt('x', ring), other))).toBe('decrypt_failed');
  });

  it('rejects malformed payloads', () => {
    expect(codeOf(() => decrypt('nonsense', ring))).toBe('ciphertext_invalid');
    expect(codeOf(() => decrypt('v1:', ring))).toBe('ciphertext_invalid');
    expect(codeOf(() => decrypt(`v1:${Buffer.alloc(10).toString('base64')}`, ring))).toBe('ciphertext_invalid');
  });
});

describe('key rotation', () => {
  const v1 = k();
  const v2 = k();
  const before = parseKeyring(`v1:${v1}`);
  const after = parseKeyring(`v1:${v1},v2:${v2}`);

  it('decrypts values written under an older version', () => {
    const old = encrypt('synthetic-user-secret', before);
    expect(old.startsWith('v1:')).toBe(true);
    expect(decrypt(old, after)).toBe('synthetic-user-secret');
    expect(needsReencryption(old, after)).toBe(true);
  });

  it('encrypts new values with the newest version', () => {
    const fresh = encrypt('synthetic-user-secret', after);
    expect(fresh.startsWith('v2:')).toBe(true);
    expect(needsReencryption(fresh, after)).toBe(false);
  });

  it('errors clearly on a version not in the keyring', () => {
    const fresh = encrypt('synthetic-user-secret', after);
    expect(codeOf(() => decrypt(fresh, before))).toBe('unknown_key_version');
    expect(codeOf(() => decrypt(fresh.replace(/^v2:/, 'v9:'), after))).toBe('unknown_key_version');
  });
});

describe('loadKeyring', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('reads TOKEN_ENC_KEYS lazily and names the variable when missing', () => {
    vi.stubEnv('TOKEN_ENC_KEYS', '');
    expect(() => loadKeyring()).toThrow(/TOKEN_ENC_KEYS/);
    vi.stubEnv('TOKEN_ENC_KEYS', `v3:${k()}`);
    expect(loadKeyring().current).toBe(3);
    expect(decrypt(encrypt('x'))).toBe('x');
  });
});
