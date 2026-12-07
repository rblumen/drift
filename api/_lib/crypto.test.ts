import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CryptoError, decrypt, encrypt, encryptionContext, loadKeyring, needsReencryption, parseKeyring } from './crypto.js';

// Test keys are generated per run; nothing here is a real secret.
const k = () => randomBytes(32).toString('base64');
const CTX = 'snaptrade_users:a5000000-0000-4000-8000-000000000001';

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
    const a = encrypt('synthetic-user-secret', CTX, ring);
    const b = encrypt('synthetic-user-secret', CTX, ring);
    expect(a).toMatch(/^v1:[A-Za-z0-9+/]+={0,2}$/);
    expect(a).not.toBe(b);
    expect(decrypt(a, CTX, ring)).toBe('synthetic-user-secret');
    expect(decrypt(b, CTX, ring)).toBe('synthetic-user-secret');
  });

  it('round-trips empty and non-ASCII plaintext', () => {
    expect(decrypt(encrypt('', CTX, ring), CTX, ring)).toBe('');
    expect(decrypt(encrypt('héllo ✓', CTX, ring), CTX, ring)).toBe('héllo ✓');
  });

  it('lays out iv(12) ‖ ciphertext ‖ tag(16)', () => {
    const payload = encrypt('abcd', CTX, ring);
    expect(Buffer.from(payload.slice(3), 'base64').length).toBe(12 + 4 + 16);
  });

  it('detects tampering with the ciphertext, IV, or tag', () => {
    const payload = encrypt('synthetic-user-secret', CTX, ring);
    const raw = Buffer.from(payload.slice(3), 'base64');
    for (const index of [0, 12, raw.length - 1]) {
      const bad = Buffer.from(raw);
      bad[index] ^= 0x01;
      expect(codeOf(() => decrypt(`v1:${bad.toString('base64')}`, CTX, ring))).toBe('decrypt_failed');
    }
  });

  it('detects a ciphertext moved to a different context (AAD)', () => {
    const userA = encryptionContext('snaptrade_users', 'a5000000-0000-4000-8000-000000000001');
    const userB = encryptionContext('snaptrade_users', 'a5000000-0000-4000-8000-000000000002');
    const payload = encrypt('synthetic-user-secret', userA, ring);
    expect(decrypt(payload, userA, ring)).toBe('synthetic-user-secret');
    expect(codeOf(() => decrypt(payload, userB, ring))).toBe('decrypt_failed');
    expect(codeOf(() => decrypt(payload, 'snaptrade_users', ring))).toBe('decrypt_failed');
  });

  it('requires a non-empty context on both sides', () => {
    const payload = encrypt('synthetic-user-secret', CTX, ring);
    for (const bad of ['', '   ', undefined, null, 5]) {
      expect(codeOf(() => encrypt('x', bad as unknown as string, ring))).toBe('context_invalid');
      expect(codeOf(() => decrypt(payload, bad as unknown as string, ring))).toBe('context_invalid');
    }
    // The old call shape (keyring second) no longer type-checks or runs.
    expect(codeOf(() => (encrypt as unknown as (p: string, r: unknown) => string)('x', ring))).toBe('context_invalid');
  });

  it('encryptionContext names the table and row, and both are required', () => {
    expect(encryptionContext('snaptrade_users', 'u1')).toBe('snaptrade_users:u1');
    expect(codeOf(() => encryptionContext('', 'u1'))).toBe('context_invalid');
    expect(codeOf(() => encryptionContext('snaptrade_users', ' '))).toBe('context_invalid');
  });

  it('fails with a different key of the same version', () => {
    const other = parseKeyring(`v1:${k()}`);
    expect(codeOf(() => decrypt(encrypt('x', CTX, ring), CTX, other))).toBe('decrypt_failed');
  });

  it('rejects malformed payloads', () => {
    expect(codeOf(() => decrypt('nonsense', CTX, ring))).toBe('ciphertext_invalid');
    expect(codeOf(() => decrypt('v1:', CTX, ring))).toBe('ciphertext_invalid');
    expect(codeOf(() => decrypt(`v1:${Buffer.alloc(10).toString('base64')}`, CTX, ring))).toBe('ciphertext_invalid');
  });
});

describe('key rotation', () => {
  const v1 = k();
  const v2 = k();
  const before = parseKeyring(`v1:${v1}`);
  const after = parseKeyring(`v1:${v1},v2:${v2}`);

  it('decrypts values written under an older version', () => {
    const old = encrypt('synthetic-user-secret', CTX, before);
    expect(old.startsWith('v1:')).toBe(true);
    expect(decrypt(old, CTX, after)).toBe('synthetic-user-secret');
    expect(needsReencryption(old, after)).toBe(true);
  });

  it('encrypts new values with the newest version', () => {
    const fresh = encrypt('synthetic-user-secret', CTX, after);
    expect(fresh.startsWith('v2:')).toBe(true);
    expect(needsReencryption(fresh, after)).toBe(false);
  });

  it('errors clearly on a version not in the keyring', () => {
    const fresh = encrypt('synthetic-user-secret', CTX, after);
    expect(codeOf(() => decrypt(fresh, CTX, before))).toBe('unknown_key_version');
    expect(codeOf(() => decrypt(fresh.replace(/^v2:/, 'v9:'), CTX, after))).toBe('unknown_key_version');
  });
});

describe('loadKeyring', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('reads TOKEN_ENC_KEYS lazily and names the variable when missing', () => {
    vi.stubEnv('TOKEN_ENC_KEYS', '');
    expect(() => loadKeyring()).toThrow(/TOKEN_ENC_KEYS/);
    vi.stubEnv('TOKEN_ENC_KEYS', `v3:${k()}`);
    expect(loadKeyring().current).toBe(3);
    expect(decrypt(encrypt('x', CTX), CTX)).toBe('x');
  });
});
